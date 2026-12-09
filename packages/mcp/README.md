# @maskera/mcp

Local Swedish PII redaction for AI agents and CLI workflows:

1. **`maskera-mcp`**: stdio MCP server for redacting and restoring local UTF-8, PDF, DOCX, XLSX, and image files without exposing raw PII to the LLM.
2. **`maskera-mcp redact` / `guard`**: redact local files on disk (burning PDF pixels and stripping metadata/hyperlinks) or block/redact PII in hooks and Unix pipelines.
3. **`maskera-mcp install` / `doctor`**: configure supported clients, run a synthetic Swedish PII check, and print a zero-PII setup receipt.

Redaction runs locally using `maskera` (deterministic Swedish rules + `joelhagvall/maskera-sv-ner`, ~100 MB in default `q8` on Node, ~68 MB in `q4`).

## 1. MCP server setup (`install`, stdio, and scoped policies)

Generate or write the configuration for your client directly:

```bash
# Auto-detect installed clients, or target one (claude-code, claude-desktop, codex, cursor, opencode, t3-code, or all)
npx -y @maskera/mcp install
npx -y @maskera/mcp install cursor --root /path/to/workspace --no-raw-restore --with-hook
npx -y @maskera/mcp install claude-code --no-raw-restore --apply --with-hook --receipt ./maskera-receipt.json
npx -y @maskera/mcp doctor --receipt ./maskera-receipt.json
```

Pass `--apply` to execute `claude mcp add` / `codex mcp add` directly, `--project` to write project-local `.mcp.json` for Claude Code, `--with-hook` to add a `maskera-mcp guard` prompt hook, or `--no-verify` to skip the verification receipt.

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
- `maskera_search_files`: Search UTF-8, PDF, DOCX, and XLSX files locally and redact every matched line before returning (supports searching by an existing placeholder like `[NAMN_1]`).
- `maskera_read_file`: Read a local UTF-8, PDF, DOCX, XLSX, or image (local OCR) file already redacted, storing the restore map locally under `session_id`.
- `maskera_redact_file`: Produce a redacted copy of a local PDF (burned pixels + stripped metadata), DOCX, XLSX, PNG/JPEG/WebP/GIF/BMP image, or text file on disk without exposing raw PII to the LLM.
- `maskera_write_file`: Restore placeholders from `session_id` and write directly to disk without exposing raw PII back to the LLM. Without `session_id` it uses the latest session that knows every placeholder in the text, and refuses when several sessions would restore it differently.
- `maskera_redact`: Redact text locally (`mode: "auto"` or `"rules"`, `profile: "general" | "clinical"`, `custom_terms`).
- `maskera_restore`: Restore placeholders using `session_id` or an explicit map (hidden and blocked under `--no-raw-restore`, or gated under `--approval-mode native`).
- `maskera_list_sessions` / `maskera_clear_session` / `maskera_status`: Inspect counts (never raw PII), clear memory, or check model and policy status.

Built-in MCP `prompts` and `resources`:
- Prompts: `maskera-workflow` (with optional `profile` and `custom_terms`) and `maskera-redact-file`.
- Resources: `maskera://skills/maskera/SKILL.md` (agent operating guide) and `maskera://status`.

## 2. Guard, hooks, and file redaction

```bash
# Block prompts or hook JSON containing PII (exits 2 on match, 0 if clean)
echo '{"prompt":"Ring 070-174 06 58"}' | npx -y @maskera/mcp guard

# Redact any pipe locally
cat klient.txt | npx -y @maskera/mcp guard --redact

# Redact a local PDF, DOCX, XLSX, image, or text file on disk (burns PDF pixels + scrubs metadata)
npx -y @maskera/mcp redact journal.pdf -o journal.masked.pdf
npx -y @maskera/mcp guard --file journal.pdf
```

## 3. Agent skill (`SKILL.md`)

Install the skill directly in Claude Code, Codex, Cursor, or OpenCode:

```bash
npx skills add joelhagvall/maskera
```

## Options and environment

- `--rules-only` or `MASKERA_MCP_MODE=rules`: Deterministic rules only without loading the ONNX model.
- `--profile general|clinical`: Built-in precision profile.
- `--custom-term <word>` (repeatable): Extra protected words (client names, codenames, case IDs).
- `--no-raw-restore` or `MASKERA_MCP_NO_RAW_RESTORE=1`: Hides and blocks `maskera_restore` and `include_map: true`; agents can still write restored output directly to disk via `maskera_write_file`.
- `--read-only` or `MASKERA_MCP_READ_ONLY=1`: Hides and blocks `maskera_write_file` and `maskera_clear_session`.
- `--approval-mode automatic|native` or `MASKERA_MCP_APPROVAL_MODE`: Gates raw PII exports behind native MCP form elicitation (`elicitation/create`).
- `--ocr` or `MASKERA_OCR=1`: Local Tesseract OCR for scanned image-only PDF pages (blocked otherwise). Image files passed to `maskera_read_file`, `maskera_redact_file`, and `redact` are always OCR'd locally; tools also accept `ocr: true` per call.
- `--root <dir>` (repeatable) or `MASKERA_MCP_ROOTS`: Allowed file roots for MCP file tools.
- `MASKERA_MODEL_PATH` + `MASKERA_MODEL_ID` + `MASKERA_ALLOW_REMOTE_MODELS=0`: Load a local ONNX model directory offline.

Audit evidence and threat model: [AUDIT.md](https://github.com/joelhagvall/maskera/blob/main/packages/mcp/AUDIT.md), [THREAT_MODEL.md](https://github.com/joelhagvall/maskera/blob/main/packages/mcp/THREAT_MODEL.md).
