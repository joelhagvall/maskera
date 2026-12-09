import { resolve } from "node:path"
import { REAL_CLI_CLIENTS, REAL_CLI_CLIENTS_CHECK_ID } from "../gates.mjs"
import { createSuiteCollector, pkgRoot, runProcess } from "../lib/harness.mjs"

export async function runClientsAudit({ live = false, maxUsd } = {}) {
  const suite = createSuiteCollector("clients")
  const availableCliClients = []

  for (const bin of REAL_CLI_CLIENTS) {
    const probe = await runProcess("which", [bin])
    if (probe.code === 0) availableCliClients.push(bin)
  }

  await suite.check(
    REAL_CLI_CLIENTS_CHECK_ID,
    "Runs scripts/e2e-harnesses.mjs across supported AI client integrations",
    async () => {
      const args = [resolve(pkgRoot, "scripts/e2e-harnesses.mjs")]
      if (live) {
        args.push("--live")
        if (maxUsd !== undefined) args.push("--max-usd", String(maxUsd))
      }
      const run = await runProcess(process.execPath, args, { cwd: pkgRoot, timeoutMs: 120_000 })
      if (run.code !== 0) {
        throw new Error(`e2e-harnesses failed (${run.code}): ${run.stderr || run.stdout}`)
      }
      return run.stdout.trim() || "ok"
    },
  )

  return suite.finish({ availableCliClients })
}
