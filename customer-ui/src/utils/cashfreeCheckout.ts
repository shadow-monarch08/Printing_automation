// customer-ui/src/utils/cashfreeCheckout.ts

export interface CashfreeCheckoutResult {
  error?: { message?: string; code?: string };
  redirect?: boolean;
  paymentDetails?: {
    paymentMessage?: string;
    paymentId?: string;
  };
}

declare global {
  interface Window {
    Cashfree?: (options: { mode: 'sandbox' | 'production' }) => {
      checkout: (opts: {
        paymentSessionId: string;
        redirectTarget?: '_modal' | '_self' | '_blank';
      }) => Promise<CashfreeCheckoutResult>;
    };
  }
}

const CASHFREE_SDK_URL = 'https://sdk.cashfree.com/js/v3/cashfree.js';

/**
 * Ensures Cashfree JS SDK v3 is loaded in the browser before launching checkout.
 */
async function ensureCashfreeSdk(timeoutMs = 8000): Promise<NonNullable<Window['Cashfree']>> {
  if (typeof window.Cashfree === 'function') {
    return window.Cashfree;
  }

  return new Promise((resolve, reject) => {
    const start = Date.now();
    const existingScript = document.querySelector(`script[src="${CASHFREE_SDK_URL}"]`);

    if (!existingScript) {
      const script = document.createElement('script');
      script.src = CASHFREE_SDK_URL;
      script.async = true;
      script.onerror = () => reject(new Error('Failed to load Cashfree Checkout SDK'));
      document.head.appendChild(script);
    }

    const poll = window.setInterval(() => {
      if (typeof window.Cashfree === 'function') {
        window.clearInterval(poll);
        resolve(window.Cashfree);
        return;
      }
      if (Date.now() - start >= timeoutMs) {
        window.clearInterval(poll);
        reject(new Error('Cashfree Checkout SDK timed out while loading'));
      }
    }, 50);
  });
}

/**
 * Opens Cashfree Checkout directly inside customer-ui as an inline modal (_modal).
 */
export async function openCashfreeModal(params: {
  paymentSessionId: string;
  mode: 'sandbox' | 'production';
}): Promise<CashfreeCheckoutResult> {
  const CashfreeConstructor = await ensureCashfreeSdk();
  const cashfree = CashfreeConstructor({ mode: params.mode });

  return await cashfree.checkout({
    paymentSessionId: params.paymentSessionId,
    redirectTarget: '_modal',
  });
}
