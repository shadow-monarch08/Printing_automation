import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import { api } from '../services/api';
import { customerEventBus } from '../services/realtime/eventEmitter';
import { realtimeClient } from '../services/realtime/realtimeClient';
import { toast } from '../context/ToastContext';
import { soundFx } from '../utils/sound';
import type { BackendJob } from '../types';

interface FilePreview {
  name: string;
  size: number;
  type: string;
  pages: number;
}

interface Quote {
  totalPages: number;
  costPerPage: number;
  totalCost: number;
  eta: string;
}

interface UserPrintState {
  sessionId: string;
  currentStep: 1 | 2 | 3 | 4;

  file: File | null;
  filePreview: FilePreview | null;

  copies: number;
  colorMode: 'color' | 'grayscale';
  duplex: 'single' | 'double';
  orientation: 'portrait' | 'landscape';

  quote: Quote | null;

  jobId: string | null;
  jobStatus: 'awaiting_payment' | 'queued' | 'spooling' | 'printing' | 'done' | 'failed' | null;
  orderId: string | null;
  paymentId: string | null;
  checkoutUrl: string | null;
  tokenNumber: number | null;
  upiUri: string | null;
  paymentMode: 'COUNTER_ASSISTED' | 'GATEWAY_AUTONOMOUS' | null;
  paymentError: string | null;
  isReconcilingReturn: boolean;
  jobsAhead: number;
  jobs: BackendJob[];

  isAcceptingJobs: boolean | null;
  fleetCapabilities: { color: boolean; duplex: boolean } | null;
  shopName: string;

  initSession: () => Promise<string>;
  setFile: (file: File) => Promise<void>;
  updateConfig: (partial: Partial<Pick<UserPrintState, 'copies' | 'colorMode' | 'duplex' | 'orientation'>>) => void;
  generateQuote: () => Promise<void>;
  submitJob: () => Promise<{
    jobId: string;
    orderId: string;
    paymentSessionId: string | null;
    checkoutUrl: string;
    gateway: string;
    gatewayEnv: 'sandbox' | 'production';
  } | null>;
  pollPaymentStatus: () => Promise<'awaiting_payment' | 'captured' | 'failed' | null>;
  handleGatewayReturn: (returnedOrderId: string, cfStatusHint?: string | null) => Promise<void>;
  setPaymentError: (error: string | null) => void;
  cancelPendingPayment: () => void;
  goToStep: (step: 1 | 2 | 3 | 4) => void;
  reset: () => void;
  fetchKioskStatus: () => Promise<void>;
  fetchJobs: () => Promise<void>;
}

let inactivityTimer: number | null = null;

export const useUserPrintStore = create<UserPrintState>()(
  persist(
    (set, get) => ({
      sessionId: '',
      currentStep: 1,
      shopName: 'Modern Press',

      file: null,
      filePreview: null,

      copies: 1,
      colorMode: 'grayscale',
      duplex: 'single',
      orientation: 'portrait',

      quote: null,

      jobId: null,
      jobStatus: null,
      orderId: null,
      paymentId: null,
      checkoutUrl: null,
      tokenNumber: null,
      upiUri: null,
      paymentMode: null,
      paymentError: null,
      isReconcilingReturn: false,
      jobsAhead: 0,
      jobs: [],

      isAcceptingJobs: null,
      fleetCapabilities: null,

      initSession: async () => {
        try {
          const res = await api.initSession();
          if (res?.sessionId) {
            set({
              sessionId: res.sessionId,
              ...(res.shop?.name ? { shopName: res.shop.name } : {}),
              ...(res.shop?.isAcceptingJobs !== undefined ? { isAcceptingJobs: res.shop.isAcceptingJobs } : {}),
              ...(res.shop?.fleetCapabilities ? { fleetCapabilities: res.shop.fleetCapabilities } : {}),
            });
            // Dynamic subscription to ensure socket is bound to this session
            realtimeClient.subscribeSession(res.sessionId);
            return res.sessionId;
          }
        } catch (e) {
          console.error('[Session] Failed to initialize server session:', e);
          set({ isAcceptingJobs: false });
        }
        return get().sessionId;
      },

      fetchKioskStatus: async () => {
        try {
          const status = await api.fetchKioskStatus();
          set({
            isAcceptingJobs: status.isAcceptingJobs,
            fleetCapabilities: status.fleetCapabilities,
            ...(status.shopName ? { shopName: status.shopName } : {}),
          });
        } catch (e) {
          console.error('Failed to fetch kiosk status', e);
          set({ isAcceptingJobs: false, fleetCapabilities: null });
        }
      },

      fetchJobs: async () => {
        const state = get();
        try {
          const fetchedJobs = await api.fetchPrintQueue(state.sessionId);
          set({ jobs: fetchedJobs });
        } catch (e) {
          console.error('[Jobs] Failed to fetch print queue:', e);
        }
      },

      setFile: async (file) => {
        try {
          const pages = await api.getPageCount(file);
          set({
            file,
            filePreview: {
              name: file.name,
              size: file.size,
              type: file.type || 'unknown',
              pages: pages,
            },
            currentStep: 2,
          });
        } catch (e) {
          console.error('Failed to get page count, fallback to 1:', e);
          set({
            file,
            filePreview: {
              name: file.name,
              size: file.size,
              type: file.type || 'unknown',
              pages: 1,
            },
            currentStep: 2,
          });
        }
      },

      updateConfig: (partial) => {
        set((state) => ({ ...state, ...partial, quote: null }));
      },

      generateQuote: async () => {
        const state = get();
        if (!state.filePreview) return;

        try {
          const quoteDetails = await api.calculateQuote({
            pages: state.filePreview.pages,
            copies: state.copies,
            colorMode: state.colorMode,
            duplex: state.duplex,
          });
          set({ quote: quoteDetails, currentStep: 3 });
        } catch (e) {
          console.error('Failed to calculate quote:', e);
        }
      },

      submitJob: async () => {
        let state = get();
        if (!state.sessionId) {
          await get().initSession();
          state = get();
        }
        try {
          // If returning from checkout (state.file cleared by full-page redirect), retry staged job on Pi disk
          const result =
            !state.file && state.jobId
              ? await api.retryStagedOrder({
                  jobId: state.jobId,
                  sessionId: state.sessionId,
                })
              : await api.submitPrintJob({
                  file: state.file,
                  quote: state.quote,
                  sessionId: state.sessionId,
                  pages: state.filePreview?.pages || state.quote?.totalPages || 1,
                  copies: state.copies,
                  colorMode: state.colorMode,
                  duplex: state.duplex,
                  orientation: state.orientation,
                });

          const jobId = result.jobId || `JOB_${Date.now()}`;
          const newJobPayload = {
            id: jobId,
            filename: state.filePreview?.name || 'Document.pdf',
            owner: 'Guest User',
            targetPrinter: 'Assigned Printer',
            printer: 'Assigned Printer',
            pages: state.filePreview?.pages || 1,
            copies: state.copies,
            colorMode: state.colorMode,
            duplex: state.duplex,
            status: 'awaiting_payment',
            cost: result.amount ?? state.quote?.totalCost ?? 0,
            createdAt: new Date().toISOString(),
            progress: 0,
            sessionId: state.sessionId || undefined,
          };

          set((s) => ({
            jobId,
            jobStatus: 'awaiting_payment',
            orderId: result.orderId,
            paymentId: result.paymentId,
            checkoutUrl: result.checkoutUrl,
            tokenNumber: result.tokenNumber,
            upiUri: result.upiUri,
            paymentMode: result.mode,
            paymentError: null,
            jobsAhead: 0,
            currentStep: 3,
            jobs: [newJobPayload as any, ...s.jobs.filter((j) => j.id !== jobId)],
          }));

          return {
            jobId,
            orderId: result.orderId,
            paymentSessionId: result.paymentSessionId ?? null,
            checkoutUrl: result.checkoutUrl,
            gateway: result.gateway || 'mock',
            gatewayEnv: result.gatewayEnv || 'sandbox',
          };
        } catch (e: any) {
          console.error('Failed to stage payment order:', e);
          const msg = e?.message || 'Unable to create payment order. Please try again.';
          set({ paymentError: msg });
          return null;
        }
      },

      pollPaymentStatus: async () => {
        const state = get();
        const lookupId = state.orderId || state.paymentId;
        if (!lookupId) return null;

        try {
          const res = await api.fetchPaymentStatus(lookupId);
          const status = res?.payment?.status;
          const jobMeta = res?.job;

          if (jobMeta?.session_id && jobMeta.session_id !== state.sessionId) {
            realtimeClient.subscribeSession(jobMeta.session_id);
          }

          if (jobMeta) {
            const hydratedJob: BackendJob = {
              id: jobMeta.id,
              cupsJobId: null,
              filename: jobMeta.filename,
              owner: 'Guest User',
              targetPrinter: 'Assigned Printer',
              pages: jobMeta.pages,
              copies: jobMeta.copies,
              colorMode: jobMeta.color_mode,
              duplex: jobMeta.duplex,
              orientation: 'portrait',
              status: (jobMeta.status as any) || (status === 'captured' ? 'queued' : 'awaiting_payment'),
              cost: jobMeta.cost,
              submittedAt: jobMeta.submitted_at,
              completedAt: null,
              error: null,
            };

            set((s) => ({
              sessionId: jobMeta.session_id || s.sessionId,
              jobId: jobMeta.id,
              filePreview: s.filePreview || {
                name: jobMeta.filename,
                size: 0,
                type: 'application/pdf',
                pages: jobMeta.pages,
              },
              quote: s.quote || {
                totalPages: jobMeta.pages * jobMeta.copies,
                costPerPage: 0,
                totalCost: jobMeta.cost,
                eta: '~2 minutes',
              },
              copies: jobMeta.copies || s.copies,
              colorMode: jobMeta.color_mode || s.colorMode,
              duplex: jobMeta.duplex || s.duplex,
              jobs: [hydratedJob, ...s.jobs.filter((j) => j.id !== hydratedJob.id)],
            }));
          }

          if (status === 'captured') {
            set((s) => ({
              jobId: res.payment.print_job_id || s.jobId,
              jobStatus: 'queued',
              paymentError: null,
              isReconcilingReturn: false,
              currentStep: 4,
              jobs: s.jobs.map((j) =>
                j.id === (res.payment.print_job_id || s.jobId) ? { ...j, status: 'queued' } : j
              ),
            }));
            toast.success('Payment Authorized', 'Your payment is confirmed and your document is queued to print.', {
              id: `pay_ok_${lookupId}`,
            });
            soundFx.playSuccess();
            get().fetchJobs();
            return 'captured';
          }

          if (status === 'failed') {
            set({
              jobStatus: 'failed',
              isReconcilingReturn: false,
              paymentError: 'Payment was declined or failed. Tap PAY & PRINT to retry.',
            });
            toast.error('Payment Failed', 'Transaction was not completed. You can retry checkout.', {
              id: `pay_fail_${lookupId}`,
            });
            soundFx.playError();
            return 'failed';
          }

          return status || 'awaiting_payment';
        } catch {
          return null;
        }
      },

      handleGatewayReturn: async (returnedOrderId: string, cfStatusHint?: string | null) => {
        if (!returnedOrderId) return;

        // Clean redirect query parameters from browser address bar
        if (typeof window !== 'undefined' && window.history?.replaceState) {
          window.history.replaceState({}, document.title, window.location.pathname);
        }

        set({
          orderId: returnedOrderId,
          jobStatus: 'awaiting_payment',
          isReconcilingReturn: true,
          paymentError: null,
        });

        const firstCheck = await get().pollPaymentStatus();
        if (firstCheck === 'captured' || firstCheck === 'failed') {
          set({ isReconcilingReturn: false });
          return;
        }

        if (cfStatusHint === 'cancelled') {
          set({
            isReconcilingReturn: false,
            currentStep: 3,
            paymentError: 'Payment was cancelled. Tap PAY & PRINT to try again.',
          });
          return;
        }

        const maxExtraAttempts = cfStatusHint === 'incomplete' ? 2 : 7;
        for (let attempt = 0; attempt < maxExtraAttempts; attempt++) {
          await new Promise((r) => setTimeout(r, 1000));
          const status = await get().pollPaymentStatus();
          if (status === 'captured' || status === 'failed') {
            set({ isReconcilingReturn: false });
            return;
          }
        }

        set({
          isReconcilingReturn: false,
          currentStep: 3,
          paymentError: 'Payment confirmation was not received yet. Tap PAY & PRINT to retry checkout.',
        });
      },

      setPaymentError: (error) => set({ paymentError: error }),

      cancelPendingPayment: () => {
        set({
          jobId: null,
          jobStatus: null,
          orderId: null,
          paymentId: null,
          checkoutUrl: null,
          tokenNumber: null,
          upiUri: null,
          paymentMode: null,
          paymentError: null,
          currentStep: 3,
        });
      },

      goToStep: (step) => set({ currentStep: step }),

      reset: () => {
        if (inactivityTimer) window.clearTimeout(inactivityTimer);
        inactivityTimer = null;
        set({
          currentStep: 1,
          file: null,
          filePreview: null,
          copies: 1,
          colorMode: 'grayscale',
          duplex: 'single',
          orientation: 'portrait',
          quote: null,
          jobId: null,
          jobStatus: null,
          orderId: null,
          paymentId: null,
          checkoutUrl: null,
          tokenNumber: null,
          upiUri: null,
          paymentMode: null,
          paymentError: null,
          jobs: [],
        });
        // Mint a pristine server session for the next customer cycle
        get().initSession();
      },
    }),
    {
      name: 'user-print-session',
      storage: createJSONStorage(() => sessionStorage),
      partialize: (state) => ({
        sessionId: state.sessionId,
        jobId: state.jobId,
        jobStatus: state.jobStatus,
        orderId: state.orderId,
        paymentId: state.paymentId,
        checkoutUrl: state.checkoutUrl,
        tokenNumber: state.tokenNumber,
        upiUri: state.upiUri,
        paymentMode: state.paymentMode,
        currentStep: state.currentStep,
        filePreview: state.filePreview,
        quote: state.quote,
        copies: state.copies,
        colorMode: state.colorMode,
        duplex: state.duplex,
        orientation: state.orientation,
      }),
    }
  )
);

/**
 * -------------------------------------------------------------
 * Centralized Realtime Event Bus Subscriptions
 * Decoupled from transport; enforces Layer 2 shallow guards
 * and Layer 3 keyed toast deduplication.
 * -------------------------------------------------------------
 */

// 1. Connection / Reconnection: Reconcile state with SQLite
customerEventBus.on('connected', () => {
  const store = useUserPrintStore.getState();
  store.fetchJobs();
  store.fetchKioskStatus();
  if (store.sessionId) {
    realtimeClient.subscribeSession(store.sessionId);
  }
});

// 2. Job Queued: Silent delta insertion
customerEventBus.on('customer:job:queued', (payload) => {
  const formattedJob: BackendJob = {
    id: payload.id,
    cupsJobId: null,
    filename: payload.filename,
    owner: 'Customer',
    pages: payload.pageCount || 1,
    copies: payload.copies || 1,
    colorMode: payload.colorMode === 'color' ? 'color' : 'grayscale',
    duplex: payload.duplex ? 'double' : 'single',
    orientation: 'portrait',
    targetPrinter: 'Thermal POS Printer',
    status: 'queued',
    cost: payload.cost || 0,
    submittedAt: payload.createdAt || new Date().toISOString(),
    completedAt: null,
    error: null,
  };

  useUserPrintStore.setState((state) => {
    const exists = state.jobs.some((j) => j.id === formattedJob.id);
    const isCurrentJob = state.jobId === payload.id;
    const shouldAdvance = isCurrentJob && state.currentStep === 3;
    if (shouldAdvance) {
      toast.success('Payment Authorized', 'Your payment is confirmed and your document is queued to print.', {
        id: `pay_ok_${state.orderId || payload.id}`,
      });
      soundFx.playSuccess();
    }
    return {
      jobs: exists
        ? state.jobs.map((j) => (j.id === formattedJob.id ? { ...j, ...formattedJob } : j))
        : [formattedJob, ...state.jobs],
      jobStatus: isCurrentJob ? 'queued' : state.jobStatus,
      paymentError: isCurrentJob ? null : state.paymentError,
      currentStep: shouldAdvance ? 4 : state.currentStep,
    };
  });
});

// 3. Job Active: Silent progress update (No toast spam)
customerEventBus.on('customer:job:active', (payload) => {
  const activeStatus = payload.data?.status === 'printing' ? 'printing' : 'spooling';

  useUserPrintStore.setState((state) => {
    // Layer 2 Shallow Guard: only update if state or details actually changed
    const currentJob = state.jobs.find((j) => j.id === payload.id);
    const isCurrentJob = state.jobId === payload.id;
    const shouldAdvance = isCurrentJob && state.currentStep === 3;
    if (!shouldAdvance && currentJob && currentJob.status === activeStatus && state.jobStatus === activeStatus) {
      return state; // No-op
    }

    return {
      jobs: state.jobs.map((job) =>
        job.id === payload.id
          ? {
              ...job,
              status: activeStatus,
              targetPrinter: payload.data?.executedByPrinter || job.targetPrinter,
            }
          : job
      ),
      jobStatus: isCurrentJob ? 'printing' : state.jobStatus,
      paymentError: isCurrentJob ? null : state.paymentError,
      currentStep: shouldAdvance ? 4 : state.currentStep,
    };
  });
});

// 4. Job Completed: Loud projection (Toast + Audio Chime + Reset Timer)
customerEventBus.on('customer:job:completed', (payload) => {
  const store = useUserPrintStore.getState();
  const filename = payload.data?.filename || 'Document';
  const printer = payload.data?.executedByPrinter || 'Printer Tray';

  useUserPrintStore.setState((state) => ({
    jobs: state.jobs.map((job) =>
      job.id === payload.id
        ? {
            ...job,
            status: 'done',
            completedAt: payload.data?.completedAt || new Date().toISOString(),
          }
        : job
    ),
    jobStatus: state.jobId === payload.id ? 'done' : state.jobStatus,
  }));

  if (store.jobId === payload.id) {
    if (inactivityTimer) window.clearTimeout(inactivityTimer);
    inactivityTimer = window.setTimeout(store.reset, 60000);

    // Layer 3 Keyed Toast Deduplication & Sound
    toast.success('Print Job Completed', `Your document "${filename}" has finished printing. Please collect it from ${printer}.`, {
      id: `job_done_${payload.id}`,
    });
    soundFx.playSuccess();
  }
});

// 5. Job Failed: Loud projection (Toast + Error Tone + Reset Timer)
customerEventBus.on('customer:job:failed', (payload) => {
  const store = useUserPrintStore.getState();
  const reason = payload.reason || 'Document could not be printed.';

  useUserPrintStore.setState((state) => ({
    jobs: state.jobs.map((job) =>
      job.id === payload.id
        ? {
            ...job,
            status: 'failed',
            error: reason,
          }
        : job
    ),
    jobStatus: state.jobId === payload.id ? 'failed' : state.jobStatus,
  }));

  if (store.jobId === payload.id) {
    if (inactivityTimer) window.clearTimeout(inactivityTimer);
    inactivityTimer = window.setTimeout(store.reset, 60000);

    // Layer 3 Keyed Toast Deduplication & Error Sound
    toast.error('Print Job Failed', reason, {
      id: `job_failed_${payload.id}`,
    });
    soundFx.playError();
  }
});

// 6. Quote Override: Loud discount toast
customerEventBus.on('customer:quote:override', (payload) => {
  useUserPrintStore.setState((state) => {
    if (state.quote) {
      return {
        quote: {
          ...state.quote,
          totalCost: payload.adjustedCost,
        },
      };
    }
    return state;
  });

  toast.info('Price Adjusted', `Special price applied: ₹${payload.adjustedCost}${payload.reason ? ` (${payload.reason})` : ''}`, {
    id: `quote_override_${payload.quoteId}`,
  });
});

// 7. System Queue Paused: Loud warning toast + Overlay lock
customerEventBus.on('system:queue:paused', (payload) => {
  // Layer 2 Shallow Guard
  if (useUserPrintStore.getState().isAcceptingJobs === false) return;

  useUserPrintStore.setState({ isAcceptingJobs: false });
  toast.warning('Queue Suspended', payload.message || 'Kiosk operations temporarily suspended by operator.', {
    id: 'sys_queue_paused',
  });
});

// 8. System Queue Resumed: Loud info toast + Status refresh
customerEventBus.on('system:queue:resumed', (payload) => {
  useUserPrintStore.setState({ isAcceptingJobs: true });
  useUserPrintStore.getState().fetchKioskStatus();
  toast.info('Queue Ready', payload?.message || 'Kiosk is ready to accept print jobs.', {
    id: 'sys_queue_resumed',
  });
});


// 9. System Broadcast Alert: Shop announcement toast
customerEventBus.on('system:broadcast:alert', (payload) => {
  if (payload.level === 'CRITICAL') {
    toast.error(payload.title || 'System Alert', payload.message);
  } else if (payload.level === 'WARN') {
    toast.warning(payload.title || 'Notice', payload.message);
  } else {
    toast.info(payload.title || 'Notice', payload.message);
  }
});
