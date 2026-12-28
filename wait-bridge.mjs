#!/usr/bin/env node
// Wait until local Bridge accepts the mailbox login. No secrets are printed.
import { ImapFlow } from "imapflow";
import { getConfig, tlsOptions } from "./src/config.mjs";

const cfg = getConfig();
const deadline = Date.now() + Number(process.env.PROTON_BRIDGE_READY_TIMEOUT_MS || 45000);

async function tryLogin() {
  const client = new ImapFlow({
    host: cfg.imapHost,
    port: cfg.imapPort,
    secure: false,
    tls: tlsOptions(cfg.imapHost),
    auth: { user: cfg.user, pass: cfg.password },
    logger: false,
    disableAutoIdle: true,
  });
  client.on("error", () => {});
  try {
    await client.connect();
    try { await client.logout(); } catch { try { client.close(); } catch {} }
    return true;
  } catch {
    try { client.close(); } catch {}
    return false;
  }
}

while (Date.now() < deadline) {
  if (cfg.user && cfg.password && await tryLogin()) process.exit(0);
  await new Promise((r) => setTimeout(r, 1500));
}
console.error("proton-mail-mcp: Bridge did not accept the mailbox login before timeout.");
process.exit(1);
