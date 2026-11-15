import db from "./database";
import { startHeartbeatLoop as runHeartbeatSweep } from "../app/services/printer.service";
import { getActiveConnectionProfile } from "../app/utils/network.utils";
import { redisConnection } from "./redis";
import { REDIS_KEYS, REDIS_TTLS, ProvisioningTelemetryPayload } from "./redisKeys";

export interface SystemConfigRow {
  id: number;
  is_onboarded: number;
  cloudflare_url: string | null;
  shop_name: string;
  admin_pin_hash: string | null;
  provisioning_state: string;
  nms_device_id: string | null;
  nms_device_secret: string | null;
  local_access_url: string | null;
  onboarding_stage?: string | null;
  last_error_code?: string | null;
  last_error_message?: string | null;
  last_failed_at?: string | null;
  failed_step_number?: number | null;
  payment_mode?: string;
  platform_commission_percent?: number;
  platform_commission_max_cap?: number;
  shop_upi_vpa?: string | null;
  shop_upi_name?: string | null;
  updated_at: string;
}

export interface PricingConfigRow {
  id: number;
  base_price_bw: number;
  base_price_color: number;
  duplex_discount_percent: number;
  updated_at: string;
}

export let globalPricingConfig: PricingConfigRow | null = null;
export let globalSystemConfig: SystemConfigRow | null = null;

export function setGlobalSystemConfig(config: SystemConfigRow | null) {
  globalSystemConfig = config;
}

export function setGlobalPricingConfig(config: PricingConfigRow | null) {
  globalPricingConfig = config;
}

export async function hydrateSystem() {
  globalSystemConfig = (db.prepare("SELECT * FROM system_config WHERE id = 1").get() as SystemConfigRow | undefined) || null;
  globalPricingConfig = (db.prepare("SELECT * FROM pricing_config WHERE id = 1").get() as PricingConfigRow | undefined) || null;

  // Auto-detect RECOVERY state if un-onboarded in DB but an active Wi-Fi connection profile exists
  if (globalSystemConfig && !globalSystemConfig.is_onboarded && globalSystemConfig.provisioning_state === "FIRST_BOOT") {
    try {
      const activeProfile = await getActiveConnectionProfile();
      if (activeProfile && activeProfile !== "Kiosk-Hotspot") {
        console.log(`[Boot] 🔄 Active connection profile "${activeProfile}" detected. Setting provisioning_state to RECOVERY.`);
        db.prepare("UPDATE system_config SET provisioning_state = 'RECOVERY', updated_at = datetime('now') WHERE id = 1").run();
        globalSystemConfig = (db.prepare("SELECT * FROM system_config WHERE id = 1").get() as SystemConfigRow | undefined) || null;
      }
    } catch (err) {
      console.warn("[Boot] Could not check active connection profile during boot hydration:", err);
    }
  }

  // Ensure clean IDLE provisioning telemetry in Redis if system is not onboarded
  if (globalSystemConfig && !globalSystemConfig.is_onboarded) {
    try {
      const initialPayload: ProvisioningTelemetryPayload = {
        status: "idle",
        phase: "IDLE",
        step: 0,
        totalSteps: 4,
        progressPercent: 0,
        message: "Kiosk terminal online. Awaiting shop identity and Wi-Fi provisioning.",
        timestamp: Date.now(),
      };
      await redisConnection.set(
        REDIS_KEYS.wifiConnectionStatus,
        JSON.stringify(initialPayload),
        "EX",
        REDIS_TTLS.WIFI_STATUS
      );
    } catch (redisErr) {
      console.warn("[Boot] Could not initialize Redis provisioning status:", redisErr);
    }
  }

  await runHeartbeatSweep();
}


