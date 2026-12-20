#!/usr/bin/env node
/**
 * Reject routable or potentially real structured identifiers in repository
 * fixtures, examples and documentation (tracked and unignored new files).
 *
 * The allowlist is intentionally small and source-backed. Add a value only
 * when its owner publishes it for testing/documentation; "made up", Luhn-valid
 * or absent from a public lookup is not enough.
 */
import { execFileSync } from "node:child_process"
import { readFileSync, statSync } from "node:fs"

const repoFiles = execFileSync(
  "git",
  ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
  { encoding: "utf8" },
)
  .split("\0")
  .filter(Boolean)

// Explicit extra paths let privacy-sensitive, gitignored evaluation drafts
// use the exact same source-backed identifier policy before they are frozen.
// Keep diagnostics value-free: these files may still contain rejected data.
for (const extraFile of process.argv.slice(2)) {
  if (!repoFiles.includes(extraFile)) repoFiles.push(extraFile)
}

// This benchmark explainer is intentionally gitignored but is a standing
// local snapshot carrier in the repository instructions. Audit it whenever it
// exists so the local checkout cannot silently retain an unsafe example.
try {
  statSync("docs/FORSTA_MODELLEN.md")
  repoFiles.push("docs/FORSTA_MODELLEN.md")
} catch {
  // Optional in a fresh checkout.
}

const SKIP_PREFIXES = ["apps/demo/public/models/", "apps/demo/reports/", "training/data/"]
// browserLogos.ts holds vendored simple-icons SVG path data, whose decimal
// coordinates read as IP addresses and postnummer; it holds no text.
const SKIP_FILES = new Set([
  "pnpm-lock.yaml",
  "apps/demo/public/whitepaper.pdf",
  "apps/demo/src/browserLogos.ts",
])

// Skatteverket open test-person datasets. Ten-digit forms are accepted by
// matching the suffix of the corresponding twelve-digit value.
// https://www.skatteverket.se/omoss/digitalasamarbeten/omvaraoppnadata/testpersonnummersomoppendata.4.5b35a6251761e6914202df9.html
const TEST_PERSONNUMMER = new Set([
  "190001019801",
  "196408233234",
  "197811012397",
  "198506012387",
  "198506232381",
  "199001012385",
  "199912012391",
  "200203012398",
])
const TEST_SAMORDNINGSNUMMER = new Set(["196403722397", "197001782395"])

// Skatteverket's Navet test certificate identifies the fictitious "Kommun A"
// as 162021004748 (the 16 prefix + organisationsnummer 2021004748).
// https://www7.skatteverket.se/portal-wapi/open/apier-och-oppna-data/utvecklarportalen/v1/getFile/tjanstebeskrivning-folkbokforingsuppgifter-for-offentliga-aktorer-v3/pdf/1.0.3/tjanstebeskrivning-folkbokforingsuppgift-offentliga-aktorer-v3.pdf
const TEST_ORGANISATIONSNUMMER = new Set(["2021004748"])

// The repository owner's own company identity, published in the Bolagsverket
// register (Hägvall Labs AB, https://www.allabolag.se/foretag/hägvall-labs-ab/stockholm/-/2KJP9VYI0000).
// Operational like OPERATIONAL_EMAILS, not fixture data.
const OPERATIONAL_ORGANISATIONSNUMMER = new Set(["5595980110"])

// PTS reserves these ranges for fictional use.
// https://pts.se/internet-och-telefoni/telefonnummer-och-adressering/telefonnummer-till-bocker-och-filmer/
const FICTIONAL_PHONE_RANGES = [
  ["0701740605", "0701740699"],
  ["0313900600", "0313900699"],
  ["0406280400", "0406280499"],
  ["0846500400", "0846500499"],
  ["0980319200", "0980319299"],
]

// Published test/example data from the identifier owners.
// https://www.bankgirot.se/kundservice/exempelfiler/
// https://www.bankgirot.se/globalassets/dokument/exempelfiler/bankgiro-link/bankgirolink_lon_ki_exempelfil_sv.txt
// https://www.nordea.se/foretag/produkter/betala/total-in-bas.html
// https://www.nordea.se/Images/154-16337/PG_TESTFIL_TL1_med_refsok.txt
// https://www.swedbank.se/foretag/betala-och-ta-betalt/betala/fakturahantering/betala-via-fil/mig.html
// https://docs.stripe.com/testing
const TEST_IBANS = new Set(["SE4280000890119146168423"]) // Swedbank Validex test account
const TEST_BANKGIRO = new Set(["9912346", "09912346"]) // Bankgirot test value + fixed-width padding
// Bankgiro Link Leverantörsbetalningar test file; the containing page states
// explicitly that its bankgiro and account numbers are non-authentic test data.
// https://www.bankgirot.se/globalassets/dokument/exempelfiler/bankgiro-link/bankgirolink_leverantorsbetalning_lb_exempelfil_sv.txt
const ACCOUNT_PATTERN =
  /\b(?:bankkontonummer|bankkonto|kontonummer|kontonr|utbetalningskonto|konto)(?:\s+nr\.?)?(?:\s+(?:är|hos|på|i)){0,2}(?:(?:\s*[:#-]\s*|\s+)\(?(?:SEB|Swedbank|Handelsbanken|Nordea|Länsförsäkringar(?:\s+Bank)?|Skandiabanken|Skandia|Danske\s+Bank|SBAB|ICA\s+Banken|Avanza|Nordnet|Sparbanken)\)?)?(?:\s*[:#-]\s*|\s+)((?:\d(?:[ \t]|[-.,/][ \t]?)?){6,19}\d)\b/giu
const TEST_BANK_ACCOUNTS = new Set(["3300003232323232"])
const TEST_PLUSGIRO = new Set(["9201005"]) // Nordea Total IN test file
const TEST_CARDS = new Set(["4242424242424242"]) // Stripe test card

// PostNord uses 123 45 Staden in its public addressing guide.
// https://www.postnord.se/siteassets/-pdf/ovrigt/skicka-ratt-med-postnord-20260126.pdf
const TEST_POSTNUMMER = new Set(["12345"])

// Real operational contact details are allowed explicitly. Every other email
// literal must use an IANA-reserved example domain or the reserved .test TLD.
const OPERATIONAL_EMAILS = new Set(["hej@maskera.dev"])

// User-facing examples, task-evaluation corpora and unit fixtures use
// conspicuously synthetic street markers. Public place names can still be LOC
// vocabulary, but no ordinary street/number pair is accepted.
const SYNTHETIC_ADDRESS_MARKER =
  /(?:masker|påhitt|provdata|provper|provbyn|provgata|provstrand|provtext|fiktiv|exempeldata|syntet|test|dataskyddstest|nollpost)/iu

function approvedSyntheticAddress(value) {
  return SYNTHETIC_ADDRESS_MARKER.test(value)
}

function requiresSyntheticStreet(file) {
  return !file.endsWith(".css") && file !== "scripts/check-fixture-identifiers.mjs"
}

function luhnValid(digits) {
  let sum = 0
  let double = false
  for (let i = digits.length - 1; i >= 0; i--) {
    let digit = Number(digits[i])
    if (double) {
      digit *= 2
      if (digit > 9) digit -= 9
    }
    sum += digit
    double = !double
  }
  return digits.length > 0 && sum % 10 === 0
}

function dateKind(value) {
  const match = value.match(/^(?:\d{2})?(\d{2})(\d{2})(\d{2})[-+]?(\d{4})$/)
  if (!match) return undefined
  const month = Number(match[2])
  const day = Number(match[3])
  if (month < 1 || month > 12) return undefined
  const core = value.replace(/\D/g, "").slice(-10)
  if (!luhnValid(core)) return undefined
  if (day >= 1 && day <= 31) return "personnummer"
  if (day >= 61 && day <= 91) return "samordningsnummer"
  return undefined
}

function organisationCore(value) {
  const digits = value.replace(/\D/g, "")
  const core = digits.length === 12 ? digits.slice(2) : digits
  if (core.length !== 10 || Number(core[2]) < 2 || !luhnValid(core)) return undefined
  return core
}

const TEST_PERSONNUMMER_LIST = [...TEST_PERSONNUMMER]
const TEST_SAMORDNINGSNUMMER_LIST = [...TEST_SAMORDNINGSNUMMER]

function approvedIdentity(value, kind) {
  const digits = value.replace(/\D/g, "")
  if (kind === "personnummer") {
    return TEST_PERSONNUMMER_LIST.some((testValue) =>
      digits.length === 12 ? testValue === digits : testValue.endsWith(digits),
    )
  }
  if (kind === "samordningsnummer") {
    return TEST_SAMORDNINGSNUMMER_LIST.some((testValue) =>
      digits.length === 12 ? testValue === digits : testValue.endsWith(digits),
    )
  }
  const core = organisationCore(value)
  return (
    core !== undefined &&
    (TEST_ORGANISATIONSNUMMER.has(core) || OPERATIONAL_ORGANISATIONSNUMMER.has(core))
  )
}

function normalizePhone(value) {
  const digits = value.replace(/\D/g, "")
  if (!value.trim().startsWith("+46")) return digits
  const afterCountry = digits.slice(2)
  return afterCountry.startsWith("0") ? afterCountry : `0${afterCountry}`
}

function approvedPhone(value) {
  const phone = normalizePhone(value)
  return FICTIONAL_PHONE_RANGES.some(
    ([start, end]) => phone.length === start.length && phone >= start && phone <= end,
  )
}

function approvedEmail(value) {
  const lower = value.toLowerCase()
  if (OPERATIONAL_EMAILS.has(lower)) return true
  const domain = lower.slice(lower.lastIndexOf("@") + 1)
  return (
    domain === "example.com" ||
    domain === "example.org" ||
    domain === "example.net" ||
    domain.endsWith(".example.com") ||
    domain.endsWith(".example.org") ||
    domain.endsWith(".example.net") ||
    domain === "test" ||
    domain.endsWith(".test")
  )
}

function approvedIp(value) {
  const [a, b, c] = value.split(".").map(Number)
  return (
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && c === 2) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113)
  )
}

const IDENTITY_PATTERN = /\b(?:(?:19|20)\d{6}[-+]?\d{4}|\d{6}[-+]?\d{4}|16\d{10})\b/g
const IBAN_PATTERN = /\bSE\d{2}(?:\s?\d){20}\b/gi
const CARD_PATTERN = /\b\d(?:[ -]?\d){12,18}\b/g
const BANKGIRO_PATTERN = /\b\d{3,4}-\d{4}\b/g
const HASH_SPAN_PATTERN = /\b[a-f0-9]{40}(?:[a-f0-9]{24})?\b/gi
const PHONE_PATTERN =
  /(?:^|[^\d])((?:\+46[\s-]?(?:\(0\)[\s-]?)?|0)(?:7[02369]|[1-9]\d?)(?:[\s-]{0,3}\d){6,8})\b/g
const EMAIL_PATTERN = /[A-ZÅÄÖ0-9._%+-]+@[A-ZÅÄÖ0-9.-]+\.[A-Z]{2,}\b/gi
const ISO_DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/
const LABELLED_RECORD_PATTERN =
  /\b(?:ärende(?:nummer|nr)?|kund(?:nummer|nr)?|referensnummer|journalnummer|ordernummer|fastighetsbeteckning)\s*[:#]?\s*((?!(?:TEST|PROV|FIKTIV|EXEMPEL|SYNTET)[-:])(?=[\p{L}\p{N}:/.-]*\d)[\p{L}\p{N}][\p{L}\p{N}:/.-]{2,})\b/giu
const PLUSGIRO_WORD_PATTERN = /plusgiro/i
const PLUSGIRO_PATTERN = /\b\d(?:\s?\d){1,6}-\d\b/g
const IP_PATTERN = /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g
const POSTNUMMER_PATTERN = /\b[1-9]\d{2}\s\d{2}\b|\b[1-9]\d{4}\b(?=\s+[A-ZÅÄÖ])/g
const ADDRESS_PATTERN =
  /\b(?:[\p{L}-]+(?:gatan|vägen|gränd|torget|allén|stigen|backen|kajen|stranden)|(?:[\p{L}-]+\s+){1,3}(?:gata|väg|gränd|torg|allé|allén|stig|backe|plats|kaj|strand))\s+(?:nr\s+)?\d{1,3}[A-Da-d]?\b/giu
const ANNOTATED_ADDRESS_PATTERNS = [
  /\{\s*value:\s*["']([^"']+)["'],\s*label:\s*["']ADDRESS["']/giu,
  /\[ADR:([^\]]+)\]/giu,
  /"label"\s*:\s*"ADDRESS"\s*,\s*"value"\s*:\s*"([^"]+)"/giu,
]

const issues = []

function report(file, text, index, kind) {
  let line = 1
  for (let p = text.indexOf("\n"); p !== -1 && p < index; p = text.indexOf("\n", p + 1)) {
    line += 1
  }
  issues.push({ file, line, kind })
}

for (const file of repoFiles) {
  if (SKIP_FILES.has(file) || SKIP_PREFIXES.some((prefix) => file.startsWith(prefix))) continue
  // `git ls-files --cached` also lists tracked files deleted from the working
  // tree (e.g. a consumed .changeset entry before its deletion is committed).
  try {
    statSync(file)
  } catch {
    continue
  }

  const buffer = readFileSync(file)
  if (buffer.includes(0)) continue
  const text = buffer.toString("utf8")

  const identityMatches = [...text.matchAll(IDENTITY_PATTERN)]
  const ibanMatches =
    text.includes("SE") || text.includes("se") || text.includes("Se") || text.includes("sE")
      ? [...text.matchAll(IBAN_PATTERN)]
      : []
  const cardMatches = [...text.matchAll(CARD_PATTERN)]
  const bankgiroMatches = text.includes("-") ? [...text.matchAll(BANKGIRO_PATTERN)] : []
  // Model revisions and SHA-256 attestations are opaque hexadecimal values.
  // Numeric runs inside them can look like Swedish phone prefixes; protect
  // only the exact 40/64-character hash span, never the rest of the file.
  const hashSpans = [...text.matchAll(HASH_SPAN_PATTERN)].map((match) => [
    match.index,
    match.index + match[0].length,
  ])
  const overlapsHash = (start, end) =>
    hashSpans.length > 0 &&
    hashSpans.some(([hashStart, hashEnd]) => hashStart < end && hashEnd > start)
  const accountMatches = [...text.matchAll(ACCOUNT_PATTERN)]
  // A registered test account written as clearing, comma and account
  // ("konto 3300-0, 032 3232 3232") has a 0-led tail that the phone rule
  // would otherwise report, like the IBAN and card spans below.
  const approvedAccountSpans = accountMatches
    .filter((match) => TEST_BANK_ACCOUNTS.has(match[1].replace(/\D/g, "")))
    .map((match) => [match.index, match.index + match[0].length])
  const protectedSpans = [
    ...approvedAccountSpans,
    ...identityMatches.map((match) => [match.index, match.index + match[0].length]),
    ...ibanMatches.map((match) => [match.index, match.index + match[0].length]),
    ...cardMatches.map((match) => [match.index, match.index + match[0].length]),
    ...bankgiroMatches.map((match) => [match.index, match.index + match[0].length]),
  ]

  for (const match of identityMatches) {
    const value = match[0]
    if (overlapsHash(match.index, match.index + value.length)) continue
    const kind = dateKind(value) ?? (organisationCore(value) ? "organisationsnummer" : undefined)
    // A compact PTS-reserved fictional phone can also be a valid
    // samordningsnummer shape. Its authoritative phone allocation still makes
    // it safe fixture data, so accept either approved source.
    if (kind && !approvedIdentity(value, kind) && !approvedPhone(value)) {
      report(file, text, match.index, kind, value)
    }
  }

  const phoneSpans = []
  if (!file.endsWith(".css")) {
    // Keep in sync with the phone detector in packages/core/src/detectors:
    // up to three separator characters between digits ("070 - 174 06 58").
    for (const match of text.matchAll(PHONE_PATTERN)) {
      const value = match[1]
      const start = match.index + match[0].indexOf(value)
      const end = start + value.length
      phoneSpans.push([start, end])
      if (overlapsHash(start, end)) continue
      if (
        protectedSpans.some(
          ([protectedStart, protectedEnd]) => protectedStart < end && protectedEnd > start,
        )
      ) {
        continue
      }
      const digits = value.replace(/\D/g, "")
      if (!approvedPhone(value) && !TEST_BANKGIRO.has(digits)) {
        report(file, text, start, "phone", value)
      }
    }
  }

  if (text.includes("@")) {
    for (const match of text.matchAll(EMAIL_PATTERN)) {
      if (match.index > 0 && text[match.index - 1] === "@") continue
      if (!approvedEmail(match[0])) report(file, text, match.index, "email", match[0])
    }
  }

  for (const match of ibanMatches) {
    const normalized = match[0].replace(/\s/g, "").toUpperCase()
    if (!TEST_IBANS.has(normalized)) report(file, text, match.index, "IBAN", match[0])
  }

  for (const match of cardMatches) {
    const digits = match[0].replace(/\D/g, "")
    if (luhnValid(digits) && !TEST_CARDS.has(digits)) {
      report(file, text, match.index, "card number", match[0])
    }
  }

  for (const match of bankgiroMatches) {
    const end = match.index + match[0].length
    if (cardMatches.some((card) => card.index < end && card.index + card[0].length > match.index)) {
      continue
    }
    const digits = match[0].replace(/\D/g, "")
    if (luhnValid(digits) && !TEST_BANKGIRO.has(digits)) {
      report(file, text, match.index, "bankgiro", match[0])
    }
  }

  for (const match of accountMatches) {
    if (ISO_DATE_ONLY_PATTERN.test(match[1])) continue
    const digits = match[1].replace(/\D/g, "")
    if (!TEST_BANK_ACCOUNTS.has(digits)) {
      report(file, text, match.index + match[0].indexOf(match[1]), "bank account", match[1])
    }
  }

  // Case/customer/order-style identifiers are linkable even when they are
  // shorter than an account number. Product fixtures must mark them as
  // conspicuous test data instead of inventing a plausible live reference.
  for (const match of text.matchAll(LABELLED_RECORD_PATTERN)) {
    report(file, text, match.index, "record reference", match[1])
  }

  if (PLUSGIRO_WORD_PATTERN.test(text)) {
    const lines = text.split("\n")
    let offset = 0
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
      const line = lines[lineIndex]
      if (PLUSGIRO_WORD_PATTERN.test(line)) {
        for (const match of line.matchAll(PLUSGIRO_PATTERN)) {
          const digits = match[0].replace(/\D/g, "")
          if (digits.length >= 3 && luhnValid(digits) && !TEST_PLUSGIRO.has(digits)) {
            report(file, text, offset + match.index, "plusgiro", match[0])
          }
        }
      }
      offset += line.length + 1
    }
  }

  // Natural-language corpora contain dotted bibliography/section references.
  // They are not IP fixtures; source templates and product fixtures remain
  // covered by the IP rule.
  if (!file.startsWith("training/data") && text.includes(".")) {
    for (const match of text.matchAll(IP_PATTERN)) {
      if (!approvedIp(match[0])) report(file, text, match.index, "public IP address", match[0])
    }
  }

  if (requiresSyntheticStreet(file)) {
    for (const match of text.matchAll(POSTNUMMER_PATTERN)) {
      const end = match.index + match[0].length
      const overlapsStructuredValue =
        protectedSpans.some(([start, protectedEnd]) => start < end && protectedEnd > match.index) ||
        phoneSpans.some(([start, protectedEnd]) => start < end && protectedEnd > match.index)
      if (overlapsStructuredValue) continue
      const digits = match[0].replace(/\s/g, "")
      if (!TEST_POSTNUMMER.has(digits)) {
        report(file, text, match.index, "postnummer", match[0])
      }
    }

    for (const match of text.matchAll(ADDRESS_PATTERN)) {
      if (!approvedSyntheticAddress(match[0])) {
        report(file, text, match.index, "street address", match[0])
      }
    }

    // Catch annotated address shapes such as farm addresses, free-word
    // endings and abbreviations that the generic street regex cannot parse.
    if (text.includes("ADDRESS") || text.includes("[ADR:") || text.includes("[adr:")) {
      for (const pattern of ANNOTATED_ADDRESS_PATTERNS) {
        for (const match of text.matchAll(pattern)) {
          if (!approvedSyntheticAddress(match[1])) {
            report(file, text, match.index, "annotated street address", match[1])
          }
        }
      }
    }
  }
}

if (issues.length > 0) {
  console.error("Potentially real identifiers found in repository fixtures:\n")
  for (const issue of issues) {
    console.error(`${issue.file}:${issue.line}  ${issue.kind}`)
  }
  console.error(
    "\nUse an owner-published test/documentation value and add it to scripts/check-fixture-identifiers.mjs with its source.",
  )
  process.exit(1)
}

console.log("fixture identifiers: source-backed test values only")
