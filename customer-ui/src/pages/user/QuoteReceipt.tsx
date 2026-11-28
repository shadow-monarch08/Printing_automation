import { useEffect, useState } from 'react';
import { useUserPrintStore } from '../../stores/useUserPrintStore';
import { Receipt, ArrowLeft, CreditCard, AlertTriangle, Clock } from 'lucide-react';
import { LoadingNet } from '../../components/shared/LoadingNet';
import { Button } from '../../components/shared/Button';
import { soundFx } from '../../utils/sound';
import { openCashfreeModal } from '../../utils/cashfreeCheckout';

export function QuoteReceipt() {
  const {
    quote,
    copies,
    colorMode,
    duplex,
    orientation,
    jobStatus,
    paymentError,
    submitJob,
    pollPaymentStatus,
    setPaymentError,
    goToStep,
  } = useUserPrintStore();
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [awaitingConfirmation, setAwaitingConfirmation] = useState(false);

  // Background confirmation poller once modal completes or while webhook settles
  useEffect(() => {
    if (!awaitingConfirmation && jobStatus !== 'awaiting_payment') return;
    pollPaymentStatus();
    const timer = window.setInterval(() => {
      pollPaymentStatus();
    }, 1500);
    return () => window.clearInterval(timer);
  }, [awaitingConfirmation, jobStatus, pollPaymentStatus]);

  if (!quote) return null;

  const formattedInr = (Number(quote.totalCost || 0) / 100).toFixed(2);

  const handlePayAndPrint = async () => {
    soundFx.playClick();
    setPaymentError(null);
    setAwaitingConfirmation(false);
    setIsSubmitting(true);

    try {
      const order = await submitJob();
      setIsSubmitting(false);

      if (!order) {
        setPaymentError('Unable to create payment order. Please try again.');
        return;
      }

      if (order.gateway === 'cashfree' && order.paymentSessionId) {
        const cfResult = await openCashfreeModal({
          paymentSessionId: order.paymentSessionId,
          mode: order.gatewayEnv,
        });

        if (cfResult.error) {
          setPaymentError(cfResult.error.message || 'Payment cancelled or declined. Tap below to retry.');
          return;
        }

        if (cfResult.paymentDetails) {
          setAwaitingConfirmation(true);
          await pollPaymentStatus();
        }
        return;
      }

      // Fallback for non-Cashfree gateways (opens in same tab, redirects back via return_url)
      if (order.checkoutUrl) {
        window.location.href = order.checkoutUrl;
      }
    } catch (err: any) {
      setIsSubmitting(false);
      setPaymentError(err?.message || 'Unable to launch payment modal. Please retry.');
    }
  };

  if (isSubmitting) {
    return (
      <div className="receipt-container" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '360px' }}>
        <LoadingNet message="Opening Secure Payment Gateway..." />
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '1.5rem', flex: 1, width: '100%' }}>

      {/* Header */}
      <div className="receipt-header" style={{ width: '100%', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px' }}>
        <div>
          <h2 style={{ fontFamily: 'var(--font-mono)', fontSize: '1.15rem', fontWeight: 800, margin: '0 0 4px 0', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
            [JOB_QUOTE_VERIFICATION]
          </h2>
          <p style={{ fontFamily: 'var(--font-body)', color: 'var(--text-secondary)', fontSize: '0.85rem', margin: 0 }}>
            Inspect itemized hardware rates before paying
          </p>
        </div>
        <Button variant="ghost" onClick={() => goToStep(2)} leftIcon={<ArrowLeft size={16} />} style={{ minHeight: '36px' }}>
          Modify Parameters
        </Button>
      </div>

      {/* Tractor-Feed Cardstock Receipt Slip */}
      <div
        className="card paper-sheet receipt-card"
        style={{
          width: '100%',
          maxWidth: '480px',
          backgroundColor: 'var(--bg-paper)',
          border: '1px solid var(--border-default)',
          boxShadow: 'var(--shadow-paper)',
          padding: '24px 20px',
          position: 'relative',
          display: 'flex',
          flexDirection: 'column',
          boxSizing: 'border-box'
        }}
      >
        <div className="tear-line" style={{ marginTop: '0', marginBottom: '16px' }} />

        <div style={{ textAlign: 'center', borderBottom: '1px solid var(--border-default)', paddingBottom: '16px', marginBottom: '20px' }}>
          <Receipt size={36} color="var(--accent-primary)" style={{ margin: '0 auto 8px auto' }} />
          <h3 style={{ margin: 0, fontFamily: 'var(--font-mono)', fontWeight: 800, fontSize: '1.1rem', textTransform: 'uppercase', letterSpacing: '0.08em' }}>
            [OFFICIAL_QUOTE_SLIP]
          </h3>
          <div style={{ fontFamily: 'var(--font-mono)', fontSize: '0.75rem', color: 'var(--text-secondary)', marginTop: '4px' }}>
            ESTIMATED DISPATCH ETA: {quote.eta || 'IMMEDIATE'}
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', width: '100%' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', padding: '8px 0', borderBottom: '1px dashed var(--border-default)', fontFamily: 'var(--font-mono)', fontSize: '0.8rem' }}>
            <span style={{ color: 'var(--text-secondary)' }}>TOTAL PAGES</span>
            <span style={{ fontWeight: 700 }}>{quote.totalPages}</span>
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between', padding: '8px 0', borderBottom: '1px dashed var(--border-default)', fontFamily: 'var(--font-mono)', fontSize: '0.8rem' }}>
            <span style={{ color: 'var(--text-secondary)' }}>COPIES REQUESTED</span>
            <span style={{ fontWeight: 700 }}>{copies}</span>
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between', padding: '8px 0', borderBottom: '1px dashed var(--border-default)', fontFamily: 'var(--font-mono)', fontSize: '0.8rem' }}>
            <span style={{ color: 'var(--text-secondary)' }}>COLOR TIER RATE</span>
            <span style={{ fontWeight: 700, textTransform: 'uppercase' }}>{colorMode}</span>
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between', padding: '8px 0', borderBottom: '1px dashed var(--border-default)', fontFamily: 'var(--font-mono)', fontSize: '0.8rem' }}>
            <span style={{ color: 'var(--text-secondary)' }}>DUPLEX DISCOUNT</span>
            <span style={{ fontWeight: 700, textTransform: 'uppercase' }}>{duplex}</span>
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between', padding: '8px 0', borderBottom: '1px dashed var(--border-default)', fontFamily: 'var(--font-mono)', fontSize: '0.8rem' }}>
            <span style={{ color: 'var(--text-secondary)' }}>ORIENTATION</span>
            <span style={{ fontWeight: 700, textTransform: 'uppercase' }}>{orientation}</span>
          </div>

          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              borderTop: '2px dashed var(--border-default)',
              paddingTop: '16px',
              marginTop: '16px'
            }}
          >
            <span style={{ fontFamily: 'var(--font-mono)', fontWeight: 800, fontSize: '0.95rem', letterSpacing: '0.05em' }}>TOTAL COST</span>
            <span style={{ fontFamily: 'var(--font-mono)', fontWeight: 800, fontSize: '1.5rem', color: 'var(--accent-primary)' }}>
              ₹{formattedInr}
            </span>
          </div>
        </div>

        {paymentError && (
          <div style={{ marginTop: '16px', padding: '10px 12px', borderRadius: '4px', border: '1px solid var(--status-error)', color: 'var(--status-error)', fontFamily: 'var(--font-mono)', fontSize: '0.75rem', display: 'flex', alignItems: 'center', gap: '8px' }}>
            <AlertTriangle size={16} style={{ flexShrink: 0 }} />
            <span>{paymentError}</span>
          </div>
        )}

        {awaitingConfirmation && (
          <div style={{ marginTop: '16px', padding: '10px 12px', borderRadius: '4px', border: '1px solid var(--accent-primary)', color: 'var(--accent-primary)', fontFamily: 'var(--font-mono)', fontSize: '0.75rem', display: 'flex', alignItems: 'center', gap: '8px' }}>
            <Clock size={16} style={{ flexShrink: 0, animation: 'pulseLed 1.5s infinite' }} />
            <span>Payment submitted! Confirming with gateway & dispatching to printer...</span>
          </div>
        )}

        {/* Desktop inline action button */}
        <div className="desktop-action-only" style={{ marginTop: '24px' }}>
          <Button
            variant="mechanical"
            onClick={handlePayAndPrint}
            leftIcon={<CreditCard size={20} />}
            style={{ width: '100%', minHeight: '48px', fontSize: '1rem', fontFamily: 'var(--font-mono)', fontWeight: 800 }}
          >
            [ PAY & PRINT — ₹{formattedInr} ]
          </Button>
        </div>
      </div>

      {/* Mobile Pinned Bottom Sticky Action Bar */}
      <div className="mobile-bottom-bar">
        <Button
          variant="mechanical"
          onClick={handlePayAndPrint}
          leftIcon={<CreditCard size={20} />}
          style={{ width: '100%', minHeight: '48px', fontFamily: 'var(--font-mono)', fontWeight: 800 }}
        >
          [ PAY & PRINT — ₹{formattedInr} ]
        </Button>
      </div>

    </div>
  );
}
