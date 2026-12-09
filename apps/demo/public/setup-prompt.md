# Set up Maskera locally for this workspace

Help me set up Maskera (`@maskera/mcp` or the `maskera` npm SDK) so Swedish personal data (names, personnummer, addresses, phone numbers, emails, IBAN, org numbers) is masked locally on my device before text reaches an AI model.

## Step 1: Pick the right mode

Ask me (or inspect my current client) which setup fits best:

1. **MCP stdio server (`npx -y @maskera/mcp --root . --no-raw-restore`)**: Best when the agent reads, searches, and writes local Swedish files (UTF-8, PDF, DOCX, XLSX, images) through Maskera tools without sending raw PII into chat.
2. **Hook / shell guard (`npx -y @maskera/mcp guard`)**: Exits `2` on PII (printing label counts only) in hooks or redacts streams with `--redact`. Use `npx -y @maskera/mcp redact <file> -o <out>` to redact files on disk.
3. **Application SDK (`npm install maskera @huggingface/transformers`)**: For browser or Node.js code.

## Step 2: Configure and verify with made-up data

Run the built-in installer or show me the exact command for my client (`claude-code`, `claude-desktop`, `codex`, `cursor`, `opencode`, `t3-code`). It runs a synthetic Swedish PII roundtrip and prints a zero-PII setup receipt (`maskera-setup-receipt/v1`):

```bash
npx -y @maskera/mcp install <client> --root . --no-raw-restore
```

You can also run `doctor` standalone or save the receipt as JSON with `--receipt <file.json>` (or skip verification during install with `--no-verify`):

```bash
npx -y @maskera/mcp doctor --root . --receipt ./maskera-receipt.json
```

## Step 3: Safe MCP file workflow

When Maskera MCP tools are active:

- Use `maskera_list_files` and `maskera_search_files` instead of raw `grep`/`rg` on sensitive Swedish folders.
- Read files with `maskera_read_file` and reuse one `session_id` across related files.
- Pass `profile: "clinical"` for Swedish healthcare notes and `custom_terms` for client codenames or case IDs.
- Write finished drafts directly to disk with `maskera_write_file` so placeholders are restored locally without echoing raw PII into chat.
- Call `maskera_clear_session` when done.
- Read the bundled skill resource `maskera://skills/maskera/SKILL.md` (or prompt `maskera-workflow`) if you need the full reference.

## Docs

- Documentation: https://maskera.dev/docs (English: https://maskera.dev/en/docs)
- `@maskera/mcp` reference: https://maskera.dev/en/docs#mcp
- Client guides: https://maskera.dev/en/docs#klienter
- SDK and self-hosting: https://maskera.dev/en/docs#sdk
- Full agent index: https://maskera.dev/llms.txt
