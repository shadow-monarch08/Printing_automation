export type PaymentStatus = 'initiated' | 'awaiting_payment' | 'captured' | 'failed';

export type PaymentMethod = 'UPI_INTENT' | 'UPI_QR' | 'CARD' | 'COUNTER_CASH';

export type RefundStatus =
  | 'NONE'
  | 'PENDING_CLAIM'
  | 'SETTLED_CASH'
  | 'REPRINT_RESOLVED'
  | 'GATEWAY_REFUNDED';

export type PaymentMode = 'COUNTER_ASSISTED' | 'GATEWAY_AUTONOMOUS';

export interface PaymentRow {
  id: string;
  print_job_id: string;
  order_id: string;
  token_number: number | null;
  amount: number;
  currency: string;
  status: PaymentStatus;
  payment_method: PaymentMethod | null;
  gateway: string;
  gateway_reference_id: string | null;
  platform_commission: number;
  refund_otp: string | null;
  refund_status: RefundStatus;
  claim_expires_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface PaymentConfiguration {
  mode: PaymentMode;
  platformCommissionPercent: number;
  platformCommissionMaxCapPaise: number;
  shopUpiVpa?: string | null;
  shopUpiName?: string | null;
}

export interface OrderCreatePayload {
  jobId: string;
  paymentId?: string;
  orderId: string;
  checkoutUrl: string;
  paymentSessionId?: string | null;
  gateway?: string;
  gatewayEnv?: 'sandbox' | 'production';
  amount: number;
  currency: string;
  tokenNumber?: number | null;
  upiUri?: string | null;
  mode: PaymentMode;
  status: PaymentStatus;
}
