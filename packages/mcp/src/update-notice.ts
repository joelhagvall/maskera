declare const __MASKERA_MCP_COMMITTED_AT__: string | undefined

const MAX_AGE_DAYS = 30
/** The newest version can be older than that, so the notice stops by itself and returns later. */
const NOTICE_DAYS = 3
const PROMPT_EVENT = /"hook_event_name"\s*:\s*"(?:UserPromptSubmit|beforeSubmitPrompt)"/

/**
 * What a prompt hook should tell its user about updates, or undefined. Looks only at how
 * npx was started and how old this build is: no network, files or processes.
 */
export function updateNotice(
  payload: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  now = Date.now(),
  moduleUrl = import.meta.url,
  committedAt = typeof __MASKERA_MCP_COMMITTED_AT__ === "string"
    ? __MASKERA_MCP_COMMITTED_AT__
    : "",
): string | undefined {
  if (!moduleUrl.includes("/_npx/") || !PROMPT_EVENT.test(payload)) return undefined
  if (env.npm_config_offline === "true") return undefined
  if (env.npm_config_prefer_offline !== "true") {
    // An edit and not `install`, which would also write the MCP entry again without its flags.
    return "This Maskera hook waits for the npm registry on every prompt and lets prompts through when npm is down. Start its command with: npx -y --prefer-offline --no-audit"
  }
  // With --prefer-offline the hook never learns about new versions.
  const ageDays = Math.floor((now - Date.parse(committedAt)) / 86_400_000)
  return ageDays >= MAX_AGE_DAYS && ageDays % MAX_AGE_DAYS < NOTICE_DAYS
    ? `This Maskera version is at least ${MAX_AGE_DAYS} days old. Check for a newer one: npx -y @maskera/mcp doctor`
    : undefined
}
