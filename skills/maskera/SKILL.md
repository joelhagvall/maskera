---
name: maskera
description: Redact Swedish personal data (names, personnummer, addresses, phones, emails, IBAN, org numbers) locally before text or files reach an AI model, and restore answers locally. Use when working with Swedish client files, HR/CVs, legal or municipal cases, healthcare notes, support transcripts, or when setting up @maskera/mcp (stdio MCP server, guard, redact) or the maskera npm SDK.
---

# Maskera: local Swedish PII redaction

Maskera runs 100% locally on-device using deterministic Swedish rules plus the Swedish ONNX NER model (`joelhagvall/maskera-sv-ner`). Raw PII and restore maps stay local so cloud LLMs only see placeholders such as `[NAMN_1]` and `[PERSONNUMMER_1]`.

## Choose the right mode

Before sending real personal data, verify the local setup with `npx -y @maskera/mcp doctor`.

1. **Working with sensitive local Swedish files (MCP stdio server):**
   Auto-detect or install automatically with `npx -y @maskera/mcp install [client|all]` (`claude-code`, `claude-desktop`, `codex`, `cursor`, `opencode`, `t3-code`; pass `--apply` to run `claude`/`codex mcp add`, `--with-hook` to install a `guard` hook). It verifies local Swedish PII masking automatically and prints a zero-PII setup receipt (`--receipt <file.json>` to save it, `--no-verify` to skip). Or configure manually:
   - Claude Code / Cursor (`mcpServers`):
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
   - Codex CLI:
     ```bash
     codex mcp add maskera -- npx -y @maskera/mcp --root /path/to/workspace --no-raw-restore
     ```
   - OpenCode v2:
     ```bash
     opencode mcp add maskera -- npx -y @maskera/mcp --root /path/to/workspace --no-raw-restore
     ```
   Workflow rules when the Maskera MCP tools are available:
   - List and search sensitive Swedish directories with `maskera_list_files` and `maskera_search_files` instead of raw `grep`/`rg` so matched lines are redacted before entering context.
   - Read sensitive Swedish files with `maskera_read_file` instead of raw file-reading tools. Reuse one `session_id` across related files so `[NAMN_1]` stays consistent.
   - Pass `custom_terms` for client codenames, project names or case references not covered by built-in rules.
   - Pass `profile: "clinical"` for Swedish medical or care notes so diagnoses, doses and measurements stay intact while personal data is masked.
   - Write finished drafts directly to disk with `maskera_write_file` so placeholders are restored locally without echoing raw PII back into the conversation.
   - Use `--no-raw-restore` (or `--approval-mode native`) when the agent should never pull raw PII back into chat via `maskera_restore` or `include_map: true`.
   - Clear the in-memory restore map with `maskera_clear_session` once the task is done.

2. **Hooks, Unix pipes, and local file redaction (`guard` / `redact`):**
   ```bash
   # Block prompts or JSON hook payloads containing PII (exits 2, prints counts only):
   npx -y @maskera/mcp guard
   # Redact text locally in a pipeline:
   cat input.txt | npx -y @maskera/mcp guard --redact
   # Redact a local PDF, DOCX, XLSX, image, or text file on disk:
   npx -y @maskera/mcp redact journal.pdf -o journal.masked.pdf
   ```

3. **Embedding in application code (browser or Node 18+):**
   ```bash
   npm install maskera @huggingface/transformers
   ```
   Reuse one `createNerRecognizer()` instance across calls and run `await redactWithNer(text, { recognizer })` (or `redact(text)` from `@maskera/core` for zero-dependency structured rules only).

## Boundaries

- A skill guides agent behaviour; for stronger enforcement, restrict file access to `maskera-mcp` with `--no-raw-restore` and attach a `maskera-mcp guard` prompt hook.
- Automated masking reduces exposure risk but is not a zero-leak guarantee. Never log restore maps or write them next to redacted outputs.
- Reference docs and machine-readable details: `https://maskera.dev/docs` and `https://maskera.dev/llms.txt`.
