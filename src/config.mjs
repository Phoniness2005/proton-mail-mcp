// Configuration from environment. Credentials are read at call time, never logged.
import path from "node:path";
import { fileURLToPath } from "node:url";

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

export function isLoopback(host) {
  return LOOPBACK.has(String(host).trim().toLowerCase());
}

function port(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`${name} must be a TCP port number.`);
  return n;
}

export function getConfig() {
  const imapHost = process.env.PROTON_BRIDGE_IMAP_HOST || "127.0.0.1";
  const smtpHost = process.env.PROTON_BRIDGE_SMTP_HOST || "127.0.0.1";
  return {
    user: (process.env.PROTON_BRIDGE_USER || "").trim(),
    password: process.env.PROTON_BRIDGE_PASSWORD || "",
    imapHost,
    imapPort: port("PROTON_BRIDGE_IMAP_PORT", 1143),
    smtpHost,
    smtpPort: port("PROTON_BRIDGE_SMTP_PORT", 1025),
    downloadDir: path.resolve(
      process.env.PROTON_BRIDGE_DOWNLOAD_DIR || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "downloads"),
    ),
  };
}

export function requireCredentials(cfg) {
  const missing = [];
  if (!cfg.user) missing.push("PROTON_BRIDGE_USER");
  if (!cfg.password) missing.push("PROTON_BRIDGE_PASSWORD");
  if (missing.length) {
    throw new Error(
      `Missing ${missing.join(" and ")}. Set the Bridge login (usually the Proton address) and the Bridge-generated mailbox password ` +
        `(shown in Proton Mail Bridge under Mailbox configuration), not the Proton account password.`,
    );
  }
}

// Bridge presents a local self-signed STARTTLS certificate. Only tolerate it on loopback.
export function tlsOptions(host) {
  return isLoopback(host) ? { rejectUnauthorized: false } : { rejectUnauthorized: true };
}
