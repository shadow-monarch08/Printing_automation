import http from 'http';
import fs from 'fs';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import db from '../src/infrastructure/database';
import { redisConnection } from '../src/infrastructure/redis';
import kioskApp from '../src/app';
import { centralClientService } from '../src/app/services/centralClient.service';
import { refundEscrowService } from '../src/app/services/refundEscrow.service';
import { eventBus } from '../src/app/utils/eventBus';

// Import Module 1 & Central Control Plane apps
const { createApp: createMockGatewayApp } = require('../../../mock-gateway/src/app');
const { createCentralServer } = require('../../../central-nms/backend/src/server.node');
const { getOrCreateNodeDatabase } = require('../../../central-nms/backend/src/db/nodeDb');
const { OrderRepository } = require('../../../central-nms/backend/src/db/repositories/order.repo');
const { PaymentRepository } = require('../../../central-nms/backend/src/db/repositories/payment.repo');

function assert(condition: boolean, message: string) {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

async function run3TierE2ETests() {
  console.log('================================================================');
  console.log('🌐 RUNNING 3-TIER DISTRIBUTED PAYMENT END-TO-END INTEGRATION TEST');
  console.log('   Tier 1: Mock Payment Gateway (:5001)');
  console.log('   Tier 2: Central NMS Control Plane (:4000)');
  console.log('   Tier 3: Kiosk Edge Engine (:3000)');
  console.log('================================================================\n');

  let passed = 0;
  let failed = 0;

  // 1. Boot Tier 1: Mock Payment Gateway (:5001)
  const mockGwApp = createMockGatewayApp();
  const mockGwServer = http.createServer(mockGwApp);
  await new Promise<void>((resolve) => mockGwServer.listen(5001, '127.0.0.1', () => resolve()));
  console.log('🟢 [Tier 1] Mock Payment Gateway running at http://127.0.0.1:5001');

  // 2. Boot Tier 2: Central Platform Server (:4000)
  const { server: centralServer, wss: centralWss } = createCentralServer();
  await new Promise<void>((resolve) => centralServer.listen(4000, '127.0.0.1', () => resolve()));
  console.log('🟢 [Tier 2] Central NMS Control Plane running at http://127.0.0.1:4000');

  // 3. Boot Tier 3: Kiosk Edge Server (:3000)
  const kioskServer = http.createServer(kioskApp);
  await new Promise<void>((resolve) => kioskServer.listen(3000, '127.0.0.1', () => resolve()));
  console.log('🟢 [Tier 3] Kiosk Edge Server running at http://127.0.0.1:3000');

  // Configure environment for Kiosk
  process.env.CENTRAL_SERVER_WS_URL = 'ws://127.0.0.1:4000/v1/kiosks/stream';
  process.env.CENTRAL_SERVER_HTTP_URL = 'http://127.0.0.1:4000';
  process.env.KIOSK_ID = 'kiosk_delhi_042';
  process.env.KIOSK_TOKEN = 'kiosk_secure_token_secret';

  // Connect Outbound WebSocket from Kiosk to Central Server
  centralClientService.start();

  // Wait 600ms for WebSocket handshake to complete
  await new Promise((r) => setTimeout(r, 600));
  assert(centralClientService.isConnected(), 'Kiosk must establish open outbound WebSocket to Central Server');
  console.log('🔗 [Outbound WS] Kiosk established authenticated WebSocket connection to Central Server');

  try {
    // -------------------------------------------------------------
    // E2E Step 1: Customer Uploads Multi-Page PDF & Requests Order
    // -------------------------------------------------------------
    console.log('\n--- Step 1: Customer Initiates Print Order on Kiosk ---');
    const testUploadDir = path.join(__dirname, '../uploads');
    if (!fs.existsSync(testUploadDir)) fs.mkdirSync(testUploadDir, { recursive: true });

    const customerPdfPath = path.join(testUploadDir, 'customer_contract.pdf');
    const pdfContent =
      '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n%%EOF';
    fs.writeFileSync(customerPdfPath, Buffer.from(pdfContent));

    // Prepare multipart form upload using Node fetch
    const formData = new FormData();
    const pdfBlob = new Blob([fs.readFileSync(customerPdfPath)], { type: 'application/pdf' });
    formData.append('file', pdfBlob, 'customer_contract.pdf');
    formData.append('copies', '2'); // 2 pages * 2 copies = 4 pages
    formData.append('colorMode', 'grayscale');
    formData.append('duplex', 'single');
    formData.append('sessionId', 'sess_e2e_customer_99');

    const orderRes = await fetch('http://127.0.0.1:3000/api/print/create-order', {
      method: 'POST',
      body: formData,
    });

    assert(orderRes.status === 201, `Create order must return 201, got ${orderRes.status}`);
    const orderData = (await orderRes.json()) as any;

    assert(orderData.success === true, 'Order creation must be successful');
    assert(Boolean(orderData.jobId), 'Order must return jobId');
    assert(Boolean(orderData.orderId), 'Order must return central orderId');
    assert(Boolean(orderData.checkoutUrl), 'Order must return gateway checkoutUrl');
    // 4 pages @ 200 paise = 800 paise (₹8.00)
    assert(orderData.amount === 800, `Authoritative amount must be 800 paise, got ${orderData.amount}`);

    console.log(`✅ [Step 1 Passed] Order Created: Job ${orderData.jobId}, Order ${orderData.orderId}, Checkout: ${orderData.checkoutUrl}`);
    passed++;

    // Verify Kiosk SQLite Staging
    const stagedPayment = db.prepare(`SELECT * FROM payments WHERE id = ?`).get(orderData.paymentId) as any;
    assert(stagedPayment.status === 'awaiting_payment', 'Payment must be staged in awaiting_payment in SQLite');

    const stagedJob = db.prepare(`SELECT * FROM print_jobs WHERE id = ?`).get(orderData.jobId) as any;
    assert(stagedJob.status === 'awaiting_payment', 'Print job must be staged in awaiting_payment in SQLite');
    console.log('✅ [Step 1 DB] Both payments and print_jobs securely staged in awaiting_payment in SQLite');

    // -------------------------------------------------------------
    // E2E Step 2: Customer Taps "Pay with Google Pay" on Mock Gateway
    // -------------------------------------------------------------
    console.log('\n--- Step 2: Customer Authorizes Payment on Mock Gateway ---');

    // Set up event listener on Kiosk to capture real-time payment authorization
    let receivedAuthEvent: any = null;
    const authListener = (event: any) => {
      if (event.id === orderData.jobId || event.orderId === orderData.orderId) {
        receivedAuthEvent = event;
      }
    };
    eventBus.on('customer:job:active', authListener);

    // Call Mock Gateway simulate pay endpoint
    const simPayRes = await fetch('http://127.0.0.1:5001/api/simulate-pay', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        orderId: orderData.orderId,
        paymentMethod: 'upi',
      }),
    });

    assert(simPayRes.ok, `Simulate pay must succeed, got ${simPayRes.status}`);
    const simPayData = (await simPayRes.json()) as any;
    assert(simPayData.status === 'simulated' || simPayData.result?.success === true, 'Simulated payment must return simulated status');
    assert(Boolean(simPayData.paymentId), 'Payment ID must be returned by gateway');

    console.log(`✅ [Step 2 Passed] Gateway processed payment ${simPayData.paymentId} and dispatched signed HMAC webhook`);
    passed++;

    // Wait 500ms for webhook -> Central Server -> WebSocket relay -> Kiosk execution
    await new Promise((r) => setTimeout(r, 600));
    eventBus.off('customer:job:active', authListener);

    // -------------------------------------------------------------
    // E2E Step 3: Verify Kiosk Captured Payment & Transitioned Job
    // -------------------------------------------------------------
    console.log('\n--- Step 3: Verify Kiosk Edge State & Realtime Dispatch ---');
    assert(receivedAuthEvent !== null, 'customer:job:active event must be received via WebSocket stream');

    const capturedPayment = db.prepare(`SELECT * FROM payments WHERE id = ?`).get(orderData.paymentId) as any;
    assert(capturedPayment.status === 'captured', `Payment status in SQLite must be 'captured', got ${capturedPayment.status}`);
    assert(capturedPayment.gateway_reference_id === simPayData.paymentId, 'gateway_reference_id must match gateway payment ID');

    const queuedJob = db.prepare(`SELECT * FROM print_jobs WHERE id = ?`).get(orderData.jobId) as any;
    assert(queuedJob.status === 'queued', `Print job status must transition to 'queued', got ${queuedJob.status}`);

    console.log(`✅ [Step 3 Passed] Kiosk SQLite updated: payments status=captured, print_jobs status=queued, real-time telemetry emitted`);

    // Verify Central NMS SQLite Database Persistence (Unified Control Plane)
    const { d1: centralD1 } = getOrCreateNodeDatabase();
    const centralOrder = await OrderRepository.findById(centralD1, orderData.orderId);
    assert(centralOrder !== null, 'Central NMS must persist platform_orders record');
    assert(centralOrder.status === 'paid', `Central NMS order status must be 'paid', got ${centralOrder?.status}`);
    assert(centralOrder.amount_paise === 800, `Central NMS order amount must be 800, got ${centralOrder?.amount_paise}`);
    assert(centralOrder.commission_paise === 16, `Central NMS commission must be 16 paise, got ${centralOrder?.commission_paise}`);

    const centralPayment = await PaymentRepository.findById(centralD1, simPayData.paymentId);
    assert(centralPayment !== null, 'Central NMS must persist payments record');
    assert(centralPayment.status === 'captured', `Central NMS payment status must be 'captured', got ${centralPayment?.status}`);
    console.log(`✅ [Step 3 Central DB] Central NMS platform_orders & payments verified in SQLite (status=paid, status=captured)`);
    passed++;

    // -------------------------------------------------------------
    // E2E Step 4: Terminal Jam Escrow Refund & Cashier Handshake
    // -------------------------------------------------------------
    console.log('\n--- Step 4: Simulate Terminal Hardware Jam & Counter Escrow Handshake ---');
    const jamRes = await refundEscrowService.handleTerminalJobFailure(orderData.jobId, 'Paper feed roller jam detected');
    assert(jamRes !== null, 'Terminal failure hook must return escrow record');
    assert(Boolean(jamRes!.otp), '4-digit OTP must be generated');

    const pendingPayment = db.prepare(`SELECT * FROM payments WHERE id = ?`).get(orderData.paymentId) as any;
    assert(pendingPayment.refund_status === 'PENDING_CLAIM', 'Payment must transition to PENDING_CLAIM');

    // Cashier inputs wrong OTP 3 times
    const cashierWrong1 = await refundEscrowService.claimCash(orderData.paymentId, '0000');
    assert(!cashierWrong1.success && cashierWrong1.strikes === 1, 'Cashier wrong attempt 1 must increment strikes');
    const cashierWrong2 = await refundEscrowService.claimCash(orderData.paymentId, '1111');
    assert(!cashierWrong2.success && cashierWrong2.strikes === 2, 'Cashier wrong attempt 2 must increment strikes');
    const cashierWrong3 = await refundEscrowService.claimCash(orderData.paymentId, '2222');
    assert(!cashierWrong3.success && cashierWrong3.locked === true, 'Cashier wrong attempt 3 must trigger 15m lockout');

    // Clear test lockout and submit valid OTP
    await refundEscrowService.resetLockout(orderData.paymentId);
    const cashierValid = await refundEscrowService.claimCash(orderData.paymentId, jamRes!.otp);
    assert(cashierValid.success && cashierValid.status === 200, 'Valid OTP must settle in cash');

    const settledPayment = db.prepare(`SELECT * FROM payments WHERE id = ?`).get(orderData.paymentId) as any;
    assert(settledPayment.refund_status === 'SETTLED_CASH', 'Payment refund_status must be SETTLED_CASH');

    console.log(`✅ [Step 4 Passed] 4-Digit Counter Handshake resolved: 3-strike lockout enforced, valid OTP settled cash`);
    passed++;

    // Clean up test file and records
    if (fs.existsSync(customerPdfPath)) fs.unlinkSync(customerPdfPath);
    db.prepare(`DELETE FROM payments WHERE id = ?`).run(orderData.paymentId);
    db.prepare(`DELETE FROM print_jobs WHERE id = ?`).run(orderData.jobId);
  } catch (err: any) {
    console.error('❌ E2E Integration Test Failed:', err.message);
    failed++;
  } finally {
    // Graceful teardown of all 3 servers
    centralClientService.stop();
    try { centralWss.close(); } catch {}
    await new Promise<void>((r) => mockGwServer.close(() => r()));
    await new Promise<void>((r) => centralServer.close(() => r()));
    await new Promise<void>((r) => kioskServer.close(() => r()));
    try { redisConnection.disconnect(); } catch {}
  }

  console.log('\n================================================================');
  console.log(`🏁 3-TIER E2E TEST COMPLETED: ${passed} Passed, ${failed} Failed`);
  console.log('================================================================\n');

  process.exit(failed > 0 ? 1 : 0);
}

run3TierE2ETests().catch((err) => {
  console.error('💥 Fatal error in E2E runner:', err);
  process.exit(1);
});
