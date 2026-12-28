// Message parsing, composition, address helpers, and filename sanitizing.
import fs from "node:fs/promises";
import path from "node:path";
import { simpleParser } from "mailparser";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { ToolError } from "./imap.mjs";

export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

export function addrList(list) {
  if (!list) return [];
  const arr = Array.isArray(list) ? list : [list];
  return arr.flatMap((a) => (a?.value ? a.value : [a])).filter(Boolean).map((a) => ({
    name: a.name || "",
    address: (a.address || "").toLowerCase(),
  }));
}

export function formatAddrs(list) {
  return addrList(list).map((a) => (a.name ? `${a.name} <${a.address}>` : a.address));
}

export function stripHtml(html) {
  return String(html || "")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n\s*\n+/g, "\n\n")
    .trim();
}

export function bodyText(parsed) {
  if (parsed.text && parsed.text.trim()) return parsed.text.trim();
  if (parsed.html) return stripHtml(parsed.html);
  if (parsed.textAsHtml) return stripHtml(parsed.textAsHtml);
  return "";
}

export function snippetOf(text, n = 200) {
  return String(text || "").replace(/\s+/g, " ").trim().slice(0, n);
}

export async function parseSource(source) {
  return simpleParser(source, { skipImageLinks: true });
}

export function attachmentMeta(parsed) {
  return (parsed.attachments || []).map((a, index) => ({
    index,
    filename: a.filename || `attachment-${index + 1}`,
    contentType: a.contentType || "application/octet-stream",
    size: a.size ?? (a.content ? a.content.length : 0),
    contentId: a.contentId || undefined,
  }));
}

export function normalizeMessageId(id) {
  if (!id) return "";
  const m = String(id).match(/<[^>]+>/);
  return (m ? m[0] : `<${String(id).trim()}>`).trim();
}

export function splitReferences(refs) {
  if (!refs) return [];
  const arr = Array.isArray(refs) ? refs : String(refs).split(/\s+/);
  return arr.map(normalizeMessageId).filter((x) => x && x !== "<>");
}

export function normalizeSubject(subject) {
  let s = String(subject || "").trim();
  let prev;
  do {
    prev = s;
    s = s.replace(/^\s*((re|fwd?|fw|aw|wg|sv|vs)\s*(\(\d+\))?\s*:|\[[^\]]{1,40}\])\s*/i, "").trim();
  } while (s !== prev);
  return s.toLowerCase();
}

export function replySubject(subject) {
  const s = String(subject || "").trim();
  return /^re\s*:/i.test(s) ? s : `Re: ${s}`.trim();
}

export function forwardSubject(subject) {
  const s = String(subject || "").trim();
  return /^(fwd?|fw)\s*:/i.test(s) ? s : `Fwd: ${s}`.trim();
}

// Keep only a safe basename; never allow directory components.
export function safeFilename(name, fallback = "attachment") {
  let base = path.basename(String(name || "").replace(/\\/g, "/"));
  base = base.replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, "_").replace(/^\.+/, "").trim();
  if (!base) base = fallback;
  return base.slice(0, 200);
}

export async function uniquePath(dir, filename) {
  const ext = path.extname(filename);
  const stem = filename.slice(0, filename.length - ext.length);
  for (let i = 0; i < 1000; i++) {
    const candidate = path.join(dir, i === 0 ? filename : `${stem} (${i})${ext}`);
    try {
      await fs.access(candidate);
    } catch {
      return candidate;
    }
  }
  throw new ToolError("Could not find a free filename in the download directory.");
}

// Attachment inputs are file paths on this computer.
export async function loadAttachments(paths) {
  if (!paths || !paths.length) return [];
  let total = 0;
  const out = [];
  for (const p of paths) {
    const abs = path.resolve(String(p));
    let st;
    try {
      st = await fs.stat(abs);
    } catch {
      throw new ToolError(`Attachment file not found: ${abs}`);
    }
    if (!st.isFile()) throw new ToolError(`Attachment is not a regular file: ${abs}`);
    total += st.size;
    if (total > MAX_ATTACHMENT_BYTES) throw new ToolError("Attachments exceed the 25 MB limit.");
    out.push({ filename: safeFilename(path.basename(abs)), path: abs });
  }
  return out;
}

export async function composeRaw(mail) {
  const composer = new MailComposer(mail);
  const message = composer.compile();
  message.keepBcc = true; // keep Bcc header in stored drafts
  return message.build();
}

export function headerValue(parsed, key) {
  const v = parsed.headers?.get(key);
  if (!v) return undefined;
  if (typeof v === "string") return v;
  if (v instanceof Date) return v.toISOString();
  if (v.text) return v.text;
  if (Array.isArray(v)) return v.join(" ");
  return String(v);
}
