/**
 * Fail-closed privacy guard for task-specific NER training rows.
 *
 * The NER layer does not need live structured identifiers. Reject a complete
 * row whenever it contains a value that could route to, authenticate, or
 * identify a real person/account/device. Task-specific model training has no
 * reason to contain even reserved examples of structured identifiers;
 * detector tests live in the rule package instead.
 *
 * Callers must not print matched values: diagnostics expose categories only.
 */
import { isIP } from "node:net"

const HAS_DIGIT_RE = /\d/
const IBAN_TEST_RE = /\b[A-Z]{2}\d{2}(?:[\s-]?[A-Z0-9]){11,30}\b/i
const IBAN_ALL_RE = /\b[A-Z]{2}\d{2}(?:[\s-]?[A-Z0-9]){11,30}\b/gi
const EMAIL_RE = /[A-ZÅÄÖ0-9._%+-]+@[A-ZÅÄÖ0-9.-]+\.[A-Z]{2,}\b/i
const HANDLE_RE = /(?:^|\s)@[A-ZÅÄÖ0-9_]{2,}\b/iu
const URL_RE = /\b(?:https?:\/\/|www\.)\S+/i
const IPV4_RE = /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/
const IPV6_TRIM_RE = /^[([{<"']+|[\])}>"',.;]+$/g
const WALLET_RE = /\b(?:bc1|[13])[A-HJ-NP-Za-km-z0-9]{25,62}\b|\b0x[0-9a-f]{40}\b/i
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/i
const MAC_RE = /\b(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}\b/i
const VEHICLE_RE = /(?<![\p{L}\p{N}])[A-ZÅÄÖ]{3}\s?[0-9]{2}[0-9A-Z](?![\p{L}\p{N}])/iu
const IDENTITY_TEST_RE = /\b(?:(?:19|20)\d{6}[-+]?\d{4}|\d{6}[-+]?\d{4}|16\d{10})\b/
const IDENTITY_ALL_RE = /\b(?:(?:19|20)\d{6}[-+]?\d{4}|\d{6}[-+]?\d{4}|16\d{10})\b/g
const PHONE_ALL_RE =
  /(?:^|[^\d])((?:\+46[\s-]?(?:\(0\)[\s-]?)?|0)(?:7[02369]|[1-9]\d?)(?:[\s-]?\d){6,8})\b/g
const LONG_NUMBER_RE = /\b\d(?:[ -]?\d){6,18}\b/
const PAYMENT_NUMBER_RE =
  /\b(?:bankgiro|plusgiro|kontonummer|konto|ocr)\b[^\n]{0,24}?\b\d(?:[ -]?\d){4,18}\b/i
const SWIFT_BIC_RE = /\b(?:SWIFT|BIC)\b\s*[:=]?\s+\b[A-Z]{6}[A-Z0-9]{2}(?:[A-Z0-9]{3})?\b/
const POSTAL_ALL_RE = /\b(?:[1-9]\d{2}\s?\d{2})\b/g

/** Return privacy issue categories only; never return matched values. */
export function trainingPrivacyIssues(tokens) {
  if (!Array.isArray(tokens)) return ["invalid-token-array"]
  for (let i = 0; i < tokens.length; i++) {
    if (typeof tokens[i] !== "string") return ["invalid-token-array"]
  }

  const text = tokens.join(" ")
  const issues = []
  const hasDigit = HAS_DIGIT_RE.test(text)
  const hasAt = text.includes("@")
  const hasColon = text.includes(":")
  const hasDot = text.includes(".")

  // IBANs are unnecessary for NER supervision. Reject even checksum-invalid
  // IBAN-shaped values: a transcription error can still describe a real
  // account and must not be treated as anonymous.
  const hasIban = hasDigit && IBAN_TEST_RE.test(text)
  if (hasIban) issues.push("iban-or-account")

  if (hasAt) {
    if (hasDot && EMAIL_RE.test(text)) issues.push("email")
    if (HANDLE_RE.test(text)) issues.push("account-handle")
  }

  if ((hasColon || hasDot) && URL_RE.test(text)) issues.push("url")

  if (hasDigit && hasDot && IPV4_RE.test(text)) {
    issues.push("ip-address")
  } else if (hasColon) {
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]
      if (!token.includes(":")) continue
      const candidate = token.replace(IPV6_TRIM_RE, "")
      if (isIP(candidate) === 6) {
        issues.push("ip-address")
        break
      }
    }
  }

  if (hasDigit) {
    if (WALLET_RE.test(text)) issues.push("wallet-address")
    if (text.includes("-") && UUID_RE.test(text)) issues.push("record-identifier")
    if ((hasColon || text.includes("-")) && MAC_RE.test(text)) issues.push("device-identifier")

    // Swedish vehicle registrations can identify an owner through registry
    // lookups. They add nothing to free-text NER supervision.
    if (VEHICLE_RE.test(text)) issues.push("vehicle-identifier")

    // Swedish personal/co-ordination/organisation number shapes.
    const hasIdentity = IDENTITY_TEST_RE.test(text)
    if (hasIdentity) issues.push("identity-number")

    let protectedNumericSpans = null
    let phoneSpans = null
    let phoneFound = false
    PHONE_ALL_RE.lastIndex = 0
    for (let m = PHONE_ALL_RE.exec(text); m !== null; m = PHONE_ALL_RE.exec(text)) {
      const value = m[1]
      const start = m.index + m[0].indexOf(value)
      const end = start + value.length
      if (!phoneSpans) phoneSpans = []
      phoneSpans.push([start, end])
      if (!phoneFound) {
        if (protectedNumericSpans === null) {
          protectedNumericSpans = []
          if (hasIban) {
            IBAN_ALL_RE.lastIndex = 0
            for (let im = IBAN_ALL_RE.exec(text); im !== null; im = IBAN_ALL_RE.exec(text)) {
              protectedNumericSpans.push([im.index, im.index + im[0].length])
            }
          }
          if (hasIdentity) {
            IDENTITY_ALL_RE.lastIndex = 0
            for (
              let idm = IDENTITY_ALL_RE.exec(text);
              idm !== null;
              idm = IDENTITY_ALL_RE.exec(text)
            ) {
              protectedNumericSpans.push([idm.index, idm.index + idm[0].length])
            }
          }
        }
        if (!protectedNumericSpans.some(([lo, hi]) => lo < end && hi > start)) {
          issues.push("phone-number")
          phoneFound = true
        }
      }
    }

    // Luhn-valid long numbers can be card/account identifiers. Irrespective of
    // checksum, numeric runs of seven or more digits are rejected.
    if (LONG_NUMBER_RE.test(text)) issues.push("long-number")

    // A labelled payment field followed by a shorter number is still linkable
    // even when it is not long enough for the generic account pattern.
    let hasPayment = PAYMENT_NUMBER_RE.test(text)
    if (!hasPayment && (text.includes("SWIFT") || text.includes("BIC"))) {
      hasPayment = SWIFT_BIC_RE.test(text)
    }
    if (hasPayment) issues.push("payment-identifier")

    // Postal codes can turn an otherwise generic street mention into a precise
    // real-world address. The synthetic ADR generator does not need them.
    POSTAL_ALL_RE.lastIndex = 0
    for (let m = POSTAL_ALL_RE.exec(text); m !== null; m = POSTAL_ALL_RE.exec(text)) {
      const end = m.index + m[0].length
      if (phoneSpans && phoneSpans.some(([lo, hi]) => lo < end && hi > m.index)) continue
      issues.push("postal-code")
      break
    }
  } else if ((text.includes("SWIFT") || text.includes("BIC")) && SWIFT_BIC_RE.test(text)) {
    issues.push("payment-identifier")
  }

  return issues
}

export function assertTrainingRowPrivacy(tokens, where) {
  const issues = trainingPrivacyIssues(tokens)
  if (issues.length) {
    throw new Error(`${where}: prohibited training identifier category: ${issues.join(", ")}`)
  }
}

const SYNTHETIC_ADDRESS_MARKER =
  /(?:masker|provdata|provper|provbyn|provstrand|provtext|fiktiv|exempeldata|syntet|test|dataskyddstest|nollpost)/iu

/**
 * Require every BIO address span to carry an explicit synthetic marker.
 * Diagnostics intentionally omit the address value.
 */
export function assertSyntheticAddressSpans(tokens, tags, where) {
  if (!Array.isArray(tokens) || !Array.isArray(tags) || tokens.length !== tags.length) {
    throw new Error(`${where}: invalid tokens/tags for synthetic-address audit`)
  }

  for (let index = 0; index < tags.length; index++) {
    if (tags[index] !== "B-ADR") continue
    const span = [tokens[index]]
    let cursor = index + 1
    while (cursor < tags.length && tags[cursor] === "I-ADR") {
      span.push(tokens[cursor])
      cursor++
    }
    if (!SYNTHETIC_ADDRESS_MARKER.test(span.join(" "))) {
      throw new Error(`${where}: address span lacks an explicit synthetic marker`)
    }
    index = cursor - 1
  }
}
