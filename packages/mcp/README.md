# @maskera/mcp

Local Swedish PII redaction for any AI agent or LLM client:

1. **`maskera-mcp wrap -- <cmd>`**: starts a loopback proxy on a free port, injects `ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL`, `MASKERA_PROXY_URL`, and `MASKERA_MCP_URL`, and prints a session receipt on exit.
2. **`maskera-mcp proxy` / `service install`**: persistent local Anthropic/OpenAI proxy with SSE restoration, Streamable HTTP MCP at `/mcp`, and live inspector at `/_maskera` (`launchd` on macOS, `systemd --user` on Linux).
3. **`maskera-mcp`** reads masked text from local UTF-8 files, PDFs, DOCX, XLSX and images. Check the text before relying on it.
4. **`maskera-mcp redact` / `guard`** can save a private UTF-8 draft or check prompts in hooks. Binary file export is disabled.
5. **`maskera-mcp install` / `doctor`**: configure supported clients, run a synthetic Swedish PII check, and print a zero-PII setup receipt.

Redaction runs locally using `maskera` (deterministic Swedish rules + `joelhagvall/maskera-sv-ner`, ~100 MB in default `q8` on Node, ~68 MB in `q4`).

## 1. Local LLM proxy + warm Streamable HTTP MCP

Start the proxy on loopback (`127.0.0.1:8787`):

```bash
# Single-terminal wrapper
npx -y @maskera/mcp wrap -- claude
npx -y @maskera/mcp wrap --open -- codex

# Foreground proxy + /mcp (opens /_maskera automatically)
npx -y @maskera/mcp proxy --root /path/to/workspace --open

# Persistent background service
npx -y @maskera/mcp service install --root /path/to/workspace --no-raw-restore
npx -y @maskera/mcp service status
npx -y @maskera/mcp service uninstall
```

Point any client that accepts a custom API URL at it, or connect an MCP client to `/mcp` on the same warm process:

```bash
# Claude Code / Anthropic SDK
ANTHROPIC_BASE_URL=http://127.0.0.1:8787 claude

# Codex (API key) / OpenAI SDK / Cursor custom OpenAI base URL
# Note: Codex logged in with a ChatGPT subscription requires HTTPS on chatgpt_base_url;
# use the MCP stdio server below (`codex mcp add maskera -- npx -y @maskera/mcp`) instead.
OPENAI_BASE_URL=http://127.0.0.1:8787/v1 codex

# Connect an HTTP MCP client to the same warm ONNX model & vault
claude mcp add --transport http maskera 'http://127.0.0.1:8787/mcp?no_raw_restore=1'

# Or require browser approval before raw PII ever leaves the vault
claude mcp add --transport http maskera 'http://127.0.0.1:8787/mcp?approval_mode=browser'

# Inspect live redactions and answer pending approvals (originals hidden until toggled)
open http://127.0.0.1:8787/_maskera

# Optional: write local metadata-only audit logs (counts only)
npx -y @maskera/mcp proxy --audit-log ./maskera-audit.jsonl
```

- Routes Anthropic (`/v1/messages`, `/anthropic/*`) and OpenAI (`/v1/chat/completions`, `/v1/responses`, `/openai/*`) automatically, or use `--upstream <url>` for any OpenAI/Anthropic-compatible endpoint (Azure, OpenRouter, LiteLLM).
- Restores placeholders even when split across SSE stream chunks, including JSON `tool_use` / `tool_calls` arguments.
- Fails closed (`502`) if local redaction fails: raw PII is never forwarded upstream.

### Which mode to use

- **Proxy** for text typed straight into the chat and tool results.
- **Streamable HTTP MCP (`/mcp`)** when multiple clients should share one warm ONNX model, one session vault, and browser approvals.
- **MCP stdio server** for local files the agent reads with `maskera_read_file` when no background proxy is running.

### Claude Desktop through the proxy

Claude Desktop can send its chat traffic to an Anthropic-compatible gateway. Point it at the proxy and everything you type in the chat is masked on your machine before it reaches Anthropic. Requests are billed to the API key you enter, not to a Claude plan. Setup reference: [Claude Desktop in-app configuration](https://claude.com/docs/third-party/claude-desktop/in-app-configuration).

1. Start the proxy and keep it running: `npx -y @maskera/mcp proxy`. While it is stopped, Desktop's chat fails instead of sending unmasked text.
2. In Claude Desktop, choose **Help → Troubleshooting → Enable Developer Mode**, then **Developer → Configure Third-Party Inference…**.
3. Under **Connection**, set **Inference provider** to **Gateway**.
4. Fill in **Gateway credentials**:
   - **Credential kind**: **Static API key**
   - **Gateway base URL**: `http://127.0.0.1:8787` (no `/v1`; Desktop adds `/v1/messages` itself)
   - **Gateway API key**: your Anthropic API key
   - **Gateway auth scheme**: **x-api-key**. Anthropic's API takes API keys in this header, and it tells the proxy to route the request to Anthropic. The default **Bearer** is forwarded as-is and Anthropic rejects it.
5. Click **Apply Changes**, then **Save & Restart**.
6. Test with made-up data. Open `http://127.0.0.1:8787/_maskera` and send `Skriv ett kort mejl till provnamn.maskera@example.com och bekräfta mötet.` The inspector shows `[EPOST_1]` going upstream, and Desktop's reply shows the address restored.

To go back to your Claude account, choose the Anthropic sign-in option on the sign-in screen. The gateway settings stay on the device and can be changed in the same window.

## 2. MCP server setup (`install`, stdio, and scoped policies)

Generate or write the configuration for your client directly:

```bash
# Auto-detect installed clients, or target one (claude-code, claude-desktop, codex, cursor, opencode, t3-code, or all)
npx -y @maskera/mcp install
npx -y @maskera/mcp install cursor --root /path/to/workspace --no-raw-restore --with-hook
npx -y @maskera/mcp install claude-code --transport http --no-raw-restore --apply --with-hook --receipt ./maskera-receipt.json
npx -y @maskera/mcp doctor --receipt ./maskera-receipt.json
```

Pass `--apply` to execute `claude mcp add` / `codex mcp add` directly, `--project` to write project-local `.mcp.json` for Claude Code, `--with-hook` to add a `maskera-mcp guard` prompt hook, or `--no-verify` to skip the verification receipt. When a local proxy is running, both `install` and `doctor` also execute a live JSON-RPC `maskera_redact` probe against `/mcp` and verify zero leaked PII.

Or configure stdio manually:

```json
{
  "mcpServers": {
    "maskera": {
      "command": "npx",
      "args": ["-y", "@maskera/mcp", "--root", "/path/to/workspace", "--no-raw-restore"]
    }
  }
}
```

Tools:
- `maskera_list_files`: List files inside allowed workspace roots without reading contents.
- `maskera_search_files`: Search UTF-8, PDF, DOCX, and XLSX files locally and redact every matched line before returning (supports searching by an existing placeholder like `[NAMN_1]`). Text inside images is not searched. PDFs with pages that have little or no text are listed in `possibly_unsearched_pdfs`, since those pages may be scans. Text, PDF, DOCX, and XLSX files it could not read are listed in `unsearched_files` with a reason: `too_large` (over 25 MiB, or 2 MiB for plain text), `password_protected`, `not_utf8`, or `unreadable` (damaged, or not supported, such as a PDF with more than 250 pages). Files that look binary, including text with NUL bytes, are skipped without a notice. `truncated` is also true when folders lie more than six levels down.
- `maskera_read_file`: Read a local UTF-8, PDF, DOCX, XLSX, or image (local OCR) file already redacted, storing the restore map locally under `session_id`.
- `maskera_redact_file` saves only a new local .txt draft after a nonempty check of known values. It returns `verified: false`. Do not share drafts. A scan can miss fragments and previously undetected values.
- `maskera_write_file`: Restore placeholders from `session_id` and write directly to disk without exposing raw PII back to the LLM. Without `session_id` it uses the latest session that knows every placeholder in the text, and refuses when several sessions would restore it differently.
- `maskera_redact`: Redact text locally (`mode: "auto"` or `"rules"`, `profile: "general" | "clinical"`, `custom_terms`).
- `maskera_restore`: Restore placeholders using `session_id` or an explicit map (hidden and blocked under `--no-raw-restore`, or gated under `--approval-mode browser|native`).
- `maskera_list_sessions` / `maskera_clear_session` / `maskera_status`: Inspect session counts, clear memory, or check model and policy status.
- `maskera_resume`: Exposed in `--approval-mode browser` to resume a paused raw-PII export once approved in `http://127.0.0.1:8787/_maskera`.

Your client starts one stdio server per open session. When the model files are already on disk, the server keeps them out of memory until the first call that needs the model. That call takes about a quarter of a second longer on Apple Silicon and more on slower machines, and the model then stays loaded until the server stops. Restart open sessions after upgrading Maskera. If the files are missing, the server downloads and loads the model at start. `maskera_status` reports this in `engine.nerPhase`: `idle` (not loaded yet), `loading`, `ready` or `failed` (reason in `nerError`). The status check does not load the model or test its files. `proxy` and `wrap` still load the model at start.

Built-in MCP `prompts` and `resources`:
- Prompts: `maskera-workflow` (with optional `profile` and `custom_terms`) and `maskera-redact-file`.
- Resources: `maskera://skills/maskera/SKILL.md` (agent operating guide) and `maskera://status`.

## 3. Guard / hook

```bash
# Block prompts or hook JSON containing PII (exits 2 on match, 0 if clean).
# Reuses a running local proxy on 127.0.0.1:8787 when available.
echo '{"prompt":"Ring 070-174 06 58"}' | npx -y @maskera/mcp guard

# Redact any pipe locally (pass --no-proxy to force in-process execution)
cat klient.txt | npx -y @maskera/mcp guard --redact

# Inspect a private draft locally. Binary files are blocked.
npx -y @maskera/mcp redact journal.txt -o journal.draft.txt
# File checks always exit 2, even with no matches. File redaction requires a new .txt output.
npx -y @maskera/mcp guard --file journal.pdf
```

`install --with-hook` writes `npx -y --prefer-offline --no-audit @maskera/mcp guard`. It runs the version npm already has, so prompts are checked even when the npm registry is slow or down. A plain `npx -y @maskera/mcp` start (the stdio server, `proxy`, `wrap`, `doctor`) downloads new versions and the hook then uses them. If you only use the hook, it reminds you for three days in every 30 once its version is that old. `npx -y @maskera/mcp doctor` then updates it if there is a newer one (npm 9.6.7 or later). To speed up an older hook, change `npx -y` at the start of its command to `npx -y --prefer-offline --no-audit`.

## 4. Agent skill (`SKILL.md`)

Install the skill directly in Claude Code, Codex, Cursor, or OpenCode:

```bash
npx skills add joelhagvall/maskera
```

## 5. Fictional details, masking proofs & smuggling defense

Beyond `[NAMN_1]` placeholders, `@maskera/mcp` exports three local modules:

- **Fictional Swedish details (`applySurrogates`):** swaps placeholders for coherent fictional names, emails, and shifted dates (preserving shared surnames, genitive `-s`, and exact day intervals) and restores AI replies locally.
- **Signed C-413/23 masking proofs (`C413ReceiptLedger`, `verifyC413Receipt`, `verifyC413Ledger`):** every request forwarded by `maskera-mcp proxy` that receives a complete upstream response, including an error response, creates an Ed25519-signed, hash-chained proof with no personal data (attached to rotating `--audit-log` JSONL archives with a `<audit-log>.tip.json` chain-tip sidecar, summarizable via `maskera-mcp audit summary --file <audit-log> [--since 24h]`, and readable on loopback at `GET /_maskera/receipts`). Use `maskera-mcp uninstall [client|all]` to remove Maskera entries and guard hooks cleanly.
- **Smuggling defense (`AntiSmugglingGuard`):** catches active `SessionVault` secrets smuggled out via raw text, base64/base64url, hex, URL encoding, delimiter splitting, reversal, ROT13, or split JSON fields.

```bash
# Start the local proxy with signed C-413/23 proofs in the audit log
npx -y @maskera/mcp proxy --port 8787 --audit-log audit.jsonl

# Read and verify the Ed25519 hash chain locally
curl -s http://127.0.0.1:8787/_maskera/receipts | node --input-type=module -e '
import { createPublicKey } from "node:crypto";
import { verifyC413Ledger } from "@maskera/mcp";
const d = JSON.parse(await new Response(process.stdin).text());
console.log(verifyC413Ledger(d.receipts, createPublicKey(d.publicKeyPem), { initialSeq: d.initialSeq, initialPrevHash: d.initialPrevHash }));
'
```

## Options and environment

Query parameters on `/mcp` (`?no_raw_restore=1`, `?read_only=1`, `?approval_mode=browser`) may only tighten server defaults, never weaken them.

- `--rules-only` or `MASKERA_MCP_MODE=rules`: Deterministic rules only without loading the ONNX model.
- `--profile general|clinical`: Built-in precision profile.
- `--custom-term <word>` (repeatable): Extra protected words (client names, codenames, case IDs).
- `--no-raw-restore`, `MASKERA_MCP_NO_RAW_RESTORE=1`, or `?no_raw_restore=1`: Hides and blocks `maskera_restore` and `include_map: true`; agents can still write restored output directly to disk via `maskera_write_file`.
- `--read-only`, `MASKERA_MCP_READ_ONLY=1`, or `?read_only=1`: Hides and blocks `maskera_write_file` and `maskera_clear_session`.
- `--approval-mode automatic|browser|native`, `MASKERA_MCP_APPROVAL_MODE`, or `?approval_mode=browser`: Gates raw PII exports behind browser approval in `/_maskera` or native MCP form elicitation (`elicitation/create`).
- `--ocr` or `MASKERA_OCR=1` enables local recognition of scanned PDF pages for inspection. The proxy refuses binary attachments even with OCR enabled. Supported text attachments follow the same masking rules as chat text. The proxy rejects control characters other than tabs and line endings, including form feeds. Text without detected matches can pass through unchanged. This does not certify that it contains no personal data.
- The proxy refuses nonempty request bodies on routes it cannot inspect, including `/v1/images/generations`. It returns HTTP 415 and records the block without a request URL or a signed receipt.
- `--port <n>` / `--host <addr>` / `--upstream <url>` / `--no-restore`: Proxy options.
- `--root <dir>` (repeatable) or `MASKERA_MCP_ROOTS`: Allowed file roots for MCP file tools (works on both `mcp` and `proxy`).
- `MASKERA_MODEL_PATH` + `MASKERA_MODEL_ID` + `MASKERA_ALLOW_REMOTE_MODELS=0`: Load a local ONNX model directory offline.

Audit evidence and threat model: [AUDIT.md](https://github.com/joelhagvall/maskera/blob/main/packages/mcp/AUDIT.md), [THREAT_MODEL.md](https://github.com/joelhagvall/maskera/blob/main/packages/mcp/THREAT_MODEL.md).
