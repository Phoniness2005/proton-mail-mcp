#!/usr/bin/env node
// Proton Mail MCP server (stdio). Talks IMAP/SMTP to a local Proton Mail Bridge.
// stdout is reserved for JSON-RPC; diagnostics go to stderr.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import * as t from "./tools.mjs";

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
const WRITE_LOCAL = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const DESTRUCTIVE_DRAFT = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

const uid = z.number().int().positive().describe("IMAP UID of the message");
const uids = z.array(z.number().int().positive()).min(1).max(100).describe("IMAP UIDs");
const folder = z.string().optional().describe('Folder path, e.g. "INBOX", "All Mail", "Folders/Receipts", "Labels/Family". Default INBOX');
const recipients = z.union([z.string(), z.array(z.string())]).optional().describe("Email address(es), comma-separated string or array");
const attachments = z.array(z.string()).optional().describe("Absolute file paths on this computer to attach");
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional();

const draftFields = {
  to: recipients,
  cc: recipients,
  bcc: recipients,
  subject: z.string().optional(),
  body: z.string().optional().describe("Plain-text body"),
  htmlBody: z.string().optional().describe("Optional HTML body"),
  replyToUid: uid.optional().describe("UID of a message this draft replies to (sets In-Reply-To/References)"),
  replyToFolder: z.string().optional().describe("Folder of replyToUid. Default INBOX"),
  attachments,
};

function ok(data) {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function fail(err) {
  const message = err && err.message ? String(err.message) : "Unknown error";
  return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: message }) }] };
}

function wrap(fn) {
  return async (args) => {
    try {
      return ok(await fn(args ?? {}));
    } catch (err) {
      return fail(err);
    }
  };
}

const server = new McpServer({ name: "proton-mail-mcp", version: "0.1.0" });

const tools = [
  ["get_account_info", "Show the connected Bridge account, Bridge host/ports, folder count, and INBOX total/unseen counts.", {}, READ, t.getAccountInfo],
  ["list_folders", "List all IMAP folders, Proton folders (Folders/*) and labels (Labels/*) with total and unread counts.", {}, READ, t.listFolders],
  ["search_emails", "Search a folder (default INBOX) and return newest-first message summaries with snippets.", {
    folder: folder.describe('Folder to search. Default INBOX. Use "All Mail" to search everything.'),
    from: z.string().optional(),
    to: z.string().optional(),
    subject: z.string().optional(),
    text: z.string().optional().describe("Full-text search in headers and body"),
    unreadOnly: z.boolean().optional(),
    flaggedOnly: z.boolean().optional(),
    since: ymd.describe("Only messages on or after this date (YYYY-MM-DD)"),
    before: ymd.describe("Only messages before this date (YYYY-MM-DD)"),
    limit: z.number().int().min(1).max(50).optional().describe("Default 20, max 50"),
  }, READ, t.searchEmails],
  ["read_email", "Read one email by UID: headers, plain-text body, and attachment metadata.", { uid, folder }, READ, t.readEmail],
  ["read_emails", "Batch read up to 20 emails by UID from one folder.", { uids: z.array(z.number().int().positive()).min(1).max(20), folder }, READ, t.readEmails],
  ["get_thread", "Find all messages in the same thread (References / In-Reply-To / Message-ID, subject fallback), oldest first.", {
    uid, folder, folders: z.array(z.string()).optional().describe('Folders to search for thread members. Default "All Mail".'),
  }, READ, t.getThread],
  ["download_attachment", "Save one attachment to the download directory and return the saved path and size.", {
    uid, folder, filename: z.string().optional(), index: z.number().int().min(0).optional().describe("Attachment index from read_email"),
  }, { ...READ, readOnlyHint: false, idempotentHint: false }, t.downloadAttachment],
  ["list_drafts", "List drafts in Drafts with UID, recipients, subject, date, and snippet.", { limit: z.number().int().min(1).max(50).optional() }, READ, t.listDrafts],
  ["get_draft", "Read one draft by UID from Drafts.", { uid }, READ, t.getDraft],
  ["create_draft", "Save a new draft in Drafts. Does not send.", draftFields, WRITE_LOCAL, t.createDraft],
  ["update_draft", "Replace a draft in Drafts: saves the updated draft, then removes the old draft UID (Drafts only).", { uid: uid.describe("UID of the existing draft"), ...draftFields }, { ...WRITE_LOCAL, destructiveHint: true }, t.updateDraft],
  ["delete_draft", "Remove a draft UID from Drafts only. Never touches other folders.", { uid }, DESTRUCTIVE_DRAFT, t.deleteDraft],
  ["send_email", "Send an email through Bridge SMTP. Requires the account owner's explicit approval before use.", {
    to: recipients, cc: recipients, bcc: recipients, subject: z.string().optional(), body: z.string().optional(), htmlBody: z.string().optional(),
    from: z.string().optional().describe("Optional From alias belonging to the Proton account"), attachments,
  }, WRITE, t.sendEmail],
  ["reply_email", "Reply to an email through Bridge SMTP, setting In-Reply-To, References, and Re: subject. Requires the account owner's explicit approval before use.", {
    uid, folder, body: z.string().optional(), htmlBody: z.string().optional(), replyAll: z.boolean().optional(), attachments,
  }, WRITE, t.replyEmail],
  ["forward_email", "Forward an email through Bridge SMTP with optional comment and original attachments. Requires the account owner's explicit approval before use.", {
    uid, folder, to: recipients, comment: z.string().optional(), includeAttachments: z.boolean().optional(),
  }, WRITE, t.forwardEmail],
  ["move_email", "Move messages from one folder to another (e.g. Archive, Trash, Spam, INBOX, Folders/*, Labels/*).", {
    uids, folder, destinationFolder: z.string().describe("Destination folder path"),
  }, WRITE_LOCAL, t.moveEmail],
  ["update_flags", "Add or remove \\Seen (read) and \\Flagged (starred) on messages.", {
    uids, folder,
    add: z.array(z.enum(["\\Seen", "\\Flagged"])).optional(),
    remove: z.array(z.enum(["\\Seen", "\\Flagged"])).optional(),
  }, WRITE_LOCAL, t.updateFlags],
  ["create_folder", 'Create a Proton folder ("Folders/<name>") or label ("Labels/<name>").', { name: z.string() }, WRITE_LOCAL, t.createFolder],
];

for (const [name, description, inputSchema, annotations, fn] of tools) {
  server.registerTool(name, { description, inputSchema, annotations }, wrap(fn));
}

process.on("uncaughtException", (err) => { console.error("proton-mail-mcp uncaught:", err?.message || err); });
process.on("unhandledRejection", (err) => { console.error("proton-mail-mcp rejection:", err?.message || err); });

await server.connect(new StdioServerTransport());
