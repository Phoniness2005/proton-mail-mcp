// Tool implementations. Each returns a plain JSON-serializable object.
import fs from "node:fs/promises";
import path from "node:path";
import nodemailer from "nodemailer";
import { getConfig, requireCredentials, tlsOptions } from "./config.mjs";
import {
  ToolError, withImap, listMailboxes, resolveFolder, draftsFolder, withMailbox, uidRange,
} from "./imap.mjs";
import {
  addrList, formatAddrs, bodyText, snippetOf, parseSource, attachmentMeta, normalizeMessageId,
  splitReferences, normalizeSubject, replySubject, forwardSubject, safeFilename, uniquePath,
  loadAttachments, composeRaw,
} from "./mime.mjs";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function checkDate(v, name) {
  if (v === undefined) return undefined;
  if (!DATE_RE.test(v) || Number.isNaN(Date.parse(v + "T00:00:00Z"))) throw new ToolError(`${name} must be YYYY-MM-DD.`);
  return v;
}

function flagsOf(msg) {
  return msg.flags ? [...msg.flags] : [];
}

function envelopeSummary(msg, folder) {
  const e = msg.envelope || {};
  return {
    uid: msg.uid,
    folder,
    messageId: e.messageId || null,
    subject: e.subject || "",
    from: formatAddrs(e.from),
    to: formatAddrs(e.to),
    date: e.date ? new Date(e.date).toISOString() : (msg.internalDate ? new Date(msg.internalDate).toISOString() : null),
    flags: flagsOf(msg),
  };
}

async function snippetFor(msg) {
  if (!msg.source) return "";
  try {
    const parsed = await parseSource(msg.source);
    return snippetOf(bodyText(parsed));
  } catch {
    return "";
  }
}

// Fetch full source of one UID inside an already-open mailbox.
async function fetchOne(client, uid) {
  const msg = await client.fetchOne(String(uid), { uid: true, flags: true, source: true, envelope: true, internalDate: true }, { uid: true });
  if (!msg || !msg.source) throw new ToolError(`No message with UID ${uid} in this folder.`);
  return msg;
}

async function readParsed(client, uid, folder) {
  const msg = await fetchOne(client, uid);
  const parsed = await parseSource(msg.source);
  return { msg, parsed, folder };
}

function fullView(msg, parsed, folder) {
  return {
    uid: msg.uid,
    folder,
    flags: flagsOf(msg),
    headers: {
      from: formatAddrs(parsed.from),
      to: formatAddrs(parsed.to),
      cc: formatAddrs(parsed.cc),
      bcc: formatAddrs(parsed.bcc),
      replyTo: formatAddrs(parsed.replyTo),
      date: parsed.date ? parsed.date.toISOString() : null,
      subject: parsed.subject || "",
      messageId: parsed.messageId || null,
      inReplyTo: parsed.inReplyTo || null,
      references: splitReferences(parsed.references),
    },
    body: bodyText(parsed),
    attachments: attachmentMeta(parsed),
  };
}

async function summariesForUids(client, uids, folder, { snippets = true } = {}) {
  if (!uids.length) return [];
  const out = [];
  const query = { uid: true, flags: true, envelope: true, internalDate: true, ...(snippets ? { source: { maxLength: 65536 } } : {}) };
  for await (const msg of client.fetch(uidRange(uids), query, { uid: true })) {
    out.push({ ...envelopeSummary(msg, folder), ...(snippets ? { snippet: await snippetFor(msg) } : {}) });
  }
  return out;
}

// ---------- Read tools ----------

export async function getAccountInfo() {
  return withImap(async (client, cfg) => {
    const boxes = await listMailboxes(client);
    const inbox = boxes.find((b) => b.path.toUpperCase() === "INBOX");
    return {
      user: cfg.user,
      imap: { host: cfg.imapHost, port: cfg.imapPort },
      smtp: { host: cfg.smtpHost, port: cfg.smtpPort },
      folderCount: boxes.length,
      inbox: { total: inbox?.status?.messages ?? null, unseen: inbox?.status?.unseen ?? null },
    };
  });
}

export async function listFolders() {
  return withImap(async (client) => {
    const boxes = await listMailboxes(client);
    const folders = boxes.map((b) => ({
      path: b.path,
      specialUse: b.specialUse || null,
      selectable: !(b.flags && b.flags.has("\\Noselect")),
      total: b.status?.messages ?? null,
      unread: b.status?.unseen ?? null,
    }));
    return {
      folders,
      labels: folders.filter((f) => f.path.startsWith("Labels/")).map((f) => f.path),
      userFolders: folders.filter((f) => f.path.startsWith("Folders/")).map((f) => f.path),
    };
  });
}

export async function searchEmails(args) {
  const limit = Math.min(Math.max(Number(args.limit ?? 20), 1), 50);
  const since = checkDate(args.since, "since");
  const before = checkDate(args.before, "before");
  return withImap(async (client) => {
    const boxes = await client.list();
    const folder = await resolveFolder(client, args.folder || "INBOX", { boxes });
    return withMailbox(client, folder, async () => {
      const q = {};
      if (args.from) q.from = args.from;
      if (args.to) q.to = args.to;
      if (args.subject) q.subject = args.subject;
      if (args.text) q.text = args.text;
      if (args.unreadOnly) q.seen = false;
      if (args.flaggedOnly) q.flagged = true;
      if (since) q.since = since;
      if (before) q.before = before;
      if (!Object.keys(q).length) q.all = true;
      const uids = (await client.search(q, { uid: true })) || [];
      // Bridge does not always assign higher UIDs to newer mail, so rank by date.
      const dated = await summariesForUids(client, uids, folder, { snippets: false });
      dated.sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")) || (b.uid - a.uid));
      const newest = dated.slice(0, limit).map((m) => m.uid);
      const results = await summariesForUids(client, newest, folder);
      const order = new Map(newest.map((uid, i) => [uid, i]));
      results.sort((a, b) => (order.get(a.uid) ?? 0) - (order.get(b.uid) ?? 0));
      return { folder, matched: uids.length, returned: results.length, results };
    });
  });
}

export async function readEmail({ uid, folder }) {
  return withImap(async (client) => {
    const f = await resolveFolder(client, folder || "INBOX");
    return withMailbox(client, f, async () => {
      const { msg, parsed } = await readParsed(client, uid, f);
      return fullView(msg, parsed, f);
    });
  });
}

export async function readEmails({ uids, folder }) {
  if (!uids?.length) throw new ToolError("uids must contain at least one UID.");
  if (uids.length > 20) throw new ToolError("read_emails accepts at most 20 UIDs.");
  return withImap(async (client) => {
    const f = await resolveFolder(client, folder || "INBOX");
    return withMailbox(client, f, async () => {
      const emails = [];
      const missing = [];
      for (const uid of [...new Set(uids)]) {
        try {
          const { msg, parsed } = await readParsed(client, uid, f);
          emails.push(fullView(msg, parsed, f));
        } catch (err) {
          if (err instanceof ToolError && /No message/.test(err.message)) missing.push(uid);
          else throw err;
        }
      }
      return { folder: f, emails, missing };
    });
  });
}

export async function getThread({ uid, folder, folders }) {
  return withImap(async (client) => {
    const boxes = await client.list();
    const src = await resolveFolder(client, folder || "INBOX", { boxes });
    const seed = await withMailbox(client, src, async () => {
      const { parsed } = await readParsed(client, uid, src);
      return {
        messageId: normalizeMessageId(parsed.messageId),
        ids: new Set([normalizeMessageId(parsed.messageId), normalizeMessageId(parsed.inReplyTo), ...splitReferences(parsed.references)].filter((x) => x && x !== "<>")),
        subject: parsed.subject || "",
      };
    });

    let targets;
    if (folders?.length) targets = await Promise.all(folders.map((f) => resolveFolder(client, f, { boxes })));
    else {
      try { targets = [await resolveFolder(client, "All Mail", { boxes })]; }
      catch { targets = [src]; }
    }

    const found = new Map(); // key folder:uid
    const ids = new Set(seed.ids);
    for (const target of targets) {
      await withMailbox(client, target, async () => {
        // Expand the id set until no new linked messages appear (bounded).
        for (let round = 0; round < 5; round++) {
          const before = found.size;
          for (const id of [...ids]) {
            const bare = id.replace(/^<|>$/g, "");
            for (const header of ["Message-ID", "References", "In-Reply-To"]) {
              const hits = (await client.search({ header: { [header]: bare } }, { uid: true })) || [];
              for (const h of hits) {
                const key = `${target}:${h}`;
                if (found.has(key)) continue;
                const m = await client.fetchOne(String(h), { uid: true, headers: ["message-id", "references", "in-reply-to"] }, { uid: true });
                if (!m) continue;
                const text = m.headers ? m.headers.toString() : "";
                const mid = normalizeMessageId((text.match(/^message-id:\s*(.*)$/im) || [])[1]);
                const refs = splitReferences((text.match(/^references:\s*([\s\S]*?)(?=^\S|\s*$)/im) || [])[1]);
                const irt = normalizeMessageId((text.match(/^in-reply-to:\s*(.*)$/im) || [])[1]);
                found.set(key, { uid: h, folder: target });
                for (const x of [mid, irt, ...refs]) if (x && x !== "<>") ids.add(x);
              }
            }
          }
          if (found.size === before && round > 0) break;
        }
        // Subject fallback when headers link nothing else.
        const norm = normalizeSubject(seed.subject);
        if (norm && [...found.keys()].filter((k) => k.startsWith(target + ":")).length <= 1) {
          const hits = (await client.search({ subject: norm }, { uid: true })) || [];
          for (const h of hits.slice(-50)) {
            const m = await client.fetchOne(String(h), { uid: true, envelope: true }, { uid: true });
            if (m && normalizeSubject(m.envelope?.subject) === norm) found.set(`${target}:${h}`, { uid: h, folder: target });
          }
        }
      });
    }

    const messages = [];
    for (const target of targets) {
      const uids = [...found.values()].filter((x) => x.folder === target).map((x) => x.uid);
      if (!uids.length) continue;
      await withMailbox(client, target, async () => {
        for (const u of uids) {
          const { msg, parsed } = await readParsed(client, u, target);
          messages.push(fullView(msg, parsed, target));
        }
      });
    }
    messages.sort((a, b) => String(a.headers.date || "").localeCompare(String(b.headers.date || "")));
    return { seed: { uid, folder: src, messageId: seed.messageId || null }, searchedFolders: targets, count: messages.length, messages };
  });
}

export async function downloadAttachment({ uid, folder, filename, index }) {
  if (filename === undefined && index === undefined) throw new ToolError("Provide filename or index of the attachment.");
  return withImap(async (client, cfg) => {
    const f = await resolveFolder(client, folder || "INBOX");
    const parsed = await withMailbox(client, f, async () => (await readParsed(client, uid, f)).parsed);
    const atts = parsed.attachments || [];
    let i = -1;
    if (index !== undefined) i = index;
    else i = atts.findIndex((a, n) => (a.filename || `attachment-${n + 1}`) === filename);
    if (i < 0 && filename !== undefined) i = atts.findIndex((a) => (a.filename || "").toLowerCase() === String(filename).toLowerCase());
    if (i < 0 || i >= atts.length) {
      throw new ToolError(`Attachment not found. Available: ${attachmentMeta(parsed).map((a) => `[${a.index}] ${a.filename}`).join(", ") || "none"}`);
    }
    const att = atts[i];
    await fs.mkdir(cfg.downloadDir, { recursive: true, mode: 0o700 });
    const name = safeFilename(att.filename, `attachment-${i + 1}`);
    const dest = await uniquePath(cfg.downloadDir, name);
    const resolvedDir = path.resolve(cfg.downloadDir) + path.sep;
    if (!path.resolve(dest).startsWith(resolvedDir)) throw new ToolError("Refusing to write outside the download directory.");
    await fs.writeFile(dest, att.content, { mode: 0o600 });
    return { path: dest, bytes: att.content.length, filename: path.basename(dest), contentType: att.contentType || null, index: i };
  });
}

export async function listDrafts({ limit } = {}) {
  const max = Math.min(Math.max(Number(limit ?? 20), 1), 50);
  return withImap(async (client) => {
    const f = await draftsFolder(client);
    return withMailbox(client, f, async () => {
      const uids = (await client.search({ all: true }, { uid: true })) || [];
      const newest = [...uids].sort((a, b) => b - a).slice(0, max);
      const drafts = await summariesForUids(client, newest, f);
      drafts.sort((a, b) => b.uid - a.uid);
      return { folder: f, total: uids.length, drafts };
    });
  });
}

export async function getDraft({ uid }) {
  return withImap(async (client) => {
    const f = await draftsFolder(client);
    return withMailbox(client, f, async () => {
      const { msg, parsed } = await readParsed(client, uid, f);
      return fullView(msg, parsed, f);
    });
  });
}

// ---------- Compose helpers ----------

function recipients(v) {
  if (v === undefined || v === null) return undefined;
  const arr = Array.isArray(v) ? v : String(v).split(",");
  const clean = arr.map((s) => String(s).trim()).filter(Boolean);
  return clean.length ? clean : undefined;
}

async function replyHeaders(client, uid, folder) {
  const f = await resolveFolder(client, folder || "INBOX");
  return withMailbox(client, f, async () => {
    const { msg, parsed } = await readParsed(client, uid, f);
    return { folder: f, msg, parsed };
  });
}

function threadingFrom(parsed) {
  const mid = normalizeMessageId(parsed.messageId);
  const refs = splitReferences(parsed.references);
  if (mid && !refs.includes(mid)) refs.push(mid);
  return { inReplyTo: mid || undefined, references: refs.length ? refs.join(" ") : undefined };
}

async function buildDraftRaw(client, cfg, args) {
  let subject = args.subject ?? "";
  let thread = {};
  if (args.replyToUid !== undefined) {
    const { parsed } = await replyHeaders(client, args.replyToUid, args.replyToFolder);
    thread = threadingFrom(parsed);
    if (args.subject === undefined) subject = replySubject(parsed.subject);
  }
  return composeRaw({
    from: cfg.user,
    to: recipients(args.to),
    cc: recipients(args.cc),
    bcc: recipients(args.bcc),
    subject,
    text: args.body ?? "",
    html: args.htmlBody,
    ...thread,
    attachments: await loadAttachments(args.attachments),
  });
}

async function appendDraft(client, raw) {
  const f = await draftsFolder(client);
  const res = await client.append(f, raw, ["\\Draft", "\\Seen"]);
  return { folder: f, uid: res && res.uid ? res.uid : null };
}

// Removes one draft UID, only inside the Drafts mailbox. imapflow's messageDelete flags just
// that UID \\Deleted and uses UID EXPUNGE when the server supports UIDPLUS.
async function removeDraftUid(client, uid) {
  const f = await draftsFolder(client);
  await withMailbox(client, f, async () => {
    const msg = await client.fetchOne(String(uid), { uid: true, flags: true }, { uid: true });
    if (!msg) throw new ToolError(`No draft with UID ${uid} in ${f}.`);
    const ok = await client.messageDelete(String(uid), { uid: true });
    const still = await client.fetchOne(String(uid), { uid: true }, { uid: true });
    if (ok === false || still) throw new ToolError(`Could not remove draft UID ${uid} from ${f}.`);
  }, { readOnly: false });
  return f;
}

// ---------- Draft writes ----------

export async function createDraft(args) {
  return withImap(async (client, cfg) => {
    const raw = await buildDraftRaw(client, cfg, args);
    const saved = await appendDraft(client, raw);
    return { saved: true, ...saved, note: saved.uid ? undefined : "Draft appended; server did not return a UID. Use list_drafts to find it." };
  });
}


export async function updateDraft(args) {
  if (args.uid === undefined) throw new ToolError("update_draft requires the UID of the draft to replace.");
  return withImap(async (client, cfg) => {
    const f = await draftsFolder(client);
    await withMailbox(client, f, async () => {
      const msg = await client.fetchOne(String(args.uid), { uid: true }, { uid: true });
      if (!msg) throw new ToolError(`No draft with UID ${args.uid} in ${f}.`);
    });
    const raw = await buildDraftRaw(client, cfg, args);
    const saved = await appendDraft(client, raw);
    try {
      await removeDraftUid(client, args.uid);
    } catch (err) {
      throw new ToolError(`New draft was saved${saved.uid ? " as UID " + saved.uid : ""}, but the old draft UID ${args.uid} could not be removed: ${err.message}`);
    }
    return { updated: true, folder: f, oldUid: args.uid, uid: saved.uid };
  });
}

export async function deleteDraft({ uid }) {
  return withImap(async (client) => {
    const f = await removeDraftUid(client, uid);
    return { deleted: true, folder: f, uid, note: "Removed from Drafts only." };
  });
}

// ---------- SMTP ----------

async function smtpSend(cfg, mail) {
  requireCredentials(cfg);
  const transport = nodemailer.createTransport({
    host: cfg.smtpHost,
    port: cfg.smtpPort,
    secure: false,
    requireTLS: true,
    tls: tlsOptions(cfg.smtpHost),
    auth: { user: cfg.user, pass: cfg.password },
  });
  try {
    const info = await transport.sendMail(mail);
    return {
      sent: true,
      messageId: info.messageId || null,
      accepted: (info.accepted || []).map(String),
      rejected: (info.rejected || []).map(String),
      response: info.response || null,
    };
  } catch (err) {
    if (["ECONNREFUSED", "ETIMEDOUT", "ESOCKET"].includes(err.code) && /ECONNREFUSED/.test(err.message + err.code)) {
      throw new ToolError(`Proton Mail Bridge is not listening for SMTP at ${cfg.smtpHost}:${cfg.smtpPort}. Start it with /workspace/proton-mail-mcp/bridge-ctl.sh start.`);
    }
    if (err.code === "EAUTH") throw new ToolError("Bridge rejected the SMTP login. Check PROTON_BRIDGE_USER and PROTON_BRIDGE_PASSWORD (Bridge-generated mailbox password).");
    throw new ToolError(`SMTP send failed: ${err.response || err.message}`);
  } finally {
    transport.close();
  }
}

function requireAnyRecipient(args) {
  if (!recipients(args.to) && !recipients(args.cc) && !recipients(args.bcc)) throw new ToolError("At least one recipient (to, cc, or bcc) is required.");
}

export async function sendEmail(args) {
  const cfg = getConfig();
  requireCredentials(cfg);
  requireAnyRecipient(args);
  return smtpSend(cfg, {
    from: args.from || cfg.user,
    to: recipients(args.to),
    cc: recipients(args.cc),
    bcc: recipients(args.bcc),
    subject: args.subject ?? "",
    text: args.body ?? "",
    html: args.htmlBody,
    attachments: await loadAttachments(args.attachments),
  });
}

export async function replyEmail(args) {
  const cfg = getConfig();
  const { parsed } = await withImap((client) => replyHeaders(client, args.uid, args.folder));
  const self = cfg.user.toLowerCase();
  const replyTargets = addrList(parsed.replyTo).length ? addrList(parsed.replyTo) : addrList(parsed.from);
  let to = [...new Set(replyTargets.map((a) => a.address).filter(Boolean))];
  let cc = [];
  if (args.replyAll) {
    const origTo = addrList(parsed.to).map((a) => a.address).filter(Boolean);
    const origCc = addrList(parsed.cc).map((a) => a.address).filter(Boolean);
    // If the account owner sent the original, reply to its recipients instead of the owner.
    if (to.length && to.every((a) => a === self)) to = origTo.filter((a) => a !== self);
    to = [...new Set([...to, ...origTo.filter((a) => a !== self)])];
    cc = [...new Set(origCc)].filter((a) => a !== self && !to.includes(a));
  }
  to = to.filter(Boolean);
  if (!to.length) throw new ToolError("Could not determine a reply recipient.");
  const thread = threadingFrom(parsed);
  return smtpSend(cfg, {
    from: cfg.user,
    to,
    cc: cc.length ? cc : undefined,
    subject: replySubject(parsed.subject),
    text: args.body ?? "",
    html: args.htmlBody,
    inReplyTo: thread.inReplyTo,
    references: thread.references,
    attachments: await loadAttachments(args.attachments),
  });
}

export async function forwardEmail(args) {
  const cfg = getConfig();
  requireCredentials(cfg);
  const to = recipients(args.to);
  if (!to) throw new ToolError("forward_email requires at least one 'to' recipient.");
  const { parsed } = await withImap((client) => replyHeaders(client, args.uid, args.folder));
  const original = bodyText(parsed);
  const header = [
    "---------- Forwarded message ---------",
    `From: ${formatAddrs(parsed.from).join(", ")}`,
    `Date: ${parsed.date ? parsed.date.toUTCString() : ""}`,
    `Subject: ${parsed.subject || ""}`,
    `To: ${formatAddrs(parsed.to).join(", ")}`,
    ...(addrList(parsed.cc).length ? [`Cc: ${formatAddrs(parsed.cc).join(", ")}`] : []),
  ].join("\n");
  const text = `${args.comment ? args.comment + "\n\n" : ""}${header}\n\n${original}`;
  const attachments = args.includeAttachments
    ? (parsed.attachments || []).map((a, i) => ({ filename: safeFilename(a.filename, `attachment-${i + 1}`), content: a.content, contentType: a.contentType }))
    : [];
  return smtpSend(cfg, { from: cfg.user, to, subject: forwardSubject(parsed.subject), text, attachments });
}

// ---------- Organization ----------

export async function moveEmail({ uids, folder, destinationFolder }) {
  return withImap(async (client) => {
    const boxes = await client.list();
    const src = await resolveFolder(client, folder || "INBOX", { boxes });
    const dest = await resolveFolder(client, destinationFolder, { boxes });
    if (src === dest) throw new ToolError("Source and destination folders are the same.");
    return withMailbox(client, src, async () => {
      const range = uidRange(uids);
      const present = (await client.search({ uid: range }, { uid: true })) || [];
      if (!present.length) throw new ToolError("None of the given UIDs exist in the source folder.");
      const res = await client.messageMove(uidRange(present), dest, { uid: true });
      const uidMap = res && res.uidMap ? Object.fromEntries([...res.uidMap].map(([k, v]) => [String(k), v])) : null;
      return { moved: present, missing: uids.filter((u) => !present.includes(Number(u))), from: src, to: dest, destinationUids: uidMap };
    }, { readOnly: false });
  });
}

const ALLOWED_FLAGS = new Set(["\\Seen", "\\Flagged"]);

export async function updateFlags({ uids, folder, add, remove }) {
  const addF = add || [];
  const remF = remove || [];
  if (!addF.length && !remF.length) throw new ToolError("Provide flags to add or remove.");
  for (const f of [...addF, ...remF]) if (!ALLOWED_FLAGS.has(f)) throw new ToolError(`Only \\Seen and \\Flagged can be changed (got ${f}).`);
  return withImap(async (client) => {
    const f = await resolveFolder(client, folder || "INBOX");
    return withMailbox(client, f, async () => {
      const range = uidRange(uids);
      if (addF.length) await client.messageFlagsAdd(range, addF, { uid: true });
      if (remF.length) await client.messageFlagsRemove(range, remF, { uid: true });
      const after = [];
      for await (const m of client.fetch(range, { uid: true, flags: true }, { uid: true })) after.push({ uid: m.uid, flags: flagsOf(m) });
      return { folder: f, added: addF, removed: remF, messages: after };
    }, { readOnly: false });
  });
}

export async function createFolder({ name }) {
  const clean = String(name || "").trim().replace(/^\/+|\/+$/g, "");
  if (!/^(Folders|Labels)\/[^/]+(\/[^/]+)*$/.test(clean) || clean.split("/").some((p) => p === "." || p === "..")) {
    throw new ToolError('Folder name must start with "Folders/" or "Labels/", e.g. "Folders/Receipts" or "Labels/Family".');
  }
  return withImap(async (client) => {
    const boxes = await client.list();
    if (boxes.some((b) => b.path.toLowerCase() === clean.toLowerCase())) return { created: false, path: clean, note: "Already exists." };
    const res = await client.mailboxCreate(clean);
    return { created: res?.created ?? true, path: res?.path || clean };
  });
}
