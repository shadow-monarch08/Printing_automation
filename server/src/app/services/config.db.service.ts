import db from '../../infrastructure/database';
import { globalSystemConfig, setGlobalSystemConfig, SystemConfigRow } from '../../infrastructure/boot';

export function getSystemConfig() {
  if (!globalSystemConfig) return null;
  return {
    isOnboarded: Boolean(globalSystemConfig.is_onboarded),
    cloudflareUrl: globalSystemConfig.cloudflare_url,
    shopName: globalSystemConfig.shop_name,
    adminPinHash: globalSystemConfig.admin_pin_hash,
    provisioningState: globalSystemConfig.provisioning_state || (globalSystemConfig.is_onboarded ? 'READY' : 'FIRST_BOOT'),
    nmsDeviceId: globalSystemConfig.nms_device_id || null,
    nmsDeviceSecret: globalSystemConfig.nms_device_secret || null,
    localAccessUrl: process.env.LOCAL_ACCESS_URL || globalSystemConfig.local_access_url || 'http://piprint.local:3000/',
    onboardingStage: globalSystemConfig.onboarding_stage || 'IDLE',
    lastErrorCode: globalSystemConfig.last_error_code || null,
    lastErrorMessage: globalSystemConfig.last_error_message || null,
    lastFailedAt: globalSystemConfig.last_failed_at || null,
    failedStepNumber: globalSystemConfig.failed_step_number || null,
    paymentMode: (globalSystemConfig.payment_mode as 'COUNTER_ASSISTED' | 'GATEWAY_AUTONOMOUS') || 'COUNTER_ASSISTED',
    platformCommissionPercent: globalSystemConfig.platform_commission_percent !== undefined ? globalSystemConfig.platform_commission_percent : 2.0,
    platformCommissionMaxCap: globalSystemConfig.platform_commission_max_cap !== undefined ? globalSystemConfig.platform_commission_max_cap : 300,
    shopUpiVpa: globalSystemConfig.shop_upi_vpa || null,
    shopUpiName: globalSystemConfig.shop_upi_name || null,
    updatedAt: globalSystemConfig.updated_at
  };
}

export function updateSystemConfig(data: {
  isOnboarded?: boolean;
  cloudflareUrl?: string | null;
  shopName?: string;
  adminPinHash?: string | null;
  provisioningState?: string;
  nmsDeviceId?: string | null;
  nmsDeviceSecret?: string | null;
  localAccessUrl?: string | null;
  onboardingStage?: string | null;
  lastErrorCode?: string | null;
  lastErrorMessage?: string | null;
  lastFailedAt?: string | null;
  failedStepNumber?: number | null;
  paymentMode?: 'COUNTER_ASSISTED' | 'GATEWAY_AUTONOMOUS';
  platformCommissionPercent?: number;
  platformCommissionMaxCap?: number;
  shopUpiVpa?: string | null;
  shopUpiName?: string | null;
}) {
  const current = getSystemConfig() || {
    isOnboarded: false,
    cloudflareUrl: null,
    shopName: 'Modern Press',
    adminPinHash: null,
    provisioningState: 'FIRST_BOOT',
    nmsDeviceId: null,
    nmsDeviceSecret: null,
    localAccessUrl: 'http://piprint.local:3000/',
    onboardingStage: 'IDLE',
    lastErrorCode: null,
    lastErrorMessage: null,
    lastFailedAt: null,
    failedStepNumber: null,
    paymentMode: 'COUNTER_ASSISTED',
    platformCommissionPercent: 2.0,
    platformCommissionMaxCap: 300,
    shopUpiVpa: null,
    shopUpiName: null
  };

  const isOnboarded = data.isOnboarded !== undefined ? data.isOnboarded : current.isOnboarded;
  const cloudflareUrl = data.cloudflareUrl !== undefined ? data.cloudflareUrl : current.cloudflareUrl;
  const shopName = data.shopName !== undefined ? data.shopName : current.shopName;
  const adminPinHash = data.adminPinHash !== undefined ? data.adminPinHash : current.adminPinHash;
  const provisioningState = data.provisioningState !== undefined ? data.provisioningState : current.provisioningState;
  const nmsDeviceId = data.nmsDeviceId !== undefined ? data.nmsDeviceId : current.nmsDeviceId;
  const nmsDeviceSecret = data.nmsDeviceSecret !== undefined ? data.nmsDeviceSecret : current.nmsDeviceSecret;
  const localAccessUrl = data.localAccessUrl !== undefined ? data.localAccessUrl : current.localAccessUrl;
  const onboardingStage = data.onboardingStage !== undefined ? data.onboardingStage : current.onboardingStage;
  const lastErrorCode = data.lastErrorCode !== undefined ? data.lastErrorCode : current.lastErrorCode;
  const lastErrorMessage = data.lastErrorMessage !== undefined ? data.lastErrorMessage : current.lastErrorMessage;
  const lastFailedAt = data.lastFailedAt !== undefined ? data.lastFailedAt : current.lastFailedAt;
  const failedStepNumber = data.failedStepNumber !== undefined ? data.failedStepNumber : current.failedStepNumber;
  const paymentMode = data.paymentMode !== undefined ? data.paymentMode : current.paymentMode;
  const platformCommissionPercent = data.platformCommissionPercent !== undefined ? data.platformCommissionPercent : current.platformCommissionPercent;
  const platformCommissionMaxCap = data.platformCommissionMaxCap !== undefined ? data.platformCommissionMaxCap : current.platformCommissionMaxCap;
  const shopUpiVpa = data.shopUpiVpa !== undefined ? data.shopUpiVpa : current.shopUpiVpa;
  const shopUpiName = data.shopUpiName !== undefined ? data.shopUpiName : current.shopUpiName;

  const stmt = db.prepare(`
    INSERT INTO system_config (
      id, is_onboarded, cloudflare_url, shop_name, admin_pin_hash,
      provisioning_state, nms_device_id, nms_device_secret, local_access_url,
      onboarding_stage, last_error_code, last_error_message, last_failed_at, failed_step_number,
      payment_mode, platform_commission_percent, platform_commission_max_cap, shop_upi_vpa, shop_upi_name,
      updated_at
    )
    VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(id) DO UPDATE SET
      is_onboarded = excluded.is_onboarded,
      cloudflare_url = excluded.cloudflare_url,
      shop_name = excluded.shop_name,
      admin_pin_hash = excluded.admin_pin_hash,
      provisioning_state = excluded.provisioning_state,
      nms_device_id = excluded.nms_device_id,
      nms_device_secret = excluded.nms_device_secret,
      local_access_url = excluded.local_access_url,
      onboarding_stage = excluded.onboarding_stage,
      last_error_code = excluded.last_error_code,
      last_error_message = excluded.last_error_message,
      last_failed_at = excluded.last_failed_at,
      failed_step_number = excluded.failed_step_number,
      payment_mode = excluded.payment_mode,
      platform_commission_percent = excluded.platform_commission_percent,
      platform_commission_max_cap = excluded.platform_commission_max_cap,
      shop_upi_vpa = excluded.shop_upi_vpa,
      shop_upi_name = excluded.shop_upi_name,
      updated_at = excluded.updated_at
  `);

  stmt.run(
    isOnboarded ? 1 : 0,
    cloudflareUrl,
    shopName,
    adminPinHash,
    provisioningState,
    nmsDeviceId,
    nmsDeviceSecret,
    localAccessUrl,
    onboardingStage,
    lastErrorCode,
    lastErrorMessage,
    lastFailedAt,
    failedStepNumber,
    paymentMode,
    platformCommissionPercent,
    platformCommissionMaxCap,
    shopUpiVpa,
    shopUpiName
  );

  const newRow = db.prepare(`SELECT * FROM system_config WHERE id = 1`).get() as SystemConfigRow | undefined;
  setGlobalSystemConfig(newRow || null);

  return getSystemConfig();
}

