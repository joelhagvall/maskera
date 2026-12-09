export const MASKERA_SKILL_URI = "maskera://skills/maskera/SKILL.md"
export const MASKERA_STATUS_URI = "maskera://status"

/**
 * Bundled Maskera agent workflow skill served directly over MCP resources and
 * prompts so connected clients get the full operating guide without a separate
 * skill install step. Kept in sync with `skills/maskera/SKILL.md` by unit test.
 */
export const MASKERA_SKILL_MARKDOWN = `---
name: maskera
description: Redact Swedish personal data (names, personnummer, addresses, phones, emails, IBAN, org numbers) locally before text or files reach an AI model, and restore answers locally. Use when working with Swedish client files, HR/CVs, legal or municipal cases, healthcare notes, support transcripts, or when setting up @maskera/mcp (stdio MCP server, guard, redact) or the maskera npm SDK.
---

# Maskera: local Swedish PII redaction

Maskera runs 100% locally on-device using deterministic Swedish rules plus the Swedish ONNX NER model (\`joelhagvall/maskera-sv-ner\`). Raw PII and restore maps stay local so cloud LLMs only see placeholders such as \`[NAMN_1]\` and \`[PERSONNUMMER_1]\`.

## Choose the right mode

Before sending real personal data, verify the local setup with \`npx -y @maskera/mcp doctor\`.

1. **Working with sensitive local Swedish files (MCP stdio server):**
   Auto-detect or install automatically with \`npx -y @maskera/mcp install [client|all]\` (\`claude-code\`, \`claude-desktop\`, \`codex\`, \`cursor\`, \`opencode\`, \`t3-code\`; pass \`--apply\` to run \`claude\`/\`codex mcp add\`, \`--with-hook\` to install a \`guard\` hook). It verifies local Swedish PII masking automatically and prints a zero-PII setup receipt (\`--receipt <file.json>\` to save it, \`--no-verify\` to skip). Or configure manually:
   - Claude Code / Cursor (\`mcpServers\`):
     \`\`\`json
     {
       "mcpServers": {
         "maskera": {
           "command": "npx",
           "args": ["-y", "@maskera/mcp", "--root", "/path/to/workspace", "--no-raw-restore"]
         }
       }
     }
     \`\`\`
   - Codex CLI:
     \`\`\`bash
     codex mcp add maskera -- npx -y @maskera/mcp --root /path/to/workspace --no-raw-restore
     \`\`\`
   - OpenCode v2:
     \`\`\`bash
     opencode mcp add maskera -- npx -y @maskera/mcp --root /path/to/workspace --no-raw-restore
     \`\`\`
   Workflow rules when the Maskera MCP tools are available:
   - List and search sensitive Swedish directories with \`maskera_list_files\` and \`maskera_search_files\` instead of raw \`grep\`/\`rg\` so matched lines are redacted before entering context.
   - Read sensitive Swedish files with \`maskera_read_file\` instead of raw file-reading tools. Reuse one \`session_id\` across related files so \`[NAMN_1]\` stays consistent.
   - Pass \`custom_terms\` for client codenames, project names or case references not covered by built-in rules.
   - Pass \`profile: "clinical"\` for Swedish medical or care notes so diagnoses, doses and measurements stay intact while personal data is masked.
   - Write finished drafts directly to disk with \`maskera_write_file\` so placeholders are restored locally without echoing raw PII back into the conversation.
   - Use \`--no-raw-restore\` (or \`--approval-mode native\`) when the agent should never pull raw PII back into chat via \`maskera_restore\` or \`include_map: true\`.
   - Clear the in-memory restore map with \`maskera_clear_session\` once the task is done.

2. **Hooks, Unix pipes, and local file redaction (\`guard\` / \`redact\`):**
   \`\`\`bash
   # Block prompts or JSON hook payloads containing PII (exits 2, prints counts only):
   npx -y @maskera/mcp guard
   # Redact text locally in a pipeline:
   cat input.txt | npx -y @maskera/mcp guard --redact
   # Redact a local PDF, DOCX, XLSX, image, or text file on disk:
   npx -y @maskera/mcp redact journal.pdf -o journal.masked.pdf
   \`\`\`

3. **Embedding in application code (browser or Node 18+):**
   \`\`\`bash
   npm install maskera @huggingface/transformers
   \`\`\`
   Reuse one \`createNerRecognizer()\` instance across calls and run \`await redactWithNer(text, { recognizer })\` (or \`redact(text)\` from \`@maskera/core\` for zero-dependency structured rules only).

## Boundaries

- A skill guides agent behaviour; for stronger enforcement, restrict file access to \`maskera-mcp\` with \`--no-raw-restore\` and attach a \`maskera-mcp guard\` prompt hook.
- Automated masking reduces exposure risk but is not a zero-leak guarantee. Never log restore maps or write them next to redacted outputs.
- Reference docs and machine-readable details: \`https://maskera.dev/docs\` and \`https://maskera.dev/llms.txt\`.
`

export interface McpPromptDefinition {
  name: string
  description: string
  arguments?: Array<{
    name: string
    description: string
    required?: boolean
  }>
}

export const MASKERA_PROMPTS: readonly McpPromptDefinition[] = [
  {
    name: "maskera-workflow",
    description:
      "Operating guide for working safely with Swedish personal data using Maskera MCP tools without leaking raw PII into the conversation.",
    arguments: [
      {
        name: "profile",
        description: 'Optional precision profile: "general" (default) or "clinical".',
        required: false,
      },
      {
        name: "custom_terms",
        description: "Optional comma-separated extra protected terms (client names, case IDs).",
        required: false,
      },
    ],
  },
  {
    name: "maskera-redact-file",
    description:
      "Step-by-step instructions to read a sensitive Swedish local file through Maskera, draft an edited result with placeholders, and restore it directly to disk.",
    arguments: [
      {
        name: "path",
        description: "Relative or workspace path to the sensitive UTF-8 file.",
        required: true,
      },
      {
        name: "output_path",
        description: "Optional destination path for maskera_write_file.",
        required: false,
      },
    ],
  },
]

export function renderMaskeraPrompt(
  name: string,
  args: Record<string, unknown>,
): {
  description: string
  messages: Array<{ role: "user"; content: { type: "text"; text: string } }>
} | null {
  if (name === "maskera-workflow") {
    const profile = args.profile === "clinical" ? "clinical" : "general"
    const customTerms =
      typeof args.custom_terms === "string" && args.custom_terms.trim()
        ? args.custom_terms.trim()
        : null
    const extraLines = [
      `Active profile: "${profile}".`,
      ...(customTerms
        ? [
            `Pass custom_terms: [${customTerms
              .split(",")
              .map((s) => JSON.stringify(s.trim()))
              .filter((s) => s !== '""')
              .join(", ")}].`,
          ]
        : []),
    ]
    return {
      description: "Safe Swedish PII workflow with Maskera MCP",
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `${extraLines.join("\n")}\n\n${MASKERA_SKILL_MARKDOWN}`,
          },
        },
      ],
    }
  }

  if (name === "maskera-redact-file") {
    const filePath = typeof args.path === "string" && args.path.trim() ? args.path.trim() : "<path>"
    const outputPath =
      typeof args.output_path === "string" && args.output_path.trim()
        ? args.output_path.trim()
        : "<output_path>"
    return {
      description: "Redacted file read, edit, and local restore workflow",
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `1. Read "${filePath}" using maskera_read_file (never raw shell or raw file tools) and note the returned session_id.`,
              "2. Keep all placeholders such as [NAMN_1] and [PERSONNUMMER_1] intact while drafting your edit or summary.",
              `3. Write the finished result to "${outputPath}" using maskera_write_file with the same session_id so placeholders are restored directly on disk without exposing raw PII in chat.`,
              "4. Call maskera_clear_session with that session_id once finished.",
            ].join("\n"),
          },
        },
      ],
    }
  }

  return null
}
