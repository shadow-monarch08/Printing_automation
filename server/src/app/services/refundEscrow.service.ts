import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import db from '../../infrastructure/database';
import { redisConnection } from '../../infrastructure/redis';
import { REDIS_KEYS, REDIS_TTLS } from '../../infrastructure/redisKeys';
import { printMasterQueue, PrintJobData } from '../../infrastructure/printMaster.queue';
import { eventBus } from '../utils/eventBus';
import { PaymentRow } from '../types/payment.types';

// In-memory fallback registries when Redis is offline
const inMemoryOtps = new Map<string, { otp: string; expiresAt: number }>();
const inMemoryStrikes = new Map<string, { count: number; lockedUntil?: number }>();

export class RefundEscrowService {
  /**
   * Resolves the Central Server HTTP endpoint.
   */
  private getCentralServerUrl(): string {
    const raw =
      process.env.CENTRAL_SERVER_HTTP_URL ||
      process.env.CENTRAL_SERVER_URL ||
      'http://127.0.0.1:4000';
    let url = raw.replace(/^ws:\/\//, 'http://').replace(/^wss:\/\//, 'https://');
    if (url.endsWith('/v1/kiosks/stream')) {
      url = url.replace('/v1/kiosks/stream', '');
    }
    return url.replace(/\/+$/, '');
  }

  /**
   * Enqueues an offline escrow action to be reliably synchronized when Central Server is reachable.
   */
  public queueOfflineEscrowAction(
    action: 'SCHEDULE' | 'CANCEL' | 'REFUND_NOW',
    payload: {
      orderId: string;
      paymentId?: string;
      amountInPaise?: number;
      delayMs?: number;
      reason?: string;
    }
  ): void {
    try {
      db.prepare(`
        INSERT INTO escrow_pending_actions (id, action, order_id, payment_id, amount_in_paise, delay_ms, reason)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        uuidv4(),
        action,
        payload.orderId,
        payload.paymentId || null,
        payload.amountInPaise || null,
        payload.delayMs || null,
        payload.reason || null
      );
      console.log(`📦 [RefundEscrow] Queued offline escrow action [${action}] for order ${payload.orderId}`);
    } catch (e: any) {
      console.warn('[RefundEscrow] Failed to record offline escrow action:', e?.message || e);
    }
  }

  /**
   * Flushes all queued offline escrow actions to Central Server.
   */
  public async flushPendingEscrowActions(): Promise<void> {
    const rows = db.prepare(`SELECT * FROM escrow_pending_actions ORDER BY created_at ASC LIMIT 50`).all() as any[];
    if (!rows || rows.length === 0) return;

    console.log(`🔄 [RefundEscrow] Flushing ${rows.length} pending offline escrow actions to Central Server...`);
    const centralUrl = this.getCentralServerUrl();

    for (const row of rows) {
      try {
        let endpoint = '';
        let body: any = {};

        if (row.action === 'SCHEDULE') {
          endpoint = `${centralUrl}/v1/escrow/schedule`;
          body = {
            orderId: row.order_id,
            paymentId: row.payment_id,
            amountInPaise: row.amount_in_paise,
            delayMs: row.delay_ms || REDIS_TTLS.REFUND_CLAIM * 1000,
            reason: row.reason || 'Terminal print failure mid-job or pre-feed',
          };
        } else if (row.action === 'CANCEL') {
          endpoint = `${centralUrl}/v1/escrow/cancel`;
          body = {
            orderId: row.order_id,
            reason: row.reason || 'SETTLED_CASH_MANUAL',
          };
        } else if (row.action === 'REFUND_NOW') {
          endpoint = `${centralUrl}/v1/escrow/refund-now`;
          body = {
            orderId: row.order_id,
          };
        }

        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(6000),
        });

        // 200/201 = success; 404 = already settled/removed on Central Server
        if (res.ok || res.status === 404) {
          db.prepare(`DELETE FROM escrow_pending_actions WHERE id = ?`).run(row.id);
          console.log(`✅ [RefundEscrow] Flushed pending action [${row.action}] for order ${row.order_id}`);
        } else {
          db.prepare(`UPDATE escrow_pending_actions SET attempts = attempts + 1 WHERE id = ?`).run(row.id);
        }
      } catch (err: any) {
        console.warn(`[RefundEscrow] Could not flush action [${row.action}] for order ${row.order_id}:`, err?.message || err);
        db.prepare(`UPDATE escrow_pending_actions SET attempts = attempts + 1 WHERE id = ?`).run(row.id);
        break; // Stop loop if Central Server is still unreachable
      }
    }
  }

  /**
   * Handles terminal print failures (jams, hardware aborts, exhausted retries).
   * Generates a 4-digit OTP, puts the payment in PENDING_CLAIM, and registers the 10m escrow timer.
   */
  public async handleTerminalJobFailure(
    jobId: string,
    reason?: string
  ): Promise<{ payment: PaymentRow; otp: string; claimExpiresAt: string } | null> {
    const payment = db.prepare(`
      SELECT * FROM payments
      WHERE print_job_id = ? AND status = 'captured' AND refund_status = 'NONE'
    `).get(jobId) as PaymentRow | undefined;

    if (!payment) {
      console.log(`[RefundEscrow] No captured payment requiring escrow refund for job ${jobId}`);
      return null;
    }

    // Generate single-use 4-digit numeric OTP (Pillar 8: 1000 - 9999)
    const otp = crypto.randomInt(1000, 10000).toString();
    const claimExpiresAt = new Date(Date.now() + REDIS_TTLS.REFUND_CLAIM * 1000).toISOString();

    // Cache in Redis with 10-minute TTL
    if (redisConnection.status === 'ready') {
      try {
        await redisConnection.setex(REDIS_KEYS.refundOtp(payment.id), REDIS_TTLS.REFUND_CLAIM, otp);
        await redisConnection.setex(REDIS_KEYS.refundOtp(payment.order_id), REDIS_TTLS.REFUND_CLAIM, otp);
      } catch {
        inMemoryOtps.set(payment.id, { otp, expiresAt: Date.now() + REDIS_TTLS.REFUND_CLAIM * 1000 });
        inMemoryOtps.set(payment.order_id, { otp, expiresAt: Date.now() + REDIS_TTLS.REFUND_CLAIM * 1000 });
      }
    } else {
      inMemoryOtps.set(payment.id, { otp, expiresAt: Date.now() + REDIS_TTLS.REFUND_CLAIM * 1000 });
      inMemoryOtps.set(payment.order_id, { otp, expiresAt: Date.now() + REDIS_TTLS.REFUND_CLAIM * 1000 });
    }

    // Update SQLite payments Cold Tier
    db.prepare(`
      UPDATE payments
      SET refund_otp = ?,
          refund_status = 'PENDING_CLAIM',
          claim_expires_at = ?,
          updated_at = datetime('now')
      WHERE id = ?
    `).run(otp, claimExpiresAt, payment.id);

    // Schedule 10-minute digital escrow on Central Platform Server
    const centralUrl = this.getCentralServerUrl();
    try {
      const res = await fetch(`${centralUrl}/v1/escrow/schedule`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orderId: payment.order_id,
          paymentId: payment.gateway_reference_id || payment.id,
          amountInPaise: payment.amount,
          delayMs: REDIS_TTLS.REFUND_CLAIM * 1000,
          reason: reason || 'Terminal print failure mid-job or pre-feed',
        }),
        signal: AbortSignal.timeout(6000),
      });
      if (res.ok) {
        console.log(`⏱️ [RefundEscrow] Scheduled 10m digital refund timer for order ${payment.order_id} on Central Server`);
      } else {
        this.queueOfflineEscrowAction('SCHEDULE', {
          orderId: payment.order_id,
          paymentId: payment.gateway_reference_id || payment.id,
          amountInPaise: payment.amount,
          delayMs: REDIS_TTLS.REFUND_CLAIM * 1000,
          reason: reason || 'Terminal print failure mid-job or pre-feed',
        });
      }
    } catch (err: any) {
      console.warn(`[RefundEscrow] Failed to schedule central escrow for order ${payment.order_id}:`, err?.message || err);
      this.queueOfflineEscrowAction('SCHEDULE', {
        orderId: payment.order_id,
        paymentId: payment.gateway_reference_id || payment.id,
        amountInPaise: payment.amount,
        delayMs: REDIS_TTLS.REFUND_CLAIM * 1000,
        reason: reason || 'Terminal print failure mid-job or pre-feed',
      });
    }

    // Emit live customer and admin event
    eventBus.emit('customer:refund:pending', {
      paymentId: payment.id,
      orderId: payment.order_id,
      amount: payment.amount,
      refundOtp: otp,
      claimExpiresAt,
      reason: reason || 'Print interrupted',
    });

    eventBus.emit('admin:refund:pending', {
      paymentId: payment.id,
      orderId: payment.order_id,
      amount: payment.amount,
      claimExpiresAt,
    });

    return { payment, otp, claimExpiresAt };
  }

  /**
   * Cashier 4-digit OTP Counter Handshake (Tier 3 Action 1: Settle in Cash at Counter).
   * Enforces 3-strike brute-force lockout defense (Pillar 8).
   */
  public async claimCash(
    paymentIdOrOrderId: string,
    inputOtp: string
  ): Promise<{
    success: boolean;
    status: number;
    error?: string;
    strikes?: number;
    attemptsRemaining?: number;
    locked?: boolean;
    paymentId?: string;
    orderId?: string;
  }> {
    const payment = db.prepare(`
      SELECT * FROM payments WHERE id = ? OR order_id = ?
    `).get(paymentIdOrOrderId, paymentIdOrOrderId) as PaymentRow | undefined;

    if (!payment) {
      return { success: false, status: 404, error: 'Payment record not found.' };
    }

    if (payment.refund_status !== 'PENDING_CLAIM') {
      return {
        success: false,
        status: 400,
        error: `Payment is in '${payment.refund_status}' status, cannot settle cash refund.`,
      };
    }

    // 1. Check brute-force lockout status (3-strike policy)
    let isLocked = false;
    if (redisConnection.status === 'ready') {
      try {
        const lockVal = await redisConnection.get(REDIS_KEYS.refundLockout(payment.id));
        isLocked = Boolean(lockVal);
      } catch {}
    } else {
      const memLock = inMemoryStrikes.get(payment.id);
      if (memLock?.lockedUntil && memLock.lockedUntil > Date.now()) {
        isLocked = true;
      }
    }

    if (isLocked) {
      return {
        success: false,
        status: 429,
        locked: true,
        error: 'Too many incorrect attempts (3 strikes reached). This claim is locked for 15 minutes to prevent brute-forcing.',
      };
    }

    // 2. Fetch expected OTP
    let expectedOtp = payment.refund_otp;
    if (redisConnection.status === 'ready') {
      try {
        const redisOtp = await redisConnection.get(REDIS_KEYS.refundOtp(payment.id));
        if (redisOtp) expectedOtp = redisOtp;
      } catch {}
    } else {
      const mem = inMemoryOtps.get(payment.id);
      if (mem && mem.expiresAt > Date.now()) expectedOtp = mem.otp;
    }

    const cleanInputOtp = String(inputOtp || '').trim();

    // 3. Verify OTP constant-time
    const isMatch =
      Boolean(expectedOtp) &&
      cleanInputOtp.length === expectedOtp!.length &&
      crypto.timingSafeEqual(Buffer.from(cleanInputOtp), Buffer.from(expectedOtp!));

    if (!isMatch) {
      // Increment strikes
      let strikes = 1;
      if (redisConnection.status === 'ready') {
        try {
          strikes = await redisConnection.incr(REDIS_KEYS.refundStrikes(payment.id));
          await redisConnection.expire(REDIS_KEYS.refundStrikes(payment.id), REDIS_TTLS.REFUND_LOCKOUT);
        } catch {
          const mem = inMemoryStrikes.get(payment.id) || { count: 0 };
          mem.count += 1;
          strikes = mem.count;
          inMemoryStrikes.set(payment.id, mem);
        }
      } else {
        const mem = inMemoryStrikes.get(payment.id) || { count: 0 };
        mem.count += 1;
        strikes = mem.count;
        inMemoryStrikes.set(payment.id, mem);
      }

      if (strikes >= 3) {
        // Enforce 15-minute lock
        if (redisConnection.status === 'ready') {
          try {
            await redisConnection.setex(REDIS_KEYS.refundLockout(payment.id), REDIS_TTLS.REFUND_LOCKOUT, '1');
          } catch {}
        }
        const mem = inMemoryStrikes.get(payment.id) || { count: 3 };
        mem.lockedUntil = Date.now() + REDIS_TTLS.REFUND_LOCKOUT * 1000;
        inMemoryStrikes.set(payment.id, mem);

        return {
          success: false,
          status: 403,
          strikes: 3,
          locked: true,
          error: 'Security Lockout: 3 incorrect OTP attempts recorded. Counter claim locked for 15 minutes.',
        };
      }

      const remaining = 3 - strikes;
      return {
        success: false,
        status: 400,
        strikes,
        attemptsRemaining: remaining,
        error: `Incorrect OTP. ${remaining} attempt${remaining === 1 ? '' : 's'} remaining before 15-minute lockout.`,
      };
    }

    // 4. Valid OTP: Settle cash refund
    if (redisConnection.status === 'ready') {
      try {
        await redisConnection.del(REDIS_KEYS.refundOtp(payment.id));
        await redisConnection.del(REDIS_KEYS.refundOtp(payment.order_id));
        await redisConnection.del(REDIS_KEYS.refundStrikes(payment.id));
        await redisConnection.del(REDIS_KEYS.refundLockout(payment.id));
      } catch {}
    }
    inMemoryOtps.delete(payment.id);
    inMemoryOtps.delete(payment.order_id);
    inMemoryStrikes.delete(payment.id);

    // Atomic CAS update: ensure payment is still PENDING_CLAIM
    const updateRes = db.prepare(`
      UPDATE payments
      SET refund_status = 'SETTLED_CASH',
          updated_at = datetime('now')
      WHERE id = ? AND refund_status = 'PENDING_CLAIM'
    `).run(payment.id);

    if (updateRes.changes === 0) {
      return {
        success: false,
        status: 409,
        error: 'Conflict: This refund claim has already been resolved or processed by another action.',
      };
    }

    // Unlink the printed file now that cash has been settled
    try {
      const jobRow = db.prepare(`SELECT file_path FROM print_jobs WHERE id = ?`).get(payment.print_job_id) as any;
      if (jobRow?.file_path && fs.existsSync(jobRow.file_path)) {
        fs.unlinkSync(jobRow.file_path);
      }
    } catch {}

    // Cancel Central Server digital escrow refund
    const centralUrl = this.getCentralServerUrl();
    try {
      const res = await fetch(`${centralUrl}/v1/escrow/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orderId: payment.order_id,
          reason: 'SETTLED_CASH_MANUAL',
        }),
        signal: AbortSignal.timeout(6000),
      });
      if (res.ok) {
        console.log(`✅ [RefundEscrow] Central digital escrow refund cancelled for order ${payment.order_id} (Settled in cash at counter)`);
      } else {
        this.queueOfflineEscrowAction('CANCEL', { orderId: payment.order_id, reason: 'SETTLED_CASH_MANUAL' });
      }
    } catch (err: any) {
      console.warn(`[RefundEscrow] Failed to notify Central Server of escrow cancellation:`, err?.message || err);
      this.queueOfflineEscrowAction('CANCEL', { orderId: payment.order_id, reason: 'SETTLED_CASH_MANUAL' });
    }

    eventBus.emit('customer:refund:settled', {
      paymentId: payment.id,
      orderId: payment.order_id,
      method: 'CASH',
      amount: payment.amount,
    });

    return {
      success: true,
      status: 200,
      paymentId: payment.id,
      orderId: payment.order_id,
    };
  }

  /**
   * Cashier Action 2: Reroute / Reprint Remaining Pages for Free.
   */
  public async claimReprint(
    paymentIdOrOrderId: string,
    options?: { targetPrinter?: string; otp?: string }
  ): Promise<{
    success: boolean;
    status: number;
    error?: string;
    paymentId?: string;
    orderId?: string;
    jobId?: string;
  }> {
    const payment = db.prepare(`
      SELECT * FROM payments WHERE id = ? OR order_id = ?
    `).get(paymentIdOrOrderId, paymentIdOrOrderId) as PaymentRow | undefined;

    if (!payment) {
      return { success: false, status: 404, error: 'Payment record not found.' };
    }

    if (payment.refund_status !== 'PENDING_CLAIM') {
      return {
        success: false,
        status: 400,
        error: `Payment is in '${payment.refund_status}' status, cannot resolve via reprint.`,
      };
    }

    // Optional OTP verification for Reprint Handshake
    if (options?.otp) {
      let expectedOtp = payment.refund_otp;
      if (redisConnection.status === 'ready') {
        try {
          const redisOtp = await redisConnection.get(REDIS_KEYS.refundOtp(payment.id));
          if (redisOtp) expectedOtp = redisOtp;
        } catch {}
      } else {
        const mem = inMemoryOtps.get(payment.id);
        if (mem && mem.expiresAt > Date.now()) expectedOtp = mem.otp;
      }

      const cleanInputOtp = String(options.otp).trim();
      const isMatch =
        Boolean(expectedOtp) &&
        cleanInputOtp.length === expectedOtp!.length &&
        crypto.timingSafeEqual(Buffer.from(cleanInputOtp), Buffer.from(expectedOtp!));

      if (!isMatch) {
        return { success: false, status: 400, error: 'Invalid OTP for reprint claim.' };
      }
    }

    const jobRow = db.prepare(`SELECT * FROM print_jobs WHERE id = ?`).get(payment.print_job_id) as any;
    if (!jobRow) {
      return { success: false, status: 404, error: 'Associated print job not found.' };
    }

    // Determine preserved file path
    let realFilePath = jobRow.file_path || '';
    if (!realFilePath || !fs.existsSync(realFilePath)) {
      // Check uploads directory for filename fallback
      const candidate = path.join(__dirname, '../../../uploads', jobRow.filename);
      if (fs.existsSync(candidate)) {
        realFilePath = candidate;
      }
    }

    // Atomic CAS update: ensure payment is still PENDING_CLAIM
    const updateRes = db.prepare(`
      UPDATE payments
      SET refund_status = 'REPRINT_RESOLVED',
          updated_at = datetime('now')
      WHERE id = ? AND refund_status = 'PENDING_CLAIM'
    `).run(payment.id);

    if (updateRes.changes === 0) {
      return {
        success: false,
        status: 409,
        error: 'Conflict: This refund claim has already been resolved or processed by another action.',
      };
    }

    // Clean up refund OTP/locks
    if (redisConnection.status === 'ready') {
      try {
        await redisConnection.del(REDIS_KEYS.refundOtp(payment.id));
        await redisConnection.del(REDIS_KEYS.refundOtp(payment.order_id));
        await redisConnection.del(REDIS_KEYS.refundStrikes(payment.id));
        await redisConnection.del(REDIS_KEYS.refundLockout(payment.id));
      } catch {}
    }
    inMemoryOtps.delete(payment.id);
    inMemoryOtps.delete(payment.order_id);
    inMemoryStrikes.delete(payment.id);

    db.prepare(`
      UPDATE print_jobs
      SET status = 'queued',
          error_message = NULL,
          completed_at = NULL
      WHERE id = ?
    `).run(jobRow.id);

    // Reconstruct BullMQ jobData with valid filePath preserved
    const jobData: PrintJobData = {
      id: jobRow.id,
      filename: jobRow.filename,
      filePath: realFilePath,
      owner: 'Guest',
      sessionId: jobRow.session_id,
      pages: jobRow.pages,
      copies: jobRow.copies,
      colorMode: jobRow.color_mode,
      duplex: jobRow.duplex,
      orientation: 'portrait',
      targetPrinter: options?.targetPrinter,
      cost: 0, // Free reprint
      attemptedPrinters: [],
      submittedAt: new Date().toISOString(),
    };

    if (redisConnection.status === 'ready') {
      try {
        await printMasterQueue.add('print', jobData, { jobId: jobRow.id });
      } catch (err: any) {
        console.error('[RefundEscrow] Failed to re-enqueue reprint to printMasterQueue:', err?.message || err);
      }
    }

    // Cancel Central Server digital escrow refund
    const centralUrl = this.getCentralServerUrl();
    try {
      const res = await fetch(`${centralUrl}/v1/escrow/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orderId: payment.order_id,
          reason: 'RESOLVED_VIA_REPRINT',
        }),
        signal: AbortSignal.timeout(6000),
      });
      if (res.ok) {
        console.log(`✅ [RefundEscrow] Central digital escrow refund cancelled for order ${payment.order_id} (Resolved via Free Reprint)`);
      } else {
        this.queueOfflineEscrowAction('CANCEL', { orderId: payment.order_id, reason: 'RESOLVED_VIA_REPRINT' });
      }
    } catch (err: any) {
      console.warn(`[RefundEscrow] Failed to notify Central Server of escrow cancellation:`, err?.message || err);
      this.queueOfflineEscrowAction('CANCEL', { orderId: payment.order_id, reason: 'RESOLVED_VIA_REPRINT' });
    }

    eventBus.emit('customer:job:active', {
      sessionId: jobRow.session_id,
      id: jobRow.id,
      data: jobData,
      isReprint: true,
    });

    return {
      success: true,
      status: 200,
      paymentId: payment.id,
      orderId: payment.order_id,
      jobId: jobRow.id,
    };
  }

  /**
   * Cashier Action 3: Dispatch Digital Refund Now.
   */
  public async claimDigitalRefundNow(paymentIdOrOrderId: string): Promise<{
    success: boolean;
    status: number;
    error?: string;
  }> {
    const payment = db.prepare(`
      SELECT * FROM payments WHERE id = ? OR order_id = ?
    `).get(paymentIdOrOrderId, paymentIdOrOrderId) as PaymentRow | undefined;

    if (!payment) {
      return { success: false, status: 404, error: 'Payment record not found.' };
    }

    if (payment.refund_status !== 'PENDING_CLAIM') {
      return {
        success: false,
        status: 400,
        error: `Payment is in '${payment.refund_status}' status, cannot trigger digital refund.`,
      };
    }

    const centralUrl = this.getCentralServerUrl();
    try {
      const res = await fetch(`${centralUrl}/v1/escrow/refund-now`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId: payment.order_id }),
        signal: AbortSignal.timeout(6000),
      });

      if (!res.ok) {
        const text = await res.text();
        return { success: false, status: 502, error: `Central server rejected immediate refund: ${text}` };
      }
    } catch (err: any) {
      return { success: false, status: 502, error: `Failed to contact Central Server: ${err?.message || err}` };
    }

    const updateRes = db.prepare(`
      UPDATE payments
      SET refund_status = 'GATEWAY_REFUNDED',
          updated_at = datetime('now')
      WHERE id = ? AND refund_status = 'PENDING_CLAIM'
    `).run(payment.id);

    if (updateRes.changes === 0) {
      return { success: false, status: 409, error: 'Conflict: Refund was already resolved.' };
    }

    // Clean up OTP/strikes
    if (redisConnection.status === 'ready') {
      try {
        await redisConnection.del(REDIS_KEYS.refundOtp(payment.id));
        await redisConnection.del(REDIS_KEYS.refundOtp(payment.order_id));
        await redisConnection.del(REDIS_KEYS.refundStrikes(payment.id));
        await redisConnection.del(REDIS_KEYS.refundLockout(payment.id));
      } catch {}
    }
    inMemoryOtps.delete(payment.id);
    inMemoryOtps.delete(payment.order_id);
    inMemoryStrikes.delete(payment.id);

    // Unlink the file
    try {
      const jobRow = db.prepare(`SELECT file_path FROM print_jobs WHERE id = ?`).get(payment.print_job_id) as any;
      if (jobRow?.file_path && fs.existsSync(jobRow.file_path)) {
        fs.unlinkSync(jobRow.file_path);
      }
    } catch {}

    return { success: true, status: 200 };
  }

  /**
   * Mode 2 Cashier 1-Tap Print Release.
   */
  public async releasePrintByCashier(paymentIdOrOrderId: string): Promise<{
    success: boolean;
    status: number;
    jobId?: string;
    error?: string;
  }> {
    const payment = db.prepare(`
      SELECT * FROM payments WHERE id = ? OR order_id = ?
    `).get(paymentIdOrOrderId, paymentIdOrOrderId) as PaymentRow | undefined;

    if (!payment) {
      return { success: false, status: 404, error: 'Payment not found.' };
    }

    if (payment.status === 'captured') {
      return { success: false, status: 400, error: 'Payment has already been captured and print released.' };
    }

    const jobRow = db.prepare(`SELECT * FROM print_jobs WHERE id = ?`).get(payment.print_job_id) as any;
    if (!jobRow) {
      return { success: false, status: 404, error: 'Associated print job not found.' };
    }

    if (jobRow.status !== 'awaiting_payment') {
      return { success: false, status: 400, error: `Job is already in '${jobRow.status}' state.` };
    }

    // Atomic CAS update: mark payment captured only if currently awaiting_payment
    const updateRes = db.prepare(`
      UPDATE payments
      SET status = 'captured',
          updated_at = datetime('now')
      WHERE id = ? AND status = 'awaiting_payment'
    `).run(payment.id);

    if (updateRes.changes === 0) {
      return { success: false, status: 409, error: 'Conflict: Job was already released or captured.' };
    }

    // Mark job queued
    db.prepare(`
      UPDATE print_jobs
      SET status = 'queued'
      WHERE id = ?
    `).run(jobRow.id);

    const jobData: PrintJobData = {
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

    if (redisConnection.status === 'ready') {
      try {
        await printMasterQueue.add('print', jobData, { jobId: jobRow.id });
      } catch (err: any) {
        console.error('[RefundEscrow] Failed to add released job to printMasterQueue:', err?.message || err);
      }
    }

    eventBus.emit('customer:job:active', {
      sessionId: jobRow.session_id,
      id: jobRow.id,
      data: jobData,
    });

    return {
      success: true,
      status: 200,
      jobId: jobRow.id,
    };
  }

  /**
   * Resets OTP strike counters and lockout flags for a payment.
   */
  public async resetLockout(paymentIdOrOrderId: string): Promise<void> {
    const payment = db.prepare(`SELECT id, order_id FROM payments WHERE id = ? OR order_id = ?`).get(paymentIdOrOrderId, paymentIdOrOrderId) as any;
    const id = payment?.id || paymentIdOrOrderId;
    const orderId = payment?.order_id || paymentIdOrOrderId;

    if (redisConnection.status === 'ready') {
      try {
        await redisConnection.del(REDIS_KEYS.refundLockout(id));
        await redisConnection.del(REDIS_KEYS.refundStrikes(id));
        await redisConnection.del(REDIS_KEYS.refundLockout(orderId));
        await redisConnection.del(REDIS_KEYS.refundStrikes(orderId));
      } catch {}
    }
    inMemoryStrikes.delete(id);
    inMemoryStrikes.delete(orderId);
  }
}

export const refundEscrowService = new RefundEscrowService();
