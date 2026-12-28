// Per-request IMAP connections to Proton Mail Bridge, folder resolution, and error mapping.
import net from "node:net";
import { ImapFlow } from "imapflow";
import { getConfig, requireCredentials, tlsOptions } from "./config.mjs";

export class ToolError extends Error {}

function portOpen(host, port, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const done = (ok) => { s.destroy(); resolve(ok); };
    s.setTimeout(timeoutMs, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
}

export function describeError(err, cfg) {
  if (err instanceof ToolError) return err.message;
  const code = err?.code || "";
  const where = `${cfg.imapHost}:${cfg.imapPort}`;
  if (err?.authenticationFailed || /AUTHENTICATIONFAILED|Invalid credentials|LOGIN/i.test(err?.responseText || "")) {
    return "Bridge rejected the IMAP login. Check PROTON_BRIDGE_USER and PROTON_BRIDGE_PASSWORD (use the Bridge-generated mailbox password, not the Proton account password). If Bridge was reinstalled or the password was regenerated, update the password.";
  }
  if (["ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "ETIMEDOUT", "CONNECT_TIMEOUT", "GREETING_TIMEOUT"].includes(code) || err?.code === "NoConnection") {
    return `Cannot reach Proton Mail Bridge IMAP at ${where}. Start it with /workspace/proton-mail-mcp/bridge-ctl.sh start.`;
  }
  if (code === "ECONNRESET" || code === "ClosedAfterConnectTLS" || /socket/i.test(err?.message || "") && /closed/i.test(err?.message || "")) {
    return `The connection to Proton Mail Bridge at ${where} closed unexpectedly. Check that Bridge is running and signed in (bridge-ctl.sh status).`;
  }
  if (/certificate|self.signed|TLS/i.test(err?.message || "")) {
    return `TLS error talking to Bridge at ${where}: ${err.message}`;
  }
  const msg = err?.responseText || err?.message || String(err);
  return `IMAP error: ${msg}`;
}

// Opens a fresh connection, runs fn, and always closes it.
export async function withImap(fn) {
  const cfg = getConfig();
  requireCredentials(cfg);
  if (!(await portOpen(cfg.imapHost, cfg.imapPort))) {
    throw new ToolError(`Proton Mail Bridge is not listening for IMAP at ${cfg.imapHost}:${cfg.imapPort}. Start it with /workspace/proton-mail-mcp/bridge-ctl.sh start.`);
  }
  const client = new ImapFlow({
    host: cfg.imapHost,
    port: cfg.imapPort,
    secure: false, // Bridge uses STARTTLS on 1143
    tls: tlsOptions(cfg.imapHost),
    auth: { user: cfg.user, pass: cfg.password },
    logger: false,
    disableAutoIdle: true,
    clientInfo: { name: "proton-mail-mcp" },
  });
  client.on("error", () => {}); // surfaced through awaited calls
  try {
    await client.connect();
  } catch (err) {
    try { client.close(); } catch {}
    throw new ToolError(describeError(err, cfg));
  }
  try {
    return await fn(client, cfg);
  } catch (err) {
    if (err instanceof ToolError) throw err;
    throw new ToolError(describeError(err, cfg));
  } finally {
    try { await client.logout(); } catch { try { client.close(); } catch {} }
  }
}

export async function listMailboxes(client) {
  return client.list({ statusQuery: { messages: true, unseen: true } });
}

// Resolves user folder names case-insensitively and by special-use (Drafts, Sent, Trash, ...).
export async function resolveFolder(client, name, { boxes } = {}) {
  const wanted = String(name || "INBOX").trim();
  const list = boxes || (await client.list());
  if (wanted.toUpperCase() === "INBOX") return "INBOX";
  const exact = list.find((b) => b.path === wanted);
  if (exact) return exact.path;
  const ci = list.find((b) => b.path.toLowerCase() === wanted.toLowerCase());
  if (ci) return ci.path;
  const special = {
    drafts: "\\Drafts", sent: "\\Sent", trash: "\\Trash", spam: "\\Junk", junk: "\\Junk",
    archive: "\\Archive", "all mail": "\\All", starred: "\\Flagged",
  }[wanted.toLowerCase()];
  if (special) {
    const byUse = list.find((b) => b.specialUse === special);
    if (byUse) return byUse.path;
  }
  throw new ToolError(`Folder "${wanted}" was not found. Use list_folders to see available folders.`);
}

export async function draftsFolder(client) {
  return resolveFolder(client, "Drafts");
}

export async function withMailbox(client, folder, fn, { readOnly = true } = {}) {
  const lock = await client.getMailboxLock(folder, { readOnly });
  try {
    return await fn(client.mailbox);
  } finally {
    lock.release();
  }
}

export function uidRange(uids) {
  const list = [...new Set(uids.map(Number))];
  if (!list.length || list.some((u) => !Number.isInteger(u) || u < 1)) throw new ToolError("uids must be positive integers.");
  return list.join(",");
}
