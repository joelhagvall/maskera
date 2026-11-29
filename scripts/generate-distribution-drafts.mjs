#!/usr/bin/env node
/**
 * Generates ready-to-review Maskera distribution drafts (Swedish LinkedIn post,
 * English developer post, and directory/catalog sync checklist) strictly from
 * the repository's canonical machine-readable sources:
 * - docs/product-contract.json
 * - docs/benchmark-release.json
 * - docs/benchmark-independent-v22.json
 * - packages/mcp/audit-results.json
 *
 * Output goes to .tmp/distribution-drafts/ (gitignored) so drafts never drift
 * from live metrics or product pricing. Run: pnpm distribution:drafts
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))

function fmtSv(pct) {
  return `${pct.toFixed(1).replace(".", ",")} %`
}

function fmtEn(pct) {
  return `${pct.toFixed(1)}%`
}

export function loadDistributionInputs(root = ROOT) {
  const load = (relPath) => JSON.parse(readFileSync(join(root, relPath), "utf8"))
  return {
    contract: load("docs/product-contract.json"),
    release: load("docs/benchmark-release.json"),
    independent: load("docs/benchmark-independent-v22.json"),
    audit: load("packages/mcp/audit-results.json"),
  }
}

export function buildLinkedInSvDraft({ contract, release, independent, audit }) {
  const m = independent.summary.maskera
  const presidio = independent.summary.presidio
  const swedishPii = independent.summary["swedish-pii"]
  const sizeMb = Math.round(release.artifact.bytes / 1e6)
  const teamPrice = contract.plans.team.priceSekMonthly
  const teamMin = contract.plans.team.minSeats
  const proPrice = contract.plans.pro.priceSekMonthly
  const freeLimit = contract.plans.free.monthlyAiLimit
  const gatesPass = audit.releaseGates.summary.pass
  const gatesTotal = audit.releaseGates.summary.total

  return [
    "# LinkedIn-utkast (svenska)",
    "",
    `Genererat från modell ${release.artifact.model} (${sizeMb} MB lokal ONNX) och @maskera/mcp ${contract.packages.mcp}.`,
    "",
    "```text",
    "Många svenska team använder ChatGPT och Claude varje dag, men fastnar så fort ett mejl, CV eller kundärende innehåller namn, personnummer eller adresser.",
    "",
    `Jag bygger Maskera (${contract.sites.public}), ett svenskt integritetslager som kör helt lokalt på din enhet (webbläsartillägg, MCP-server för AI-agenter och npm-paket). Originaltexten lämnar aldrig datorn.`,
    "",
    `Nya oberoende mätningar mot externa svenska korpusar (${release.artifact.model}, ${sizeMb} MB):`,
    `- Namn i löptext: ${fmtSv(m.names.maskedPct)} (Microsoft Presidio: ${fmtSv(presidio.names.maskedPct)}, swedish-pii: ${fmtSv(swedishPii.names.maskedPct)})`,
    `- Namn med gemener: ${fmtSv(m.namesLowercase.maskedPct)} (Presidio: ${fmtSv(presidio.namesLowercase.maskedPct)}, swedish-pii: ${fmtSv(swedishPii.namesLowercase.maskedPct)})`,
    `- Adresser: ${fmtSv(m.addresses.maskedPct)} (Presidio: ${fmtSv(presidio.addresses.maskedPct)})`,
    `- Säkerhetsgranskning av @maskera/mcp ${contract.packages.mcp}: ${gatesPass}/${gatesTotal} gates godkända, 0 läckta canaries`,
    "",
    `Webbläsartillägget har en gratisnivå (${freeLimit} AI-maskeringar/mån), Pro (${proPrice} kr/mån inkl. moms) och Team (${teamPrice} kr/användare/mån exkl. moms, minst ${teamMin} användare) med Intune/Jamf-utrullning och delad ordlista.`,
    "",
    `Behöver ert IT-team eller dataskyddsombud ett kort underlag? Det ligger redo att skriva ut på ${contract.sites.public}/sakerhet#dpo`,
    "",
    `Testa direkt i webbläsaren: ${contract.sites.public}`,
    "```",
    "",
  ].join("\n")
}

export function buildDeveloperEnDraft({ contract, release, independent, audit }) {
  const m = independent.summary.maskera
  const presidio = independent.summary.presidio
  const sizeMb = Math.round(release.artifact.bytes / 1e6)
  const gatesPass = audit.releaseGates.summary.pass
  const gatesTotal = audit.releaseGates.summary.total
  const revisionShort = release.artifact.revision.slice(0, 12)

  return [
    "# Developer channel draft (English: HN / Reddit / GitHub release)",
    "",
    `Generated from ${release.artifact.model} (${revisionShort}) and @maskera/mcp ${contract.packages.mcp}.`,
    "",
    "```text",
    `Maskera: local Swedish PII redaction (${sizeMb} MB ONNX) for browsers, AI agents (MCP) and Node/TS`,
    "",
    "I built Maskera so Swedish text with names, personal identity numbers (personnummer), addresses and bank details can be redacted locally before hitting an LLM, and restored locally on the way back. Zero text leaves the device.",
    "",
    `What is live now (maskera ${contract.packages.maskera}, @maskera/core ${contract.packages.core}, @maskera/mcp ${contract.packages.mcp}):`,
    `- Local ${sizeMb} MB quantized Swedish NER model (${release.artifact.hubRepo} @ ${revisionShort}), SHA-256 verified before loading`,
    `- Independent external Swedish benchmarks: ${fmtEn(m.names.maskedPct)} names (${fmtEn(m.namesLowercase.maskedPct)} lowercase), ${fmtEn(m.addresses.maskedPct)} addresses, ${fmtEn(m.places.maskedPct)} places, ${fmtEn(m.overMasking.pct)} over-masking (vs Microsoft Presidio: ${fmtEn(presidio.names.maskedPct)} names, ${fmtEn(presidio.addresses.maskedPct)} addresses)`,
    `- @maskera/mcp (${contract.packages.mcp}) runs as a local stdio MCP server or transparent HTTP proxy for Claude Code, Codex and OpenCode: ${gatesPass}/${gatesTotal} audit gates passing, 0 canary leaks`,
    "",
    "Try it locally:",
    "  npx -y @maskera/mcp guard --redact",
    "  npm install maskera",
    "",
    `Live local browser demo and reproducible benchmarks: ${contract.sites.public}/en`,
    `IT & DPO brief: ${contract.sites.public}/en/security#dpo`,
    "Repo (MIT): https://github.com/joelhagvall/maskera",
    "```",
    "",
  ].join("\n")
}

export function buildCatalogChecklist({ contract, release }) {
  const revisionShort = release.artifact.revision.slice(0, 12)
  return [
    "# Maskera distribution and catalog sync checklist",
    "",
    "Current canonical versions from `docs/product-contract.json` and `docs/benchmark-release.json`:",
    "",
    `- \`maskera\`: ${contract.packages.maskera}`,
    `- \`@maskera/core\`: ${contract.packages.core}`,
    `- \`@maskera/mcp\`: ${contract.packages.mcp}`,
    `- Model: \`${release.artifact.model}\` (\`${release.artifact.hubRepo}\` @ \`${revisionShort}\`)`,
    `- Plans: Free (${contract.plans.free.monthlyAiLimit} AI/mo), Pro (SEK ${contract.plans.pro.priceSekMonthly}/mo incl. VAT, ${contract.plans.pro.trialDays}d trial), Team (SEK ${contract.plans.team.priceSekMonthly}/user/mo excl. VAT, min ${contract.plans.team.minSeats} seats)`,
    "",
    "## Package and model registries",
    `- [ ] npm (\`maskera@${contract.packages.maskera}\`, \`@maskera/core@${contract.packages.core}\`, \`@maskera/mcp@${contract.packages.mcp}\`) matches repo README and live check (\`pnpm check:benchmarks:live\`)`,
    `- [ ] Hugging Face model card (\`${release.artifact.hubRepo}\`) synced at revision \`${revisionShort}\``,
    "",
    "## MCP directories (high-intent developer discovery)",
    "- [ ] Official MCP Registry / modelcontextprotocol servers list (`@maskera/mcp`)",
    "- [ ] Smithery (`smithery.ai`) listing for `@maskera/mcp`",
    "- [ ] Glama (`glama.ai/mcp/servers`) listing for `@maskera/mcp`",
    "- [ ] `punkpeye/awesome-mcp-servers` PR with `@maskera/mcp` (Security / Privacy)",
    "",
    "## Browser extension stores",
    "- [ ] Chrome Web Store listing synced from `maskera-extension/scripts/store/listing.ts`",
    "- [ ] Firefox Add-ons (AMO) listing synced",
    "- [ ] Microsoft Edge Add-ons listing synced",
    "",
    "## Conversion assets on maskera.dev",
    `- [ ] Industry examples verified by \`pnpm check:claims\` (${contract.sites.public}/branscher)`,
    `- [ ] Printable IT & DPO brief live (${contract.sites.public}/sakerhet#dpo)`,
    `- [ ] Customer portal checkout and offline licences live (${contract.sites.portal})`,
    "",
  ].join("\n")
}

export function generateDistributionDrafts({ root = ROOT, outDir } = {}) {
  const inputs = loadDistributionInputs(root)
  const files = {
    "linkedin-sv.md": buildLinkedInSvDraft(inputs),
    "developer-en.md": buildDeveloperEnDraft(inputs),
    "catalog-checklist.md": buildCatalogChecklist(inputs),
  }
  const targetDir = outDir ?? join(root, ".tmp", "distribution-drafts")
  mkdirSync(targetDir, { recursive: true })
  const written = []
  for (const [name, content] of Object.entries(files)) {
    const filePath = join(targetDir, name)
    writeFileSync(filePath, content, "utf8")
    written.push(filePath)
  }
  return { files, written }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const outIdx = process.argv.indexOf("--out")
  const outDir = outIdx >= 0 ? process.argv[outIdx + 1] : undefined
  const { written } = generateDistributionDrafts({ outDir })
  for (const filePath of written) {
    console.log(`wrote ${filePath}`)
  }
}
