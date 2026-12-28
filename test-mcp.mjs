#!/usr/bin/env node
// Offline smoke test for the Proton Mail MCP server.
// Spawns src/server.mjs over stdio with Bridge credentials unset, lists tools, and checks
// that a tool call without credentials returns a clean MCP error. No network or sign-in.
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, "src", "server.mjs");

const EXPECTED = {
  get_account_info: true, list_folders: true, search_emails: true, read_email: true,
  read_emails: true, get_thread: true, download_attachment: false, list_drafts: true,
  get_draft: true, create_draft: false, update_draft: false, delete_draft: false,
  send_email: false, reply_email: false, forward_email: false, move_email: false,
  update_flags: false, create_folder: false,
};

const failures = [];
const fail = (m) => failures.push(m);

const env = { ...process.env };
delete env.PROTON_BRIDGE_USER;
delete env.PROTON_BRIDGE_PASSWORD;

const child = spawn(process.execPath, [SERVER], { cwd: HERE, env, stdio: ["pipe", "pipe", "pipe"] });
let stderr = "";
child.stderr.on("data", (d) => { stderr += d.toString(); });
let exited = null;
child.on("exit", (code, signal) => { exited = { code, signal }; });

const pending = new Map();
let buf = "";
const stray = [];
child.stdout.on("data", (d) => {
  buf += d.toString();
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { stray.push(line); continue; }
    if (msg.id !== undefined && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  }
});

let nextId = 1;
function request(method, params, timeoutMs = 15000) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`timeout waiting for ${method}`)); }, timeoutMs);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}
function notify(method, params) {
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, ...(params ? { params } : {}) }) + "\n");
}

// Minimal JSON Schema sanity check for an MCP tool inputSchema.
function schemaProblems(schema) {
  const p = [];
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return ["inputSchema missing or not an object"];
  if (schema.type !== "object") p.push(`inputSchema.type is ${JSON.stringify(schema.type)}, expected "object"`);
  if (schema.properties !== undefined && (typeof schema.properties !== "object" || Array.isArray(schema.properties))) p.push("properties is not an object");
  for (const [k, v] of Object.entries(schema.properties || {})) {
    if (!v || typeof v !== "object") { p.push(`property ${k} is not a schema object`); continue; }
    const types = ["string", "number", "integer", "boolean", "object", "array", "null"];
    const t = v.type;
    const anyOf = v.anyOf || v.oneOf;
    if (t !== undefined && !(Array.isArray(t) ? t : [t]).every((x) => types.includes(x))) p.push(`property ${k} has invalid type ${JSON.stringify(t)}`);
    if (t === undefined && !anyOf && v.enum === undefined && v.const === undefined && !v.$ref) p.push(`property ${k} has no type`);
  }
  if (schema.required !== undefined) {
    if (!Array.isArray(schema.required)) p.push("required is not an array");
    else for (const r of schema.required) if (!(schema.properties || {})[r]) p.push(`required "${r}" not in properties`);
  }
  return p;
}

let toolCount = 0;
try {
  const init = await request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test-mcp", version: "0.1.0" },
  });
  if (init.error) fail(`initialize error: ${JSON.stringify(init.error)}`);
  else if (init.result?.serverInfo?.name !== "proton-mail-mcp") fail(`unexpected serverInfo: ${JSON.stringify(init.result?.serverInfo)}`);
  notify("notifications/initialized");

  const list = await request("tools/list", {});
  if (list.error) fail(`tools/list error: ${JSON.stringify(list.error)}`);
  const tools = list.result?.tools || [];
  toolCount = tools.length;
  const names = tools.map((t) => t.name);
  const expectedNames = Object.keys(EXPECTED);
  if (tools.length !== expectedNames.length) fail(`expected ${expectedNames.length} tools, got ${tools.length}`);
  for (const n of expectedNames) if (!names.includes(n)) fail(`missing tool ${n}`);
  for (const n of names) if (!expectedNames.includes(n)) fail(`unexpected tool ${n}`);
  if (new Set(names).size !== names.length) fail("duplicate tool names");

  let schemaOk = 0;
  let hintsOk = 0;
  for (const t of tools) {
    if (!t.description) fail(`${t.name}: missing description`);
    const probs = schemaProblems(t.inputSchema);
    if (probs.length) probs.forEach((p) => fail(`${t.name}: ${p}`)); else schemaOk++;
    const hint = t.annotations?.readOnlyHint;
    if (typeof hint !== "boolean") fail(`${t.name}: annotations.readOnlyHint missing or not boolean`);
    else if (t.name in EXPECTED && hint !== EXPECTED[t.name]) fail(`${t.name}: readOnlyHint=${hint}, expected ${EXPECTED[t.name]}`);
    else hintsOk++;
  }

  const call = await request("tools/call", { name: "get_account_info", arguments: {} });
  let errText = "";
  if (call.error) {
    errText = JSON.stringify(call.error);
  } else if (call.result?.isError) {
    errText = (call.result.content || []).map((c) => c.text || "").join("\n");
  } else {
    fail(`get_account_info without credentials did not return an error: ${JSON.stringify(call.result)}`);
  }
  if (errText) {
    if (!/PROTON_BRIDGE_USER/.test(errText) || !/PROTON_BRIDGE_PASSWORD/.test(errText)) fail(`missing-credentials error does not name the missing variables: ${errText}`);
    if (/\n\s+at\s|node_modules|\.mjs:\d+/.test(errText)) fail(`error leaks a stack trace: ${errText}`);
  }

  // Server must still be alive and responsive after the error.
  const ping = await request("tools/list", {});
  if (ping.error || (ping.result?.tools || []).length !== expectedNames.length) fail("server not healthy after missing-credentials call");
  if (exited) fail(`server exited unexpectedly: ${JSON.stringify(exited)}`);
  if (stray.length) fail(`non-JSON output on stdout: ${stray.slice(0, 3).join(" | ")}`);
  if (/uncaught|unhandled|rejection/i.test(stderr)) fail(`server stderr reports unhandled error: ${stderr.trim()}`);

  child.stdin.end();
  await new Promise((r) => { if (exited) r(); else { child.once("exit", r); setTimeout(() => { child.kill("SIGTERM"); r(); }, 3000); } });

  if (failures.length) {
    console.log(`FAIL: ${failures.length} problem(s), ${toolCount} tools listed`);
    for (const f of failures) console.log("  - " + f);
    process.exit(1);
  }
  console.log(`PASS: ${toolCount}/18 tools listed; ${schemaOk}/18 valid JSON input schemas; ${hintsOk}/18 readOnlyHint annotations correct; get_account_info without credentials returned a clean MCP error (${JSON.stringify(errText.length > 220 ? errText.slice(0, 220) + "..." : errText)}); server stayed healthy.`);
  process.exit(0);
} catch (err) {
  console.log(`FAIL: ${err.message}`);
  if (stderr.trim()) console.log("server stderr: " + stderr.trim());
  try { child.kill("SIGTERM"); } catch {}
  process.exit(1);
}
