# proton-mail-mcp

A small MCP (Model Context Protocol) server that gives an MCP client access to a Proton Mail account through a local Proton Mail Bridge. It is plain ESM Node.js, runs over stdio, and talks only to Bridge on the loopback interface.

## Overview and architecture

```
MCP client
   |  JSON-RPC over stdio
   v
run-mcp.sh  ->  wait-bridge.mjs  ->  src/server.mjs
                                        |
                    +-------------------+-------------------+
                    | IMAP 127.0.0.1:1143 (STARTTLS)        | SMTP 127.0.0.1:1025 (STARTTLS)
                    v                                       v
              Proton Mail Bridge (headless, signed in once)
                    |
                    v
              Proton Mail
```

- `src/server.mjs` registers the tools and serves MCP over stdio. Standard output is reserved for JSON-RPC; diagnostics go to standard error.
- `src/tools.mjs` implements the tools. `src/imap.mjs` opens a fresh IMAP connection per tool call and closes it afterwards. `src/mime.mjs` parses and composes messages. `src/config.mjs` reads settings from the environment.
- Bridge decrypts Proton Mail locally and exposes it as ordinary IMAP and SMTP on `127.0.0.1`. The server never connects to Proton directly.
- Bridge presents a self-signed STARTTLS certificate. The client accepts it only when the Bridge host is loopback (`127.0.0.1`, `::1`, or `localhost`); for any other host, certificate verification stays on.

### Source layout

| Path | Purpose |
| --- | --- |
| `src/server.mjs` | MCP server, tool registration, input schemas, annotations |
| `src/tools.mjs` | Tool implementations |
| `src/imap.mjs` | IMAP connections, folder resolution, error mapping |
| `src/mime.mjs` | Parsing, composition, address helpers, safe filenames |
| `src/config.mjs` | Environment configuration and loopback TLS policy |
| `run-mcp.sh` | stdio launcher with cold-start recovery |
| `wait-bridge.mjs` | Waits until Bridge accepts the mailbox login |
| `bridge-ctl.sh` | Start, stop, status, and CLI access for headless Bridge |
| `test-mcp.mjs` | Offline smoke test |
| `.env.example` | Template for local credentials |

## Key design decisions

- **No build step.** The server is plain ESM JavaScript (`"type": "module"`). There is no transpilation and no `dist/` directory; Node runs `src/server.mjs` directly. Node 20 or newer is required.
- **Headless Bridge.** Bridge runs as the core binary `/usr/lib/protonmail/bridge/bridge --noninteractive`, not the GUI wrapper. On a machine without a desktop secret service, Bridge stores its vault key with the `pass` password store (helper `pass-app`), which is backed by GPG.
- **Cold-start auto-recovery.** `run-mcp.sh` loads `.env`, checks whether Bridge IMAP is listening, and if not runs `bridge-ctl.sh start`. It then runs `wait-bridge.mjs`, which retries an IMAP login (default timeout 45 seconds, configurable with `PROTON_BRIDGE_READY_TIMEOUT_MS`) because the ports can start listening before the signed-in account is unlocked. Launcher output is discarded so nothing but JSON-RPC reaches stdout, and the server still starts if the wait times out, so the client receives a clear tool error instead of a dead process.
- **Date-sorted search.** Bridge does not always assign higher UIDs to newer mail. `search_emails` therefore ranks matches by message date (newest first, UID as tiebreaker) before applying the limit, rather than trusting UID order.
- **No permanent-delete tool.** No tool permanently deletes mail. `move_email` can move messages to Trash, and `delete_draft` removes a single UID inside Drafts only. There is no tool that empties Trash or expunges arbitrary folders.

## Prerequisites

- Linux (developed on Debian 13) with Node.js 20 or newer and npm.
- Proton Mail Bridge `3.27.3-1` (`.deb`, amd64) or a compatible release.
- `pass` and `gpg`, for Bridge's keychain on a headless machine.
- A Proton Mail account with Bridge access, and a display or CLI session for the one-time sign-in.

## Setup

### 1. Install dependencies

```bash
cd /path/to/proton-mail-mcp
npm ci
sudo apt-get install pass gnupg
```

### 2. Verify and install Proton Mail Bridge

Download the package, its detached signature, and the Proton Bridge signing key from Proton's official Bridge download page, then verify before installing:

```bash
gpg --import bridge_pubkey.gpg
gpg --fingerprint
# Expected fingerprint for the Proton Bridge developers key:
#   D51E 64D3 E63E DC3E EF78  64CE E2C7 5D68 E623 4B07
gpg --verify protonmail-bridge_3.27.3-1_amd64.deb.sig protonmail-bridge_3.27.3-1_amd64.deb
sudo apt-get install ./protonmail-bridge_3.27.3-1_amd64.deb
```

Install only if the signature is reported as good and made by that key. The core binary is installed at `/usr/lib/protonmail/bridge/bridge`.

### 3. Initialize pass and a GPG key

If the machine has no GPG key for `pass` yet, create one (a key without a passphrase lets Bridge unlock unattended; protect the machine accordingly):

```bash
gpg --quick-generate-key "bridge-local" default default never
pass init <gpg-key-id-or-uid>
```

Bridge selects the `pass` helper when the desktop secret service is unavailable and records that choice in its own configuration.

### 4. One-time sign-in

Sign in to Bridge once. Either use the Bridge GUI on a desktop session, or use the CLI:

```bash
./bridge-ctl.sh cli
```

In the CLI, run `login`, enter the Proton address and account password (plus the two-factor code if prompted), then run `info` to display the Bridge username and the Bridge-generated mailbox password. Run `exit` to leave. If the background Bridge is running, stop it first with `./bridge-ctl.sh stop`, because Bridge does not allow two instances at once.

The mailbox password is generated by Bridge. It is not the Proton account password.

### 5. Create .env

```bash
cp .env.example .env
chmod 600 .env
```

Edit `.env` and set `PROTON_BRIDGE_USER` to the Bridge login (usually the Proton address, shown by `info`) and `PROTON_BRIDGE_PASSWORD` to the Bridge-generated mailbox password. Keep the host and port defaults unless Bridge was configured differently.

### 6. Control Bridge

```bash
./bridge-ctl.sh start    # start headless Bridge in the background and wait for both ports
./bridge-ctl.sh status   # process state and IMAP/SMTP port state
./bridge-ctl.sh stop     # stop Bridge
./bridge-ctl.sh cli      # interactive Bridge CLI (for the one-time sign-in)
```

`start` writes the PID to `bridge.pid` and appends output to `bridge.log`. Both are local runtime files and are ignored by git.

## MCP tools

All 18 tools, as registered in `src/server.mjs`.

| Tool | Kind | Description |
| --- | --- | --- |
| `get_account_info` | Read-only | Connected Bridge account, Bridge host and ports, folder count, and INBOX total and unseen counts. |
| `list_folders` | Read-only | All IMAP folders, Proton folders (`Folders/*`) and labels (`Labels/*`) with total and unread counts. |
| `search_emails` | Read-only | Search a folder (default INBOX) by from, to, subject, full text, unread, flagged, and date range. Returns newest-first summaries with snippets. Default 20, max 50. |
| `read_email` | Read-only | One email by UID: headers, plain-text body, and attachment metadata. |
| `read_emails` | Read-only | Batch read of up to 20 emails by UID from one folder. |
| `get_thread` | Read-only | Messages in the same thread (References, In-Reply-To, Message-ID, subject fallback), oldest first. |
| `download_attachment` | Writes locally | Saves one attachment into the download directory and returns the saved path and size. Does not change the mailbox. |
| `list_drafts` | Read-only | Drafts with UID, recipients, subject, date, and snippet. |
| `get_draft` | Read-only | One draft by UID. |
| `create_draft` | Mailbox write | Saves a new draft in Drafts. Does not send. |
| `update_draft` | Mailbox write | Saves a replacement draft, then removes the old draft UID (Drafts only). |
| `delete_draft` | Mailbox write, destructive | Removes one draft UID from Drafts only. Never touches other folders. |
| `send_email` | Sends mail | Sends through Bridge SMTP. Requires the account owner's explicit approval before use. |
| `reply_email` | Sends mail | Replies through Bridge SMTP, setting In-Reply-To, References, and a Re: subject. Requires the account owner's explicit approval before use. |
| `forward_email` | Sends mail | Forwards through Bridge SMTP with an optional comment and the original attachments. Requires the account owner's explicit approval before use. |
| `move_email` | Mailbox write | Moves up to 100 messages to another folder (Archive, Trash, Spam, INBOX, `Folders/*`, `Labels/*`). |
| `update_flags` | Mailbox write | Adds or removes `\Seen` (read) and `\Flagged` (starred). |
| `create_folder` | Mailbox write | Creates a Proton folder (`Folders/<name>`) or label (`Labels/<name>`). |

Attachment inputs for drafts and sends are absolute file paths on the machine running the server. Attachments are limited to 25 MB in total.

## Registering the MCP server

Configure the MCP client to launch the stdio command:

```
/path/to/proton-mail-mcp/run-mcp.sh
```

Example client configuration:

```json
{
  "mcpServers": {
    "proton-mail": {
      "command": "/path/to/proton-mail-mcp/run-mcp.sh"
    }
  }
}
```

Do not put credentials in the MCP configuration. The launcher reads them from `.env`, which stays on the local machine. Replace `/path/to/proton-mail-mcp` with the absolute path of your clone. The launcher, `bridge-ctl.sh`, and the default download directory are resolved relative to the repository, so the project can live in any directory.

## Running tests

```bash
npm test
```

`test-mcp.mjs` is an offline smoke test. It starts `src/server.mjs` over stdio with the Bridge credentials unset, checks that all 18 tools are listed with valid input schemas and correct `readOnlyHint` annotations, and checks that a tool call without credentials returns a clean MCP error without a stack trace. It does not need Bridge, the network, or a sign-in.

## Security and operational notes

- `.env` holds the Bridge mailbox password. Keep it at mode `600` and never commit it.
- `.gitignore` excludes `.env`, `*.log`, `downloads/`, `installer/`, `bridge.pid`, and `node_modules/`. Logs can contain account identifiers, and `downloads/` can contain message attachments.
- Bridge listens only on loopback. Do not expose ports 1143 or 1025 beyond the local machine.
- The Bridge vault key lives in the `pass` store, encrypted to the local GPG key. Protect that key and the Bridge configuration directory.
- Sending is a manual-approval action. `send_email`, `reply_email`, and `forward_email` deliver real mail and should run only after the account owner explicitly approves the specific message. Drafts (`create_draft`, `update_draft`) are the safe way to prepare a message for review.
- If Bridge rejects the login, confirm `.env` uses the Bridge-generated mailbox password, not the Proton account password. Reinstalling Bridge or regenerating the mailbox password requires updating `.env`.
- `./bridge-ctl.sh status` shows whether Bridge is running and whether IMAP and SMTP are listening.
