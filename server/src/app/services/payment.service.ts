import fs from 'fs';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import db from '../../infrastructure/database';
import { redisConnection } from '../../infrastructure/redis';
import { REDIS_KEYS, REDIS_TTLS } from '../../infrastructure/redisKeys';
import { PrintJobData } from '../../infrastructure/printMaster.queue';
import { systemCommands } from '../../commands/system.commands';
import * as pricingService from './pricing.service';
import { getSystemConfig } from './config.db.service';
import { centralClientService } from './centralClient.service';
import { sendSignedNmsRequest } from '../utils/nmsSigner.utils';
import { ValidationError } from '../utils/errors';
import { PaymentRow, PaymentMode, OrderCreatePayload } from '../types/payment.types';

let inMemoryTokenCounter = 0;
const inMemoryStagedJobs = new Map<string, PrintJobData>();
const lastSyncAttemptByOrder = new Map<string, number>();

async function stageJobData(jobId: string, jobData: PrintJobData): Promise<void> {
  if (redisConnection.status === 'ready') {
    try {
      await redisConnection.setex(REDIS_KEYS.stagedJob(jobId), REDIS_TTLS.STAGED_JOB, JSON.stringify(jobData));
      return;
    } catch {
      // Fall through to memory cache
    }
  }
  inMemoryStagedJobs.set(jobId, jobData);
}

async function createOrderOnCentral(params: {
  kioskId: string;
  amountInPaise: number;
  jobId: string;
  notes: Record<string, any>;
  returnOrigin?: string;
}): Promise<{
  orderId: string;
  checkoutUrl: string;
  paymentSessionId: string | null;
  gateway: string;
  gatewayEnv: 'sandbox' | 'production';
  commission: number;
}> {
  let orderId = `ord_${uuidv4().replace(/-/g, '').slice(0, 16)}`;
  let checkoutUrl = `http://127.0.0.1:5001/checkout/${orderId}`;
  let paymentSessionId: string | null = null;
  let gateway = 'mock';
  let gatewayEnv: 'sandbox' | 'production' = 'sandbox';
  let commission = 0;

  const centralUrl = centralClientService.resolveHttpBaseUrl();
  const { kioskId: credKioskId, kioskToken } = centralClientService.getCredentials();
  const effectiveKioskId = params.kioskId || credKioskId;

  try {
    const centralRes = await sendSignedNmsRequest<any>({
      baseUrl: centralUrl,
      path: '/api/v1/orders',
      method: 'POST',
      deviceId: effectiveKioskId,
      deviceSecret: kioskToken,
      timeoutMs: 6000,
      body: {
        kioskId: effectiveKioskId,
        amountInPaise: params.amountInPaise,
        jobId: params.jobId,
        currency: 'INR',
        ...(params.returnOrigin ? { returnOrigin: params.returnOrigin } : {}),
        notes: params.notes,
      },
    });

    if (centralRes.ok && centralRes.data) {
      if (centralRes.data.orderId) orderId = centralRes.data.orderId;
      if (centralRes.data.checkoutUrl) checkoutUrl = centralRes.data.checkoutUrl;
      if (centralRes.data.paymentSessionId) paymentSessionId = centralRes.data.paymentSessionId;
      if (centralRes.data.gateway) gateway = centralRes.data.gateway;
      if (centralRes.data.gatewayEnv) gatewayEnv = centralRes.data.gatewayEnv;
      if (centralRes.data.commission !== undefined) commission = centralRes.data.commission;
    } else {
      console.warn(
        `[PaymentService] Central Server returned HTTP ${centralRes.status} during order creation; using edge fallback.`
      );
    }
  } catch (err: any) {
    console.warn(
      `[PaymentService] Central Server order creation unreachable at ${centralUrl}, using edge autonomous order:`,
      err?.message || err
    );
  }

  return { orderId, checkoutUrl, paymentSessionId, gateway, gatewayEnv, commission };
}

function buildMode2UpiUri(
  paymentMode: PaymentMode,
  config: ReturnType<typeof getSystemConfig>,
  cost: number,
  orderId: string,
  jobId: string,
  tokenNumber: number | null
): string | null {
  if (paymentMode !== 'COUNTER_ASSISTED') return null;
  const shopVpa = config?.shopUpiVpa || 'merchant@okhdfcbank';
  const shopName = config?.shopUpiName || config?.shopName || 'Print Shop';
  const amountInRupees = (cost / 100).toFixed(2);
  const tokenBadge = tokenNumber ? `#${String(tokenNumber).padStart(2, '0')}` : `#${jobId.slice(0, 4)}`;
  return `upi://pay?pa=${encodeURIComponent(shopVpa)}&pn=${encodeURIComponent(shopName)}&am=${amountInRupees}&tr=${encodeURIComponent(orderId)}&tn=${encodeURIComponent('Print-Token-' + tokenBadge)}&cu=INR`;
}

/**
 * Validates binary magic bytes to prevent polyglot PDF exploits (CVE-2023-36664 / Pillar 6).
 */
export async function validateFileMagicBytes(
  filePath: string,
  originalName: string,
  mimeType?: string
): Promise<{ valid: boolean; detectedType: string }> {
  if (!fs.existsSync(filePath)) {
    throw new ValidationError('FILE_NOT_FOUND', 'Uploaded file does not exist on disk.');
  }

  const fd = await fs.promises.open(filePath, 'r');
  const buffer = Buffer.alloc(16);
  await fd.read(buffer, 0, 16, 0);
  await fd.close();

  const isPdfExtension = originalName.toLowerCase().endsWith('.pdf');
  const isPdfMime = mimeType === 'application/pdf';

  // Check PDF signature: %PDF- (0x25, 0x50, 0x44, 0x46, 0x2D)
  const isPdfHeader = buffer.subarray(0, 5).toString('ascii') === '%PDF-';

  if (isPdfExtension || isPdfMime) {
    if (!isPdfHeader) {
      // Disinfect by unlinking malicious file immediately
      try {
        await fs.promises.unlink(filePath);
      } catch {
        // Ignore unlink error
      }
      throw new ValidationError(
        'INVALID_PDF_MAGIC_BYTES',
        'Malicious or invalid file: declared PDF does not begin with genuine %PDF- header magic bytes.'
      );
    }
    return { valid: true, detectedType: 'application/pdf' };
  }

  // Check JPEG signature: 0xFF, 0xD8, 0xFF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { valid: true, detectedType: 'image/jpeg' };
  }

  // Check PNG signature: 0x89, 0x50, 0x4E, 0x47
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return { valid: true, detectedType: 'image/png' };
  }

  // If claimed to be an image but doesn't match
  if (mimeType?.startsWith('image/')) {
    try {
      await fs.promises.unlink(filePath);
    } catch {}
    throw new ValidationError(
      'INVALID_IMAGE_MAGIC_BYTES',
      'Declared image file failed genuine binary magic byte inspection.'
    );
  }

  // Default: if it has genuine %PDF- header, accept as PDF
  if (isPdfHeader) {
    return { valid: true, detectedType: 'application/pdf' };
  }

  // Any other unknown or unsafe binary is discarded
  try {
    await fs.promises.unlink(filePath);
  } catch {}
  throw new ValidationError(
    'UNSUPPORTED_FILE_TYPE',
    'Uploaded file does not match any supported MIME signature (PDF, JPEG, PNG).'
  );
}

/**
 * Server-authoritative page count evaluation (Pillar 3: Zero trust in client parameters).
 */
export async function getAuthoritativePageCount(
  filePath: string,
  mimeType?: string,
  originalName?: string
): Promise<number> {
  const isPdf =
    (mimeType === 'application/pdf') ||
    (originalName && originalName.toLowerCase().endsWith('.pdf')) ||
    false;

  if (!isPdf) {
    return 1;
  }

  // 1. Try external pdfinfo command
  try {
    const { stdout } = await systemCommands.getPdfInfo(filePath);
    const match = stdout.match(/^Pages:\s+(\d+)/m);
    if (match && parseInt(match[1], 10) > 0) {
      return parseInt(match[1], 10);
    }
  } catch {
    // pdfinfo not installed or failed, proceed to binary buffer inspection fallback
  }

  // 2. Binary buffer fallback for PDF page extraction
  try {
    const content = await fs.promises.readFile(filePath);
    const text = content.toString('latin1');

    // Robust extraction: matches /Type /Pages ... /Count N OR /Count N ... /Type /Pages
    const matchesA = Array.from(text.matchAll(/\/Type\s*\/Pages[^>]*\/Count\s+(\d+)/g));
    const matchesB = Array.from(text.matchAll(/\/Count\s+(\d+)[^>]*\/Type\s*\/Pages/g));
    const allMatches = [...matchesA, ...matchesB];

    let maxCount = 0;
    for (const m of allMatches) {
      const parsed = parseInt(m[1], 10);
      if (Number.isFinite(parsed) && parsed > maxCount) {
        maxCount = parsed;
      }
    }
    if (maxCount > 0) {
      return maxCount;
    }

    // Direct /Type /Page count (individual pages)
    const pageMatches = text.match(/\/Type\s*\/Page\b/g);
    if (pageMatches && pageMatches.length > 0) {
      return pageMatches.length;
    }
  } catch {
    // Reading error
  }

  return 1;
}

/**
 * Cyclic 3-Digit Order Token Allocation (#01 to #99) for Mode 2 Soundbox disambiguation.
 */
export async function getNextTokenNumber(): Promise<number> {
  if (redisConnection.status === 'ready') {
    try {
      const count = await redisConnection.incr(REDIS_KEYS.paymentTokenCounter);
      return ((count - 1) % 99) + 1;
    } catch {
      // In-memory fallback
    }
  }
  inMemoryTokenCounter = (inMemoryTokenCounter % 99) + 1;
  return inMemoryTokenCounter;
}

export interface CreateOrderParams {
  file: {
    path: string;
    originalname: string;
    mimetype?: string;
    size?: number;
  };
  copies?: number;
  colorMode?: 'color' | 'grayscale';
  duplex?: 'single' | 'double';
  orientation?: 'portrait' | 'landscape';
  targetPrinter?: string;
  sessionId?: string | null;
  owner?: string;
  returnOrigin?: string;
}

/**
 * Creates an authoritative print order and stages it in awaiting_payment.
 */
export async function createPaymentOrder(params: CreateOrderParams): Promise<OrderCreatePayload> {
  const filePath = path.resolve(params.file.path);
  const originalName = params.file.originalname;
  const mimeType = params.file.mimetype;

  // 1. Mandatory magic bytes disinfection (CVE-2023-36664 defense)
  await validateFileMagicBytes(filePath, originalName, mimeType);

  // 2. Authoritative server-side page count (Pillar 3: Zero Trust)
  const pages = await getAuthoritativePageCount(filePath, mimeType, originalName);

  const rawCopies = parseInt(String(params.copies), 10);
  const copies = Number.isFinite(rawCopies) && rawCopies > 0 ? Math.min(rawCopies, 1000) : 1;
  const colorMode = params.colorMode === 'color' ? 'color' : 'grayscale';
  const duplex = params.duplex === 'double' ? 'double' : 'single';
  const orientation = params.orientation === 'landscape' ? 'landscape' : 'portrait';
  const owner = params.owner || 'Guest';
  const sessionId = params.sessionId || 'anonymous';

  // 3. Authoritative server-side pricing quote calculation
  const { cost } = await pricingService.calculateQuote(pages, copies, colorMode, duplex);

  const jobId = uuidv4();
  const paymentId = uuidv4();
  const config = getSystemConfig();
  const paymentMode: PaymentMode = (config?.paymentMode as PaymentMode) || 'COUNTER_ASSISTED';
  const kioskId = process.env.KIOSK_ID || config?.nmsDeviceId || 'kiosk_default_001';

  // 4. Token allocation for Mode 2 (Soundbox disambiguation)
  let tokenNumber: number | null = null;
  if (paymentMode === 'COUNTER_ASSISTED') {
    tokenNumber = await getNextTokenNumber();
  }

  // 5. Stage print job data
  const jobData: PrintJobData = {
    id: jobId,
    filename: originalName,
    filePath,
    owner,
    sessionId: sessionId || undefined,
    pages,
    copies,
    colorMode,
    duplex,
    orientation,
    targetPrinter: params.targetPrinter,
    cost,
    attemptedPrinters: [],
    submittedAt: new Date().toISOString(),
  };

  // 6. Contact Central Server (signed HMAC) to register order and get checkout URL / session token
  const { orderId, checkoutUrl, paymentSessionId, gateway, gatewayEnv, commission } =
    await createOrderOnCentral({
      kioskId,
      amountInPaise: cost,
      jobId,
      returnOrigin: params.returnOrigin,
      notes: {
        sessionId,
        tokenNumber,
        paymentId,
        paymentMode,
      },
    });

  // 7. Ensure kiosk session exists in SQLite Cold Tier
  if (sessionId) {
    db.prepare(`
      INSERT INTO kiosk_sessions (session_id)
      VALUES (?)
      ON CONFLICT DO NOTHING
    `).run(sessionId);
  }

  // 8. Insert print_job row in SQLite staged in 'awaiting_payment' with file_path preserved
  db.prepare(`
    INSERT INTO print_jobs (
      id, session_id, filename, file_path, pages, copies, color_mode, duplex, cost, status, submitted_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'awaiting_payment', datetime('now'))
  `).run(jobId, sessionId, originalName, filePath, pages, copies, colorMode, duplex, cost);

  // 9. Insert payments row in SQLite
  const paymentMethod = paymentMode === 'COUNTER_ASSISTED' ? 'UPI_QR' : 'UPI_INTENT';
  db.prepare(`
    INSERT INTO payments (
      id, print_job_id, order_id, token_number, amount, currency, status,
      payment_method, gateway, platform_commission, refund_status, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, 'INR', 'awaiting_payment', ?, ?, ?, 'NONE', datetime('now'), datetime('now'))
  `).run(paymentId, jobId, orderId, tokenNumber, cost, paymentMethod, gateway, commission);

  await stageJobData(jobId, jobData);

  // 10. Generate Mode 2 Dynamic UPI URI
  const upiUri = buildMode2UpiUri(paymentMode, config, cost, orderId, jobId, tokenNumber);

  return {
    jobId,
    paymentId,
    orderId,
    checkoutUrl,
    paymentSessionId,
    gateway,
    gatewayEnv,
    amount: cost,
    currency: 'INR',
    tokenNumber,
    upiUri,
    mode: paymentMode,
    status: 'awaiting_payment',
  };
}

/**
 * Retrieves staged job data safely across Redis, memory cache, and SQLite fallback.
 */
export async function getStagedJob(jobId: string): Promise<PrintJobData | null> {
  // 1. Try Redis cache if available
  if (redisConnection.status === 'ready') {
    try {
      const raw = await redisConnection.get(REDIS_KEYS.stagedJob(jobId));
      if (raw) {
        return JSON.parse(raw);
      }
    } catch {}
  }

  // 2. Try in-memory staged jobs
  if (inMemoryStagedJobs.has(jobId)) {
    return inMemoryStagedJobs.get(jobId)!;
  }

  // 3. Fallback to SQLite cold tier reconstruction
  const jobRow = db.prepare('SELECT * FROM print_jobs WHERE id = ?').get(jobId) as any;
  if (jobRow) {
    return {
      id: jobRow.id,
      filename: jobRow.filename,
      filePath: jobRow.file_path || '',
      owner: 'Guest',
      sessionId: jobRow.session_id,
      pages: jobRow.pages,
      copies: jobRow.copies,
      colorMode: jobRow.color_mode,
      duplex: jobRow.duplex,
      orientation: 'portrait',
      cost: jobRow.cost,
      attemptedPrinters: [],
      submittedAt: jobRow.submitted_at,
    };
  }

  return null;
}

/**
 * Clears staged job data from Redis and in-memory cache upon dispatch.
 */
export async function clearStagedJob(jobId: string): Promise<void> {
  if (redisConnection.status === 'ready') {
    try {
      await redisConnection.del(REDIS_KEYS.stagedJob(jobId));
    } catch {}
  }
  inMemoryStagedJobs.delete(jobId);
}

/**
 * Retrieves payment details by payment ID or order ID.
 */
export function getPaymentByIdOrOrderId(id: string): PaymentRow | null {
  const row = db.prepare(`
    SELECT * FROM payments WHERE id = ? OR order_id = ? ORDER BY created_at DESC LIMIT 1
  `).get(id, id) as PaymentRow | undefined;
  return row || null;
}

/**
 * Re-creates a fresh gateway payment order for an already-staged print job on disk
 * (prevents forcing users to re-upload their PDF when returning after cancelling checkout).
 */
export async function retryPaymentOrder(params: {
  jobId: string;
  sessionId?: string | null;
  returnOrigin?: string;
}): Promise<OrderCreatePayload> {
  const jobRow = db.prepare('SELECT * FROM print_jobs WHERE id = ?').get(params.jobId) as any;
  if (!jobRow) {
    throw new ValidationError('JOB_NOT_FOUND', 'Staged print job not found. Please upload your document again.');
  }

  if (jobRow.status && !['awaiting_payment', 'failed'].includes(String(jobRow.status))) {
    throw new ValidationError(
      'JOB_ALREADY_QUEUED',
      `Print job is already in "${jobRow.status}" state and cannot be re-billed.`
    );
  }

  if (!jobRow.file_path || !fs.existsSync(jobRow.file_path)) {
    throw new ValidationError(
      'STAGED_FILE_EXPIRED',
      'Uploaded document is no longer available on the kiosk. Please upload again.'
    );
  }

  const config = getSystemConfig();
  const paymentMode: PaymentMode = (config?.paymentMode as PaymentMode) || 'COUNTER_ASSISTED';
  const kioskId = process.env.KIOSK_ID || config?.nmsDeviceId || 'kiosk_default_001';
  const sessionId = params.sessionId || jobRow.session_id || 'anonymous';
  const paymentId = uuidv4();
  const cost = Number(jobRow.cost || 0);

  let tokenNumber: number | null = null;
  if (paymentMode === 'COUNTER_ASSISTED') {
    tokenNumber = await getNextTokenNumber();
  }

  const { orderId, checkoutUrl, paymentSessionId, gateway, gatewayEnv, commission } =
    await createOrderOnCentral({
      kioskId,
      amountInPaise: cost,
      jobId: jobRow.id,
      returnOrigin: params.returnOrigin,
      notes: {
        sessionId,
        tokenNumber,
        paymentId,
        paymentMode,
        retry: true,
      },
    });

  db.prepare(`
    UPDATE print_jobs SET status = 'awaiting_payment' WHERE id = ?
  `).run(jobRow.id);

  const paymentMethod = paymentMode === 'COUNTER_ASSISTED' ? 'UPI_QR' : 'UPI_INTENT';
  db.prepare(`
    INSERT INTO payments (
      id, print_job_id, order_id, token_number, amount, currency, status,
      payment_method, gateway, platform_commission, refund_status, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, 'INR', 'awaiting_payment', ?, ?, ?, 'NONE', datetime('now'), datetime('now'))
  `).run(paymentId, jobRow.id, orderId, tokenNumber, cost, paymentMethod, gateway, commission);

  await stageJobData(jobRow.id, {
    id: jobRow.id,
    filename: jobRow.filename,
    filePath: jobRow.file_path,
    owner: 'Guest',
    sessionId: sessionId || undefined,
    pages: jobRow.pages,
    copies: jobRow.copies,
    colorMode: jobRow.color_mode,
    duplex: jobRow.duplex,
    orientation: 'portrait',
    cost,
    attemptedPrinters: [],
    submittedAt: jobRow.submitted_at,
  });

  const upiUri = buildMode2UpiUri(paymentMode, config, cost, orderId, jobRow.id, tokenNumber);

  return {
    jobId: jobRow.id,
    paymentId,
    orderId,
    checkoutUrl,
    paymentSessionId,
    gateway,
    gatewayEnv,
    amount: cost,
    currency: 'INR',
    tokenNumber,
    upiUri,
    mode: paymentMode,
    status: 'awaiting_payment',
  };
}

/**
 * Reconciles a payment status with Central NMS if still awaiting_payment (throttled per order),
 * and returns joined payment + print_job metadata for cross-tab customer-ui session recovery.
 */
export async function reconcilePaymentStatus(idOrOrderId: string): Promise<{
  payment: PaymentRow;
  job: {
    id: string;
    session_id: string | null;
    filename: string;
    pages: number;
    copies: number;
    color_mode: string;
    duplex: string;
    cost: number;
    status: string;
    submitted_at: string;
  } | null;
} | null> {
  let payment = getPaymentByIdOrOrderId(idOrOrderId);
  if (!payment) return null;

  if (payment.status === 'awaiting_payment' && payment.order_id) {
    const now = Date.now();
    const lastSync = lastSyncAttemptByOrder.get(payment.order_id) || 0;
    if (now - lastSync >= 1500) {
      lastSyncAttemptByOrder.set(payment.order_id, now);
      try {
        const centralUrl = centralClientService.resolveHttpBaseUrl();
        const { kioskId, kioskToken } = centralClientService.getCredentials();
        const syncRes = await sendSignedNmsRequest<any>({
          baseUrl: centralUrl,
          path: `/api/v1/orders/${encodeURIComponent(payment.order_id)}/sync`,
          method: 'GET',
          deviceId: kioskId,
          deviceSecret: kioskToken,
          timeoutMs: 5000,
        });

        if (syncRes.ok && syncRes.data) {
          if (syncRes.data.status === 'paid') {
            await centralClientService.handlePaymentAuthorized({
              type: 'PAYMENT_AUTHORIZED',
              jobId: payment.print_job_id,
              orderId: payment.order_id,
              paymentId: syncRes.data.paymentId,
              amount: syncRes.data.amount,
            });
            payment = getPaymentByIdOrOrderId(idOrOrderId) || payment;
          } else if (syncRes.data.status === 'failed' && syncRes.data.orderStatus === 'EXPIRED') {
            await centralClientService.handlePaymentFailed({
              type: 'PAYMENT_FAILED',
              jobId: payment.print_job_id,
              orderId: payment.order_id,
              paymentId: syncRes.data.paymentId,
            });
            payment = getPaymentByIdOrOrderId(idOrOrderId) || payment;
          }
        }
      } catch {
        // Non-fatal: keep returning local SQLite state
      }
    }
  }

  const jobRow = db
    .prepare(
      `SELECT id, session_id, filename, pages, copies, color_mode, duplex, cost, status, submitted_at
       FROM print_jobs WHERE id = ?`
    )
    .get(payment.print_job_id) as any;

  return {
    payment,
    job: jobRow || null,
  };
}

/**
 * Lists recent payments for Admin inspection.
 */
export function listPayments(limit = 50, offset = 0): PaymentRow[] {
  const rows = db.prepare(`
    SELECT * FROM payments ORDER BY created_at DESC LIMIT ? OFFSET ?
  `).all(limit, offset) as PaymentRow[];
  return rows;
}
