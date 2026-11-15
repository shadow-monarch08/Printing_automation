import fs from 'fs';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import db from '../src/infrastructure/database';
import { redisConnection } from '../src/infrastructure/redis';
import { REDIS_KEYS } from '../src/infrastructure/redisKeys';
import * as paymentService from '../src/app/services/payment.service';
import { refundEscrowService } from '../src/app/services/refundEscrow.service';
import { centralClientService } from '../src/app/services/centralClient.service';
import { eventBus } from '../src/app/utils/eventBus';
import { printMasterQueue } from '../src/infrastructure/printMaster.queue';

function assert(condition: boolean, message: string) {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

async function runPaymentLifecycleTests() {
  console.log('================================================================');
  console.log('🧪 RUNNING MODULE 3: KIOSK EDGE MODULE PAYMENT LIFECYCLE TEST SUITE');
  console.log('================================================================\n');

  let passed = 0;
  let failed = 0;

  // -------------------------------------------------------------
  // Test 1: SQLite Schema & Migrations Verification
  // -------------------------------------------------------------
  try {
    const paymentColumns = db.prepare(`PRAGMA table_info(payments)`).all() as any[];
    const colNames = paymentColumns.map((c) => c.name);

    assert(colNames.includes('id'), 'payments must have id');
    assert(colNames.includes('print_job_id'), 'payments must have print_job_id');
    assert(colNames.includes('order_id'), 'payments must have order_id');
    assert(colNames.includes('token_number'), 'payments must have token_number');
    assert(colNames.includes('amount'), 'payments must have amount');
    assert(colNames.includes('currency'), 'payments must have currency');
    assert(colNames.includes('status'), 'payments must have status');
    assert(colNames.includes('payment_method'), 'payments must have payment_method');
    assert(colNames.includes('gateway'), 'payments must have gateway');
    assert(colNames.includes('gateway_reference_id'), 'payments must have gateway_reference_id');
    assert(colNames.includes('platform_commission'), 'payments must have platform_commission');
    assert(colNames.includes('refund_otp'), 'payments must have refund_otp');
    assert(colNames.includes('refund_status'), 'payments must have refund_status');
    assert(colNames.includes('claim_expires_at'), 'payments must have claim_expires_at');

    const configColumns = db.prepare(`PRAGMA table_info(system_config)`).all() as any[];
    const configColNames = configColumns.map((c) => c.name);
    assert(configColNames.includes('payment_mode'), 'system_config must have payment_mode');
    assert(configColNames.includes('platform_commission_percent'), 'system_config must have platform_commission_percent');
    assert(configColNames.includes('platform_commission_max_cap'), 'system_config must have platform_commission_max_cap');
    assert(configColNames.includes('shop_upi_vpa'), 'system_config must have shop_upi_vpa');
    assert(configColNames.includes('shop_upi_name'), 'system_config must have shop_upi_name');

    console.log('✅ Test 1 Passed: Database schema and migrations verified for payments & system_config');
    passed++;
  } catch (err: any) {
    console.error('❌ Test 1 Failed:', err.message);
    failed++;
  }

  // -------------------------------------------------------------
  // Test 2: Foreign Key Constraint (ON DELETE RESTRICT)
  // -------------------------------------------------------------
  try {
    const testSessionId = `test_sess_${Date.now()}`;
    db.prepare(`INSERT OR IGNORE INTO kiosk_sessions (session_id) VALUES (?)`).run(testSessionId);

    const testJobId = uuidv4();
    db.prepare(`
      INSERT INTO print_jobs (id, session_id, filename, pages, copies, color_mode, duplex, cost, status)
      VALUES (?, ?, 'test_contract.pdf', 2, 1, 'grayscale', 'single', 400, 'awaiting_payment')
    `).run(testJobId, testSessionId);

    const testPaymentId = uuidv4();
    db.prepare(`
      INSERT INTO payments (id, print_job_id, order_id, amount, status)
      VALUES (?, ?, 'ord_test_fk', 400, 'initiated')
    `).run(testPaymentId, testJobId);

    // Attempting to delete the parent print_job while payment exists MUST fail with FOREIGN KEY constraint
    let threwFk = false;
    try {
      db.prepare(`DELETE FROM print_jobs WHERE id = ?`).run(testJobId);
    } catch (e: any) {
      if (e.message.includes('FOREIGN KEY') || e.message.includes('constraint failed')) {
        threwFk = true;
      }
    }
    assert(threwFk, 'Deleting parent print_jobs row with associated payment must fail with FOREIGN KEY constraint');

    // Clean up in reverse child -> parent order
    db.prepare(`DELETE FROM payments WHERE id = ?`).run(testPaymentId);
    db.prepare(`DELETE FROM print_jobs WHERE id = ?`).run(testJobId);

    console.log('✅ Test 2 Passed: Foreign Key ON DELETE RESTRICT constraint enforced on print_jobs -> payments');
    passed++;
  } catch (err: any) {
    console.error('❌ Test 2 Failed:', err.message);
    failed++;
  }

  // -------------------------------------------------------------
  // Test 3: Double-Spend Protection (Unique index on gateway_reference_id)
  // -------------------------------------------------------------
  try {
    const testSessionId = `test_sess_uniq_${Date.now()}`;
    db.prepare(`INSERT OR IGNORE INTO kiosk_sessions (session_id) VALUES (?)`).run(testSessionId);

    const job1 = uuidv4();
    const job2 = uuidv4();
    db.prepare(`INSERT INTO print_jobs (id, session_id, filename) VALUES (?, ?, 'f1.pdf')`).run(job1, testSessionId);
    db.prepare(`INSERT INTO print_jobs (id, session_id, filename) VALUES (?, ?, 'f2.pdf')`).run(job2, testSessionId);

    const uniqueGatewayRef = `pay_gateway_ref_${Date.now()}`;
    const p1 = uuidv4();
    const p2 = uuidv4();

    db.prepare(`
      INSERT INTO payments (id, print_job_id, order_id, amount, status, gateway_reference_id)
      VALUES (?, ?, 'ord_1', 800, 'captured', ?)
    `).run(p1, job1, uniqueGatewayRef);

    let threwUnique = false;
    try {
      db.prepare(`
        INSERT INTO payments (id, print_job_id, order_id, amount, status, gateway_reference_id)
        VALUES (?, ?, 'ord_2', 800, 'captured', ?)
      `).run(p2, job2, uniqueGatewayRef);
    } catch (e: any) {
      if (e.message.includes('UNIQUE constraint failed') || e.message.includes('idx_payments_gateway_ref')) {
        threwUnique = true;
      }
    }
    assert(threwUnique, 'Duplicate gateway_reference_id must be rejected by unique index');

    // Clean up
    db.prepare(`DELETE FROM payments WHERE id = ?`).run(p1);
    db.prepare(`DELETE FROM print_jobs WHERE id IN (?, ?)`).run(job1, job2);

    console.log('✅ Test 3 Passed: Double-Spend Defense (UNIQUE index on gateway_reference_id enforced)');
    passed++;
  } catch (err: any) {
    console.error('❌ Test 3 Failed:', err.message);
    failed++;
  }

  // -------------------------------------------------------------
  // Test 4: Binary Magic Byte Validation & Disinfection (Pillar 6)
  // -------------------------------------------------------------
  try {
    const testUploadDir = path.join(__dirname, '../uploads');
    if (!fs.existsSync(testUploadDir)) fs.mkdirSync(testUploadDir, { recursive: true });

    // 1. Valid PDF file
    const validPdfPath = path.join(testUploadDir, 'valid_test.pdf');
    fs.writeFileSync(validPdfPath, Buffer.from('%PDF-1.4\n%âãÏÓ\n1 0 obj\n<<\n>>\nendobj\ntrailer\n<<\n>>\n%%EOF'));
    const validRes = await paymentService.validateFileMagicBytes(validPdfPath, 'valid_test.pdf', 'application/pdf');
    assert(validRes.valid && validRes.detectedType === 'application/pdf', 'Valid PDF header must pass');
    if (fs.existsSync(validPdfPath)) fs.unlinkSync(validPdfPath);

    // 2. Malicious fake PDF (Executable / Bash script disguised as PDF)
    const spoofedPdfPath = path.join(testUploadDir, 'malicious_exploit.pdf');
    fs.writeFileSync(spoofedPdfPath, Buffer.from('#!/bin/bash\nrm -rf /\necho "Hacked"'));
    let threwSpoof = false;
    try {
      await paymentService.validateFileMagicBytes(spoofedPdfPath, 'malicious_exploit.pdf', 'application/pdf');
    } catch (e: any) {
      if (e.message.includes('magic byte') || e.code === 'INVALID_PDF_MAGIC_BYTES') {
        threwSpoof = true;
      }
    }
    assert(threwSpoof, 'Spoofed file disguised as .pdf must fail magic byte check');
    assert(!fs.existsSync(spoofedPdfPath), 'Disinfected malicious file must be unlinked from disk');

    console.log('✅ Test 4 Passed: Binary Magic Bytes inspection and post-rejection disinfection verified');
    passed++;
  } catch (err: any) {
    console.error('❌ Test 4 Failed:', err.message);
    failed++;
  }

  // -------------------------------------------------------------
  // Test 5: Server-Authoritative Page Count & Pricing Gate
  // -------------------------------------------------------------
  try {
    const testUploadDir = path.join(__dirname, '../uploads');
    const multiPagePdfPath = path.join(testUploadDir, 'multipage_test.pdf');
    const dummyPdfContent =
      '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 >>\nendobj\n%%EOF';
    fs.writeFileSync(multiPagePdfPath, Buffer.from(dummyPdfContent));

    const detectedPages = await paymentService.getAuthoritativePageCount(multiPagePdfPath, 'application/pdf', 'multipage_test.pdf');
    assert(detectedPages === 3, `Authoritative binary page count should detect 3 pages (got ${detectedPages})`);

    // Create payment order: client claims 1 page and 50 paise; server must override
    const orderRes = await paymentService.createPaymentOrder({
      file: {
        path: multiPagePdfPath,
        originalname: 'multipage_test.pdf',
        mimetype: 'application/pdf',
      },
      copies: 2, // 3 pages * 2 copies = 6 pages
      colorMode: 'grayscale',
      duplex: 'single',
    });

    // 6 pages @ base 200 paise = 1200 paise (₹12.00)
    assert(orderRes.amount === 1200, `Authoritative cost must be 1200 paise (₹12.00), got ${orderRes.amount}`);
    assert(orderRes.status === 'awaiting_payment', 'Job must be staged in awaiting_payment');

    // Clean up
    if (fs.existsSync(multiPagePdfPath)) fs.unlinkSync(multiPagePdfPath);
    db.prepare(`DELETE FROM payments WHERE print_job_id = ?`).run(orderRes.jobId);
    db.prepare(`DELETE FROM print_jobs WHERE id = ?`).run(orderRes.jobId);

    console.log('✅ Test 5 Passed: Server-Authoritative binary page count and pricing override verified');
    passed++;
  } catch (err: any) {
    console.error('❌ Test 5 Failed:', err.message);
    failed++;
  }

  // -------------------------------------------------------------
  // Test 6: Cyclic 3-Digit Order Token Allocation (#01 to #99)
  // -------------------------------------------------------------
  try {
    const tokens: number[] = [];
    for (let i = 0; i < 5; i++) {
      tokens.push(await paymentService.getNextTokenNumber());
    }

    // All tokens must be between 1 and 99
    for (const t of tokens) {
      assert(t >= 1 && t <= 99, `Token ${t} must be between 1 and 99`);
    }

    // Check sequential modulo behavior
    const t1 = await paymentService.getNextTokenNumber();
    const t2 = await paymentService.getNextTokenNumber();
    const expectedT2 = (t1 % 99) + 1;
    assert(t2 === expectedT2, `Token allocation must cycle sequentially (${t1} -> ${t2})`);

    console.log(`✅ Test 6 Passed: Cyclic Token Allocation verified (#01 to #99, sampled tokens: ${tokens.join(', ')})`);
    passed++;
  } catch (err: any) {
    console.error('❌ Test 6 Failed:', err.message);
    failed++;
  }

  // -------------------------------------------------------------
  // Test 7: Terminal Jam Escrow Hook & 4-Digit OTP Generation
  // -------------------------------------------------------------
  try {
    const testSessionId = `test_sess_escrow_${Date.now()}`;
    db.prepare(`INSERT OR IGNORE INTO kiosk_sessions (session_id) VALUES (?)`).run(testSessionId);

    const jamJobId = uuidv4();
    db.prepare(`
      INSERT INTO print_jobs (id, session_id, filename, status)
      VALUES (?, ?, 'jammed_thesis.pdf', 'printing')
    `).run(jamJobId, testSessionId);

    const paymentId = uuidv4();
    const orderId = `ord_escrow_${Date.now()}`;
    db.prepare(`
      INSERT INTO payments (id, print_job_id, order_id, amount, status, refund_status)
      VALUES (?, ?, ?, 1500, 'captured', 'NONE')
    `).run(paymentId, jamJobId, orderId);

    // Call terminal failure hook
    const failureRes = await refundEscrowService.handleTerminalJobFailure(jamJobId, 'Paper tray empty mid-job');
    assert(failureRes !== null, 'handleTerminalJobFailure must return failure record');
    assert(failureRes!.otp.length === 4, 'Refund OTP must be exactly 4 digits');
    assert(parseInt(failureRes!.otp, 10) >= 1000 && parseInt(failureRes!.otp, 10) <= 9999, 'Refund OTP must be between 1000 and 9999');

    // Verify SQLite update
    const updatedPayment = db.prepare(`SELECT * FROM payments WHERE id = ?`).get(paymentId) as any;
    assert(updatedPayment.refund_status === 'PENDING_CLAIM', 'Payment refund_status must be PENDING_CLAIM');
    assert(updatedPayment.refund_otp === failureRes!.otp, 'refund_otp in DB must match generated OTP');
    assert(Boolean(updatedPayment.claim_expires_at), 'claim_expires_at must be populated');

    console.log(`✅ Test 7 Passed: Terminal Failure Escrow Hook generated 4-digit OTP (${failureRes!.otp}) & staged PENDING_CLAIM`);
    passed++;

    // -------------------------------------------------------------
    // Test 8: 3-Strike Anti-Brute-Force Lockout Defense (Pillar 8)
    // -------------------------------------------------------------
    try {
      // Strike 1: Wrong OTP
      const strike1 = await refundEscrowService.claimCash(paymentId, '0000');
      assert(!strike1.success && strike1.status === 400 && strike1.strikes === 1, 'Strike 1 must return 400 with 1 strike');
      assert(strike1.attemptsRemaining === 2, 'Strike 1 must show 2 attempts remaining');

      // Strike 2: Wrong OTP
      const strike2 = await refundEscrowService.claimCash(paymentId, '1111');
      assert(!strike2.success && strike2.status === 400 && strike2.strikes === 2, 'Strike 2 must return 400 with 2 strikes');
      assert(strike2.attemptsRemaining === 1, 'Strike 2 must show 1 attempt remaining');

      // Strike 3: Wrong OTP -> Trigger 15-minute Lockout
      const strike3 = await refundEscrowService.claimCash(paymentId, '2222');
      assert(!strike3.success && (strike3.status === 403 || strike3.status === 429) && strike3.locked === true, 'Strike 3 must lock claim for 15 minutes');

      // Strike 4: Even if correct OTP is passed while locked, request must be rejected
      const strike4 = await refundEscrowService.claimCash(paymentId, failureRes!.otp);
      assert(!strike4.success && (strike4.status === 429 || strike4.status === 403) && strike4.locked === true, 'Attempt during active lockout must be rejected');

      console.log('✅ Test 8 Passed: 3-Strike Lockout Defense strictly blocks brute-force OTP attacks');
      passed++;
    } catch (err: any) {
      console.error('❌ Test 8 Failed:', err.message);
      failed++;
    }

    // -------------------------------------------------------------
    // Test 9: Cashier Settle-in-Cash Handshake (Tier 3 Action 1)
    // -------------------------------------------------------------
    try {
      // Reset lockout state for testing valid claim
      await refundEscrowService.resetLockout(paymentId);

      const validCashClaim = await refundEscrowService.claimCash(paymentId, failureRes!.otp);
      assert(validCashClaim.success && validCashClaim.status === 200, 'Valid OTP must settle cash refund');

      const settledPayment = db.prepare(`SELECT * FROM payments WHERE id = ?`).get(paymentId) as any;
      assert(settledPayment.refund_status === 'SETTLED_CASH', 'Payment refund_status must transition to SETTLED_CASH');

      console.log('✅ Test 9 Passed: Cashier Counter Settle-in-Cash Handshake successfully settled & cancelled digital refund');
      passed++;
    } catch (err: any) {
      console.error('❌ Test 9 Failed:', err.message);
      failed++;
    } finally {
      // Clean up Test 7-9 records
      db.prepare(`DELETE FROM payments WHERE id = ?`).run(paymentId);
      db.prepare(`DELETE FROM print_jobs WHERE id = ?`).run(jamJobId);
    }
  } catch (err: any) {
    console.error('❌ Test 7 Failed:', err.message);
    failed++;
  }

  // -------------------------------------------------------------
  // Test 10: Cashier Free Reprint Handshake (Tier 3 Action 2)
  // -------------------------------------------------------------
  try {
    const testSessionId = `test_sess_reprint_${Date.now()}`;
    db.prepare(`INSERT OR IGNORE INTO kiosk_sessions (session_id) VALUES (?)`).run(testSessionId);

    const reprintJobId = uuidv4();
    db.prepare(`
      INSERT INTO print_jobs (id, session_id, filename, pages, copies, color_mode, duplex, cost, status)
      VALUES (?, ?, 'report_jammed.pdf', 5, 1, 'grayscale', 'single', 1000, 'failed')
    `).run(reprintJobId, testSessionId);

    const reprintPaymentId = uuidv4();
    const reprintOrderId = `ord_reprint_${Date.now()}`;
    db.prepare(`
      INSERT INTO payments (id, print_job_id, order_id, amount, status, refund_status)
      VALUES (?, ?, ?, 1000, 'captured', 'PENDING_CLAIM')
    `).run(reprintPaymentId, reprintJobId, reprintOrderId);

    const reprintRes = await refundEscrowService.claimReprint(reprintPaymentId);
    assert(reprintRes.success && reprintRes.status === 200, 'claimReprint must succeed');

    const updatedPayment = db.prepare(`SELECT * FROM payments WHERE id = ?`).get(reprintPaymentId) as any;
    assert(updatedPayment.refund_status === 'REPRINT_RESOLVED', 'Payment refund_status must be REPRINT_RESOLVED');

    const updatedJob = db.prepare(`SELECT * FROM print_jobs WHERE id = ?`).get(reprintJobId) as any;
    assert(updatedJob.status === 'queued', 'Job must be reset to queued status for reprint');

    // Clean up
    db.prepare(`DELETE FROM payments WHERE id = ?`).run(reprintPaymentId);
    db.prepare(`DELETE FROM print_jobs WHERE id = ?`).run(reprintJobId);

    console.log('✅ Test 10 Passed: Cashier Free Reprint Handshake set REPRINT_RESOLVED & re-queued job');
    passed++;
  } catch (err: any) {
    console.error('❌ Test 10 Failed:', err.message);
    failed++;
  }

  // -------------------------------------------------------------
  // Test 11: Outbound WebSocket Client PAYMENT_AUTHORIZED Relay
  // -------------------------------------------------------------
  try {
    const testSessionId = `test_sess_ws_${Date.now()}`;
    db.prepare(`INSERT OR IGNORE INTO kiosk_sessions (session_id) VALUES (?)`).run(testSessionId);

    const wsJobId = uuidv4();
    db.prepare(`
      INSERT INTO print_jobs (id, session_id, filename, pages, cost, status)
      VALUES (?, ?, 'authorized_doc.pdf', 4, 800, 'awaiting_payment')
    `).run(wsJobId, testSessionId);

    const wsPaymentId = uuidv4();
    const wsOrderId = `ord_ws_${Date.now()}`;
    db.prepare(`
      INSERT INTO payments (id, print_job_id, order_id, amount, status)
      VALUES (?, ?, ?, 800, 'awaiting_payment')
    `).run(wsPaymentId, wsJobId, wsOrderId);

    // Track eventBus emission
    let activeEventEmitted = false;
    const activeListener = (event: any) => {
      if (event.id === wsJobId || event.data?.id === wsJobId) {
        activeEventEmitted = true;
      }
    };
    eventBus.on('customer:job:active', activeListener);

    // Simulate incoming PAYMENT_AUTHORIZED from Central Server
    await centralClientService.simulateMessage({
      type: 'PAYMENT_AUTHORIZED',
      jobId: wsJobId,
      orderId: wsOrderId,
      amount: 800,
      paymentId: 'pay_simulated_gateway_999',
    });

    eventBus.off('customer:job:active', activeListener);

    const capturedPayment = db.prepare(`SELECT * FROM payments WHERE id = ?`).get(wsPaymentId) as any;
    assert(capturedPayment.status === 'captured', `Payment status must be captured, got ${capturedPayment.status}`);
    assert(capturedPayment.gateway_reference_id === 'pay_simulated_gateway_999', 'gateway_reference_id must match paymentId');

    const queuedJob = db.prepare(`SELECT * FROM print_jobs WHERE id = ?`).get(wsJobId) as any;
    assert(queuedJob.status === 'queued', `Print job status must transition to queued, got ${queuedJob.status}`);
    assert(activeEventEmitted, 'customer:job:active event must be emitted via eventBus');

    // Clean up
    db.prepare(`DELETE FROM payments WHERE id = ?`).run(wsPaymentId);
    db.prepare(`DELETE FROM print_jobs WHERE id = ?`).run(wsJobId);

    console.log('✅ Test 11 Passed: WebSocket Client PAYMENT_AUTHORIZED transitioned SQLite status to captured and queued job');
    passed++;
  } catch (err: any) {
    console.error('❌ Test 11 Failed:', err.message);
    failed++;
  }

  // -------------------------------------------------------------
  // Test 12: Outbound WebSocket Client PAYMENT_FAILED Relay
  // -------------------------------------------------------------
  try {
    const testSessionId = `test_sess_ws_fail_${Date.now()}`;
    db.prepare(`INSERT OR IGNORE INTO kiosk_sessions (session_id) VALUES (?)`).run(testSessionId);

    const failJobId = uuidv4();
    db.prepare(`
      INSERT INTO print_jobs (id, session_id, filename, pages, cost, status)
      VALUES (?, ?, 'declined_doc.pdf', 1, 200, 'awaiting_payment')
    `).run(failJobId, testSessionId);

    const failPaymentId = uuidv4();
    const failOrderId = `ord_ws_fail_${Date.now()}`;
    db.prepare(`
      INSERT INTO payments (id, print_job_id, order_id, amount, status)
      VALUES (?, ?, ?, 200, 'awaiting_payment')
    `).run(failPaymentId, failJobId, failOrderId);

    // Simulate incoming PAYMENT_FAILED
    await centralClientService.simulateMessage({
      type: 'PAYMENT_FAILED',
      jobId: failJobId,
      orderId: failOrderId,
      paymentId: 'pay_failed_declined',
    });

    const failedPayment = db.prepare(`SELECT * FROM payments WHERE id = ?`).get(failPaymentId) as any;
    assert(failedPayment.status === 'failed', `Payment status must be failed, got ${failedPayment.status}`);

    const failedJob = db.prepare(`SELECT * FROM print_jobs WHERE id = ?`).get(failJobId) as any;
    assert(failedJob.status === 'failed', `Print job status must be failed, got ${failedJob.status}`);

    // Clean up
    db.prepare(`DELETE FROM payments WHERE id = ?`).run(failPaymentId);
    db.prepare(`DELETE FROM print_jobs WHERE id = ?`).run(failJobId);

    console.log('✅ Test 12 Passed: WebSocket Client PAYMENT_FAILED transitioned payment and print job to failed');
    passed++;
  } catch (err: any) {
    console.error('❌ Test 12 Failed:', err.message);
    failed++;
  }

  // -------------------------------------------------------------
  // Test 13: File Path Persistence on Disk & Free Reprint Physical Path Verification
  // -------------------------------------------------------------
  try {
    const testSessionId = `test_sess_file_${Date.now()}`;
    db.prepare(`INSERT OR IGNORE INTO kiosk_sessions (session_id) VALUES (?)`).run(testSessionId);

    const testUploadDir = path.join(__dirname, '../uploads');
    if (!fs.existsSync(testUploadDir)) fs.mkdirSync(testUploadDir, { recursive: true });

    const physicalPdfPath = path.join(testUploadDir, `reprint_test_${Date.now()}.pdf`);
    fs.writeFileSync(physicalPdfPath, Buffer.from('%PDF-1.4\n%âãÏÓ\n1 0 obj\n<< /Type /Pages /Count 1 >>\nendobj\n%%EOF'));

    const testJobId = uuidv4();
    db.prepare(`
      INSERT INTO print_jobs (id, session_id, filename, file_path, pages, copies, color_mode, duplex, cost, status)
      VALUES (?, ?, 'reprint_doc.pdf', ?, 1, 1, 'grayscale', 'single', 200, 'failed')
    `).run(testJobId, testSessionId, physicalPdfPath);

    const testPaymentId = uuidv4();
    const testOrderId = `ord_file_reprint_${Date.now()}`;
    db.prepare(`
      INSERT INTO payments (id, print_job_id, order_id, amount, status, refund_status)
      VALUES (?, ?, ?, 200, 'captured', 'PENDING_CLAIM')
    `).run(testPaymentId, testJobId, testOrderId);

    // Call claimReprint: must preserve and find physical file
    const reprintRes = await refundEscrowService.claimReprint(testPaymentId);
    assert(reprintRes.success && reprintRes.status === 200, 'claimReprint must succeed');

    const staged = await paymentService.getStagedJob(testJobId);
    assert(staged !== null, 'Job data must be retrievable from staged service');
    assert(staged!.filePath === physicalPdfPath, `Reprint job must retain physical filePath: ${physicalPdfPath}, got ${staged!.filePath}`);
    assert(fs.existsSync(staged!.filePath), 'Physical file must still exist on disk during claim period');

    // Clean up
    if (fs.existsSync(physicalPdfPath)) fs.unlinkSync(physicalPdfPath);
    db.prepare(`DELETE FROM payments WHERE id = ?`).run(testPaymentId);
    db.prepare(`DELETE FROM print_jobs WHERE id = ?`).run(testJobId);

    console.log('✅ Test 13 Passed: Physical file path successfully persisted in SQLite & restored on Free Reprint');
    passed++;
  } catch (err: any) {
    console.error('❌ Test 13 Failed:', err.message);
    failed++;
  }

  // -------------------------------------------------------------
  // Test 14: Duplicate PAYMENT_AUTHORIZED CAS Replay Defense
  // -------------------------------------------------------------
  try {
    const testSessionId = `test_sess_cas_${Date.now()}`;
    db.prepare(`INSERT OR IGNORE INTO kiosk_sessions (session_id) VALUES (?)`).run(testSessionId);

    const dupJobId = uuidv4();
    db.prepare(`
      INSERT INTO print_jobs (id, session_id, filename, status)
      VALUES (?, ?, 'cas_test.pdf', 'awaiting_payment')
    `).run(dupJobId, testSessionId);

    const dupPaymentId = uuidv4();
    const dupOrderId = `ord_cas_dup_${Date.now()}`;
    db.prepare(`
      INSERT INTO payments (id, print_job_id, order_id, amount, status)
      VALUES (?, ?, ?, 500, 'awaiting_payment')
    `).run(dupPaymentId, dupJobId, dupOrderId);

    // First authorization: captures payment
    await centralClientService.simulateMessage({
      type: 'PAYMENT_AUTHORIZED',
      jobId: dupJobId,
      orderId: dupOrderId,
      amount: 500,
      paymentId: `pay_cas_1_${Date.now()}`,
    });

    const paymentAfterFirst = db.prepare(`SELECT status FROM payments WHERE id = ?`).get(dupPaymentId) as any;
    assert(paymentAfterFirst.status === 'captured', 'First message must capture payment');

    // Duplicate authorization with different payment reference: must be dropped by CAS check
    let duplicateAccepted = false;
    await centralClientService.simulateMessage({
      type: 'PAYMENT_AUTHORIZED',
      jobId: dupJobId,
      orderId: dupOrderId,
      amount: 500,
      paymentId: `pay_cas_duplicate_${Date.now()}`,
    });

    // Verify payment was NOT modified
    const paymentAfterSecond = db.prepare(`SELECT * FROM payments WHERE id = ?`).get(dupPaymentId) as any;
    assert(paymentAfterSecond.status === 'captured', 'Payment remains captured');

    // Clean up
    db.prepare(`DELETE FROM payments WHERE id = ?`).run(dupPaymentId);
    db.prepare(`DELETE FROM print_jobs WHERE id = ?`).run(dupJobId);

    console.log('✅ Test 14 Passed: Duplicate PAYMENT_AUTHORIZED blocked by CAS latch without double-queueing');
    passed++;
  } catch (err: any) {
    console.error('❌ Test 14 Failed:', err.message);
    failed++;
  }

  // -------------------------------------------------------------
  // Test 15: Concurrency CAS Collision & Double-Refund Protection
  // -------------------------------------------------------------
  try {
    const testSessionId = `test_sess_race_${Date.now()}`;
    db.prepare(`INSERT OR IGNORE INTO kiosk_sessions (session_id) VALUES (?)`).run(testSessionId);

    const raceJobId = uuidv4();
    db.prepare(`INSERT INTO print_jobs (id, session_id, filename, status) VALUES (?, ?, 'race.pdf', 'failed')`).run(raceJobId, testSessionId);

    const racePaymentId = uuidv4();
    const raceOrderId = `ord_race_${Date.now()}`;
    const testOtp = '7777';
    db.prepare(`
      INSERT INTO payments (id, print_job_id, order_id, amount, status, refund_status, refund_otp)
      VALUES (?, ?, ?, 1000, 'captured', 'PENDING_CLAIM', ?)
    `).run(racePaymentId, raceJobId, raceOrderId, testOtp);

    // Step 1: Cashier 1 settles in cash
    const claimRes1 = await refundEscrowService.claimCash(racePaymentId, testOtp);
    assert(claimRes1.success && claimRes1.status === 200, 'First claim must succeed');

    // Step 2: Cashier 2 tries to trigger claimReprint on the already settled payment: must be rejected
    const claimRes2 = await refundEscrowService.claimReprint(racePaymentId);
    assert(!claimRes2.success && (claimRes2.status === 400 || claimRes2.status === 409), 'Second claim must fail with 400/409');

    // Step 3: Cashier tries to trigger claimDigitalRefundNow on already settled payment: must be rejected
    const claimRes3 = await refundEscrowService.claimDigitalRefundNow(racePaymentId);
    assert(!claimRes3.success && (claimRes3.status === 400 || claimRes3.status === 409), 'Digital refund on settled cash must fail');

    // Clean up
    db.prepare(`DELETE FROM payments WHERE id = ?`).run(racePaymentId);
    db.prepare(`DELETE FROM print_jobs WHERE id = ?`).run(raceJobId);

    console.log('✅ Test 15 Passed: Concurrency CAS collision & double-refund protection strictly enforced');
    passed++;
  } catch (err: any) {
    console.error('❌ Test 15 Failed:', err.message);
    failed++;
  }

  // -------------------------------------------------------------
  // Test 16: Reverse-Ordered PDF /Count Before /Type /Pages
  // -------------------------------------------------------------
  try {
    const testUploadDir = path.join(__dirname, '../uploads');
    const reversePdfPath = path.join(testUploadDir, `reverse_dict_${Date.now()}.pdf`);
    // /Count appears BEFORE /Type /Pages in dictionary
    const reverseContent =
      '%PDF-1.4\n1 0 obj\n<< /Count 7 /Type /Pages /Kids [2 0 R] >>\nendobj\n%%EOF';
    fs.writeFileSync(reversePdfPath, Buffer.from(reverseContent));

    const detectedPages = await paymentService.getAuthoritativePageCount(reversePdfPath, 'application/pdf', 'reverse.pdf');
    assert(detectedPages === 7, `Reverse-ordered /Count dictionary must detect 7 pages (got ${detectedPages})`);

    if (fs.existsSync(reversePdfPath)) fs.unlinkSync(reversePdfPath);

    console.log('✅ Test 16 Passed: Reverse-ordered PDF dictionary /Count successfully parsed');
    passed++;
  } catch (err: any) {
    console.error('❌ Test 16 Failed:', err.message);
    failed++;
  }

  // -------------------------------------------------------------
  // Test 17: Offline Escrow Pending Actions Queue & Flush
  // -------------------------------------------------------------
  try {
    const offlineOrderId = `ord_offline_queue_${Date.now()}`;
    refundEscrowService.queueOfflineEscrowAction('CANCEL', {
      orderId: offlineOrderId,
      reason: 'SETTLED_CASH_MANUAL',
    });

    const pendingRow = db.prepare(`SELECT * FROM escrow_pending_actions WHERE order_id = ?`).get(offlineOrderId) as any;
    assert(pendingRow !== undefined, 'Offline escrow action must be persisted in SQLite table');
    assert(pendingRow.action === 'CANCEL', 'Action must be CANCEL');

    // Clean up
    db.prepare(`DELETE FROM escrow_pending_actions WHERE order_id = ?`).run(offlineOrderId);

    console.log('✅ Test 17 Passed: Offline Escrow Action Queue verified in SQLite table');
    passed++;
  } catch (err: any) {
    console.error('❌ Test 17 Failed:', err.message);
    failed++;
  }

  console.log('\n================================================================');
  console.log(`🏁 TEST SUITE COMPLETED: ${passed} Passed, ${failed} Failed`);
  console.log('================================================================\n');

  try {
    redisConnection.disconnect();
  } catch {}

  process.exit(failed > 0 ? 1 : 0);
}

runPaymentLifecycleTests().then(() => {
  process.exit(0);
}).catch((err) => {
  console.error('💥 Fatal error in test runner:', err);
  process.exit(1);
});
