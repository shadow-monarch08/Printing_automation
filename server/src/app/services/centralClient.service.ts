import WebSocket from 'ws';
import { URL } from 'url';
import db from '../../infrastructure/database';
import { redisConnection } from '../../infrastructure/redis';
import { REDIS_KEYS } from '../../infrastructure/redisKeys';
import { printMasterQueue, PrintJobData } from '../../infrastructure/printMaster.queue';
import { eventBus } from '../utils/eventBus';
import { getSystemConfig } from './config.db.service';
import * as paymentService from './payment.service';

export interface CentralWSMessage {
  type: 'PAYMENT_AUTHORIZED' | 'PAYMENT_FAILED' | 'PING' | 'PONG' | 'INFO';
  jobId?: string;
  orderId?: string;
  amount?: number;
  paymentId?: string;
  timestamp?: number;
  message?: string;
  [key: string]: any;
}

export class CentralClientService {
  private ws: WebSocket | null = null;
  private isExplicitlyStopped = false;
  private reconnectTimeout: NodeJS.Timeout | null = null;
  private heartbeatInterval: NodeJS.Timeout | null = null;
  private reconnectDelayMs = 1000;
  private readonly maxReconnectDelayMs = 30000;

  /**
   * Resolves the Central Server WebSocket URL from environment or configuration.
   */
  public resolveWsUrl(): string {
    const rawUrl =
      process.env.CENTRAL_SERVER_WS_URL ||
      process.env.CENTRAL_SERVER_URL ||
      'ws://127.0.0.1:4000/v1/kiosks/stream';

    let wsUrl = rawUrl.trim();
    if (wsUrl.startsWith('http://')) {
      wsUrl = 'ws://' + wsUrl.slice('http://'.length);
    } else if (wsUrl.startsWith('https://')) {
      wsUrl = 'wss://' + wsUrl.slice('https://'.length);
    }

    try {
      const parsed = new URL(wsUrl);
      if (!parsed.pathname || parsed.pathname === '/' || parsed.pathname === '') {
        parsed.pathname = '/v1/kiosks/stream';
      }
      return parsed.toString();
    } catch {
      return wsUrl.endsWith('/v1/kiosks/stream') ? wsUrl : `${wsUrl}/v1/kiosks/stream`;
    }
  }

  /**
   * Resolves the Central Server HTTP(S) base URL cleanly without WebSocket stream suffix.
   */
  public resolveHttpBaseUrl(): string {
    const raw =
      process.env.CENTRAL_SERVER_HTTP_URL ||
      process.env.CENTRAL_SERVER_URL ||
      'http://127.0.0.1:4000';
    let httpUrl = raw
      .trim()
      .replace(/^ws:\/\//, 'http://')
      .replace(/^wss:\/\//, 'https://')
      .replace(/\/+$/, '');
    if (httpUrl.endsWith('/api/v1/kiosks/stream')) {
      httpUrl = httpUrl.slice(0, -'/api/v1/kiosks/stream'.length);
    } else if (httpUrl.endsWith('/v1/kiosks/stream')) {
      httpUrl = httpUrl.slice(0, -'/v1/kiosks/stream'.length);
    }
    return httpUrl;
  }

  /**
   * Retrieves kiosk authentication credentials.
   */
  public getCredentials(): { kioskId: string; kioskToken: string } {
    const config = getSystemConfig();
    const kioskId =
      process.env.KIOSK_ID || config?.nmsDeviceId || 'kiosk_default_001';
    const kioskToken =
      process.env.KIOSK_TOKEN || config?.nmsDeviceSecret || 'kiosk_secure_token_secret';
    return { kioskId, kioskToken };
  }

  /**
   * Connects to the Central Server WebSocket stream.
   */
  public start(): void {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    this.isExplicitlyStopped = false;
    this.connect();
  }

  /**
   * Disconnects from Central Server and suspends automatic reconnect.
   */
  public stop(): void {
    this.isExplicitlyStopped = true;
    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = null;
    }
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
    if (this.ws) {
      try {
        this.ws.close(1000, 'Kiosk client stopping');
      } catch {
        // Ignore close error
      }
      this.ws = null;
    }
  }

  public isConnected(): boolean {
    return Boolean(this.ws && this.ws.readyState === WebSocket.OPEN);
  }

  private connect(): void {
    if (this.isExplicitlyStopped) return;

    const baseWsUrl = this.resolveWsUrl();
    const { kioskId, kioskToken } = this.getCredentials();

    let targetUrl: string;
    try {
      const parsed = new URL(baseWsUrl);
      parsed.searchParams.set('kioskId', kioskId);
      targetUrl = parsed.toString();
    } catch {
      targetUrl = `${baseWsUrl}?kioskId=${encodeURIComponent(kioskId)}`;
    }

    console.log(`[CentralClient] Connecting outbound WebSocket stream to ${baseWsUrl} as kiosk "${kioskId}"...`);

    try {
      this.ws = new WebSocket(targetUrl, {
        headers: {
          'x-kiosk-id': kioskId,
          'x-kiosk-token': kioskToken,
        },
      });

      this.ws.on('open', () => {
        console.log(`🟢 [CentralClient] Connected to Central Platform Server at ${baseWsUrl}`);
        this.reconnectDelayMs = 1000;
        this.startHeartbeat(kioskId);

        // Flush any pending escrow refund or cancellation actions queued while offline
        try {
          const { refundEscrowService } = require('./refundEscrow.service');
          refundEscrowService.flushPendingEscrowActions().catch(() => {});
        } catch {}
      });

      this.ws.on('message', async (data: WebSocket.Data) => {
        try {
          const rawString = typeof data === 'string' ? data : data.toString('utf8');
          const message: CentralWSMessage = JSON.parse(rawString);
          await this.handleMessage(message);
        } catch (err: any) {
          console.warn('[CentralClient] Failed to parse incoming WebSocket message:', err?.message || err);
        }
      });

      this.ws.on('close', (code, reason) => {
        console.warn(`⚠️ [CentralClient] WebSocket connection closed (code: ${code}, reason: ${reason.toString() || 'none'})`);
        this.stopHeartbeat();
        this.scheduleReconnect();
      });

      this.ws.on('error', (err: any) => {
        console.warn('[CentralClient] WebSocket stream error:', err?.message || err);
      });
    } catch (err: any) {
      console.error('[CentralClient] Connection initiation failed:', err?.message || err);
      this.scheduleReconnect();
    }
  }

  private startHeartbeat(kioskId: string): void {
    this.stopHeartbeat();
    this.heartbeatInterval = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        try {
          this.ws.send(
            JSON.stringify({
              type: 'PING',
              kioskId,
              timestamp: Math.floor(Date.now() / 1000),
            })
          );
        } catch {
          // Socket write failed, will reconnect on close/error
        }
      }
    }, 25000);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.isExplicitlyStopped) return;
    if (this.reconnectTimeout) return;

    console.log(`[CentralClient] Scheduling reconnect in ${this.reconnectDelayMs}ms...`);
    this.reconnectTimeout = setTimeout(() => {
      this.reconnectTimeout = null;
      this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, this.maxReconnectDelayMs);
      this.connect();
    }, this.reconnectDelayMs);
  }

  /**
   * Processes incoming Central Server messages.
   */
  public async handleMessage(message: CentralWSMessage): Promise<void> {
    if (!message || !message.type) return;

    if (message.type === 'PING') {
      const { kioskId } = this.getCredentials();
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ type: 'PONG', kioskId, timestamp: Math.floor(Date.now() / 1000) }));
      }
      return;
    }

    if (message.type === 'PONG' || message.type === 'INFO') {
      return;
    }

    if (message.type === 'PAYMENT_AUTHORIZED') {
      await this.handlePaymentAuthorized(message);
      return;
    }

    if (message.type === 'PAYMENT_FAILED') {
      await this.handlePaymentFailed(message);
      return;
    }
  }

  public async handlePaymentAuthorized(message: CentralWSMessage): Promise<void> {
    const { jobId, orderId, paymentId, amount } = message;
    if (!jobId && !orderId) {
      console.warn('[CentralClient] PAYMENT_AUTHORIZED received without jobId or orderId');
      return;
    }

    console.log(`💰 [CentralClient] PAYMENT_AUTHORIZED received for jobId: ${jobId}, orderId: ${orderId}, paymentId: ${paymentId}`);

    // Double-spend & replay defense (Pillar 5 CAS latching)
    const existingPayment = db.prepare(`
      SELECT status, print_job_id FROM payments WHERE (print_job_id = ? OR order_id = ?)
    `).get(jobId || '', orderId || '') as any;

    if (existingPayment?.status === 'captured') {
      console.log(`[CentralClient] Duplicate PAYMENT_AUTHORIZED ignored for job ${jobId || existingPayment.print_job_id}: already captured`);
      return;
    }

    // 1. Update SQLite payments record atomically
    const updatePaymentStmt = db.prepare(`
      UPDATE payments
      SET status = 'captured',
          gateway_reference_id = COALESCE(?, gateway_reference_id),
          updated_at = datetime('now')
      WHERE (print_job_id = ? OR order_id = ?) AND status != 'captured'
    `);
    const updateRes = updatePaymentStmt.run(paymentId || null, jobId || '', orderId || '');

    // 2. Fetch the target print job ID from payments if not explicitly supplied
    let targetJobId = jobId;
    if (!targetJobId && orderId) {
      targetJobId = existingPayment?.print_job_id;
      if (!targetJobId) {
        const paymentRow = db.prepare('SELECT print_job_id FROM payments WHERE order_id = ?').get(orderId) as any;
        if (paymentRow) {
          targetJobId = paymentRow.print_job_id;
        }
      }
    }

    if (!targetJobId) {
      console.warn(`[CentralClient] Unable to resolve targetJobId for orderId: ${orderId}`);
      return;
    }

    // If no row was transitioned (e.g. concurrent race condition), abort to prevent double-printing
    if (updateRes.changes === 0 && (!existingPayment || existingPayment.status !== 'awaiting_payment')) {
      console.warn(`[CentralClient] State CAS latch rejected duplicate or invalid payment capture for job ${targetJobId}`);
      return;
    }

    // 3. Update SQLite print_jobs status to 'queued'
    db.prepare(`
      UPDATE print_jobs
      SET status = 'queued'
      WHERE id = ?
    `).run(targetJobId);

    // 4. Retrieve staged job data safely (handles Redis, memory, and SQLite fallback with full filePath)
    const jobData = await paymentService.getStagedJob(targetJobId);

    // 5. Enqueue to BullMQ printMasterQueue
    if (jobData) {
      if (redisConnection.status === 'ready') {
        try {
          await printMasterQueue.add('print', jobData, { jobId: targetJobId });
          console.log(`🚀 [CentralClient] Enqueued job ${targetJobId} to printMasterQueue`);
          await paymentService.clearStagedJob(targetJobId);
        } catch (err: any) {
          console.error(`[CentralClient] Failed to enqueue job ${targetJobId} to BullMQ:`, err?.message || err);
        }
      }

      // 6. Emit real-time telemetry to customer UI
      eventBus.emit('customer:job:active', {
        sessionId: jobData.sessionId,
        id: targetJobId,
        data: jobData,
        orderId,
        paymentId,
        amount,
      });

      eventBus.emit('customer:job:queued', jobData);
    }
  }

  public async handlePaymentFailed(message: CentralWSMessage): Promise<void> {
    const { jobId, orderId, paymentId } = message;
    console.warn(`🛑 [CentralClient] PAYMENT_FAILED received for jobId: ${jobId}, orderId: ${orderId}`);

    // Update payments table
    db.prepare(`
      UPDATE payments
      SET status = 'failed',
          gateway_reference_id = COALESCE(?, gateway_reference_id),
          updated_at = datetime('now')
      WHERE print_job_id = ? OR order_id = ?
    `).run(paymentId || null, jobId || '', orderId || '');

    // Update print_jobs table
    if (jobId) {
      db.prepare(`
        UPDATE print_jobs
        SET status = 'failed',
            error_message = 'Payment declined or failed by bank',
            completed_at = datetime('now')
        WHERE id = ?
      `).run(jobId);
    }

    eventBus.emit('customer:job:failed', {
      id: jobId,
      orderId,
      reason: 'Payment was declined or failed',
    });
  }

  /**
   * Helper for tests or simulated local events.
   */
  public async simulateMessage(message: CentralWSMessage): Promise<void> {
    await this.handleMessage(message);
  }
}

export const centralClientService = new CentralClientService();
