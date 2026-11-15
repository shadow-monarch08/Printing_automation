import { Router } from 'express';
import * as paymentController from '../controllers/payment.controller';
import { asyncHandler } from '../utils/asyncHandler';

const router = Router();

router.post('/:id/claim-cash', asyncHandler(paymentController.claimCash));
router.post('/:id/claim-reprint', asyncHandler(paymentController.claimReprint));
router.post('/:id/refund-now', asyncHandler(paymentController.refundNow));
router.post('/:id/release', asyncHandler(paymentController.releasePrint));
router.get('/:id', asyncHandler(paymentController.getPaymentStatus));
router.get('/', asyncHandler(paymentController.listPayments));

export default router;
