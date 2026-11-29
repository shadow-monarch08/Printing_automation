import { Request, Response } from 'express';
import { refundEscrowService } from '../services/refundEscrow.service';
import * as paymentService from '../services/payment.service';
import { ValidationError } from '../utils/errors';

export async function claimCash(req: Request, res: Response) {
  const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const { otp } = req.body || {};

  if (!otp || typeof otp !== 'string' || otp.trim() === '') {
    throw new ValidationError('VALIDATION_OTP_REQUIRED', '4-digit OTP is required for counter cash claim.');
  }

  const result = await refundEscrowService.claimCash(id, otp.trim());
  return res.status(result.status).json(result);
}

export async function claimReprint(req: Request, res: Response) {
  const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const { targetPrinter, otp } = req.body || {};

  const result = await refundEscrowService.claimReprint(id, { targetPrinter, otp });
  return res.status(result.status).json(result);
}

export async function refundNow(req: Request, res: Response) {
  const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const result = await refundEscrowService.claimDigitalRefundNow(id);
  return res.status(result.status).json(result);
}

export async function releasePrint(req: Request, res: Response) {
  const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const result = await refundEscrowService.releasePrintByCashier(id);
  return res.status(result.status).json(result);
}

export async function getPaymentStatus(req: Request, res: Response) {
  const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const result = await paymentService.reconcilePaymentStatus(id);

  if (!result) {
    return res.status(404).json({ success: false, error: 'Payment not found' });
  }

  return res.json({ success: true, payment: result.payment, job: result.job });
}

export async function listPayments(req: Request, res: Response) {
  const limit = parseInt((req.query.limit as string) || '50', 10);
  const offset = parseInt((req.query.offset as string) || '0', 10);

  const payments = paymentService.listPayments(limit, offset);
  return res.json({ success: true, payments, limit, offset });
}
