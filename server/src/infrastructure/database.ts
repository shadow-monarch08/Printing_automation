import Database, { Database as DatabaseType } from 'better-sqlite3';
import fs from 'fs';
import path from 'path';

const dataDir = path.join(__dirname, '../../data');
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

const dbPath = path.join(dataDir, 'print_spooler.db');
const db: DatabaseType = new Database(dbPath);

db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS kiosk_sessions (
  session_id TEXT PRIMARY KEY,
  ip_address TEXT,
  user_agent TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT
);

CREATE TABLE IF NOT EXISTS system_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  is_onboarded BOOLEAN NOT NULL DEFAULT 0,
  cloudflare_url TEXT,
  shop_name TEXT DEFAULT 'Modern Press',
  admin_pin_hash TEXT,
  provisioning_state TEXT NOT NULL DEFAULT 'FIRST_BOOT',
  nms_device_id TEXT,
  nms_device_secret TEXT,
  local_access_url TEXT DEFAULT 'http://piprint.local:3000/',
  onboarding_stage TEXT DEFAULT 'IDLE',
  last_error_code TEXT,
  last_error_message TEXT,
  last_failed_at TEXT,
  failed_step_number INTEGER,
  payment_mode TEXT NOT NULL DEFAULT 'COUNTER_ASSISTED',
  platform_commission_percent REAL DEFAULT 2.0,
  platform_commission_max_cap INTEGER DEFAULT 300,
  shop_upi_vpa TEXT,
  shop_upi_name TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS printers (
  id TEXT PRIMARY KEY,
  alias TEXT,
  capabilities TEXT DEFAULT '[]',
  ipp_uri TEXT,
  type TEXT DEFAULT 'unknown',
  capabilities_source TEXT DEFAULT 'auto',
  added_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS pricing_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  base_price_bw INTEGER NOT NULL DEFAULT 200,    -- Prices in Paise/Cents
  base_price_color INTEGER NOT NULL DEFAULT 1000,
  duplex_discount_percent INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT OR IGNORE INTO system_config (id, is_onboarded, shop_name) VALUES (1, 0, 'Modern Press');
INSERT OR IGNORE INTO pricing_config (id, base_price_bw, base_price_color, duplex_discount_percent) VALUES (1, 200, 1000, 0);
`);

// Safe Idempotent Schema Migrations
try { db.exec("ALTER TABLE system_config ADD COLUMN onboarding_stage TEXT DEFAULT 'IDLE';"); } catch {}
try { db.exec("ALTER TABLE system_config ADD COLUMN last_error_code TEXT;"); } catch {}
try { db.exec("ALTER TABLE system_config ADD COLUMN last_error_message TEXT;"); } catch {}
try { db.exec("ALTER TABLE system_config ADD COLUMN last_failed_at TEXT;"); } catch {}
try { db.exec("ALTER TABLE system_config ADD COLUMN failed_step_number INTEGER;"); } catch {}

db.exec(`
CREATE TABLE IF NOT EXISTS print_jobs (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  filename TEXT NOT NULL,
  file_path TEXT,
  pages INTEGER NOT NULL DEFAULT 1,
  copies INTEGER NOT NULL DEFAULT 1,
  color_mode TEXT NOT NULL DEFAULT 'grayscale',
  duplex TEXT NOT NULL DEFAULT 'single',
  cost INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'queued',
  executed_by_printer TEXT,
  error_message TEXT,
  submitted_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT,
  FOREIGN KEY (session_id) REFERENCES kiosk_sessions(session_id),
  FOREIGN KEY (executed_by_printer) REFERENCES printers(id)
);

CREATE TABLE IF NOT EXISTS payments (
  id TEXT PRIMARY KEY,
  print_job_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  token_number INTEGER,
  amount INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'INR',
  status TEXT NOT NULL DEFAULT 'initiated',
  payment_method TEXT,
  gateway TEXT NOT NULL DEFAULT 'mock',
  gateway_reference_id TEXT,
  platform_commission INTEGER DEFAULT 0,
  refund_otp TEXT,
  refund_status TEXT DEFAULT 'NONE',
  claim_expires_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (print_job_id) REFERENCES print_jobs(id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_print_jobs_status ON print_jobs(status);
CREATE INDEX IF NOT EXISTS idx_print_jobs_submitted_at ON print_jobs(submitted_at);
CREATE INDEX IF NOT EXISTS idx_print_jobs_printer ON print_jobs(executed_by_printer);
CREATE INDEX IF NOT EXISTS idx_print_jobs_color ON print_jobs(color_mode);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON kiosk_sessions(expires_at);
`);

try {
  db.exec(`ALTER TABLE printers ADD COLUMN ipp_uri TEXT`);
} catch (e) {
  // Column already exists
}

try {
  db.exec(`ALTER TABLE printers ADD COLUMN type TEXT DEFAULT 'unknown'`);
} catch (e) {
  // Column already exists
}

try {
  db.exec(`ALTER TABLE printers ADD COLUMN capabilities_source TEXT DEFAULT 'auto'`);
} catch (e) {
  // Column already exists
}

try {
  db.exec(`ALTER TABLE system_config ADD COLUMN provisioning_state TEXT NOT NULL DEFAULT 'FIRST_BOOT'`);
} catch (e) {
  // Column already exists
}

try {
  db.exec(`ALTER TABLE system_config ADD COLUMN nms_device_id TEXT`);
} catch (e) {
  // Column already exists
}

try {
  db.exec(`ALTER TABLE system_config ADD COLUMN nms_device_secret TEXT`);
} catch (e) {
  // Column already exists
}

try {
  db.exec(`ALTER TABLE system_config ADD COLUMN local_access_url TEXT DEFAULT 'http://piprint.local:3000/'`);
} catch (e) {
  // Column already exists
}

// Print Jobs Table Migrations
try { db.exec(`ALTER TABLE print_jobs ADD COLUMN file_path TEXT`); } catch {}

// System Config Payment Columns Migrations
try { db.exec(`ALTER TABLE system_config ADD COLUMN payment_mode TEXT NOT NULL DEFAULT 'COUNTER_ASSISTED'`); } catch {}
try { db.exec(`ALTER TABLE system_config ADD COLUMN platform_commission_percent REAL DEFAULT 2.0`); } catch {}
try { db.exec(`ALTER TABLE system_config ADD COLUMN platform_commission_max_cap INTEGER DEFAULT 300`); } catch {}
try { db.exec(`ALTER TABLE system_config ADD COLUMN shop_upi_vpa TEXT`); } catch {}
try { db.exec(`ALTER TABLE system_config ADD COLUMN shop_upi_name TEXT`); } catch {}

// Payments Table Columns Migrations
try { db.exec(`ALTER TABLE payments ADD COLUMN order_id TEXT`); } catch {}
try { db.exec(`ALTER TABLE payments ADD COLUMN token_number INTEGER`); } catch {}
try { db.exec(`ALTER TABLE payments ADD COLUMN payment_method TEXT`); } catch {}
try { db.exec(`ALTER TABLE payments ADD COLUMN gateway TEXT NOT NULL DEFAULT 'mock'`); } catch {}
try { db.exec(`ALTER TABLE payments ADD COLUMN platform_commission INTEGER DEFAULT 0`); } catch {}
try { db.exec(`ALTER TABLE payments ADD COLUMN refund_otp TEXT`); } catch {}
try { db.exec(`ALTER TABLE payments ADD COLUMN refund_status TEXT DEFAULT 'NONE'`); } catch {}
try { db.exec(`ALTER TABLE payments ADD COLUMN claim_expires_at TEXT`); } catch {}

// Ensure indexes on payments
try { db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_gateway_ref ON payments(gateway_reference_id)`); } catch {}
try { db.exec(`CREATE INDEX IF NOT EXISTS idx_payments_order_id ON payments(order_id)`); } catch {}
try { db.exec(`CREATE INDEX IF NOT EXISTS idx_payments_print_job ON payments(print_job_id)`); } catch {}

// Offline Escrow Pending Actions Table (ensures resilience against Central Server disconnections)
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS escrow_pending_actions (
      id TEXT PRIMARY KEY,
      action TEXT NOT NULL,
      order_id TEXT NOT NULL,
      payment_id TEXT,
      amount_in_paise INTEGER,
      delay_ms INTEGER,
      reason TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_escrow_pending_order ON escrow_pending_actions(order_id);
  `);
} catch {}

// Backfill existing onboarded configurations
try {
  db.exec(`
    UPDATE system_config
    SET provisioning_state = 'READY'
    WHERE is_onboarded = 1 AND provisioning_state = 'FIRST_BOOT'
  `);
} catch (e) {
  // Ignore migration backfill errors if any
}

console.log("🗄️ SQLite Cold Tier initialized (WAL mode)");

export default db;
