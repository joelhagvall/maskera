# @maskera/core

Swedish-first, **zero-dependency** PII detection & redaction. Runs in the
browser, Node, and edge runtimes. Part of
[maskera](https://github.com/joelhagvall/maskera), live demo at
[maskera.dev](https://maskera.dev).

```bash
pnpm add @maskera/core
```

```ts
import { redact } from "@maskera/core"

const { text, restore } = redact("Personnummer 19900101-2385, tel 070-174 06 58.")
text // "Personnummer [PERSONNUMMER_1], tel [TELEFON_1]."
```

Same value reuses its placeholder within a call. Tree-shakeable ESM + CJS with TypeScript types.

## Built-in detectors

All exported individually and as `defaultDetectors`.

| Label                  | Matches                                | Validation            |
| ---------------------- | -------------------------------------- | --------------------- |
| `PERSONNUMMER`         | `19900101-2385`, `900101-2385`         | real date; Luhn-typo tolerant |
| `SAMORDNINGSNUMMER`    | day + 60 variant                       | real date; Luhn-typo tolerant |
| `ORGANISATIONSNUMMER`  | `202100-4748`                          | Luhn, third digit ≥ 2 |
| `EPOST`                | `anna@example.com`                     | pattern               |
| `TELEFON`              | `070-174 06 58`, `+33 6 12 34 56 78`  | Swedish or explicit `+CC` |
| `POSTNUMMER`           | `123 45`; compact `12345` only before a capitalized city or after `SE-` | pattern + context |
| `BANKGIRO`             | `991-2346`                             | Luhn check digit      |
| `PLUSGIRO`             | `92 01 00-5` (spaces tolerated)        | Luhn check digit      |
| `IBAN`                 | `SE42 8000 0890 1191 4616 8423`        | SE pattern            |
| `KORTNUMMER`          | 13-19 digits, spaces/dashes tolerated  | Luhn                  |
| `IP_ADRESS` / `URL`     | IPv4 / http(s) and `www.`-hosts        | pattern               |

Add your own with `regexDetector` (below); mix and match via
`options.detectors`.

### Opt-in heuristics

Three more Swedish detectors ship as `heuristicDetectors` (also exported
individually): `ADRESS` (`Påhittsgatan 12B`), `LAGENHETSNUMMER`
(`lgh 1203`) and `REGNUMMER` (`ABC 123`, currency amounts like `SEK 100`
excluded). No checksum validation, so they can over-redact; opt in when
free-text addresses and plates matter:

```ts
import { defaultDetectors, heuristicDetectors, redact } from "@maskera/core"

redact(text, { detectors: [...defaultDetectors, ...heuristicDetectors] })
```

`contextualDetectors` (`kontonummer` and `journalnummer`) only match after
explicit labels such as `konto`, `kontonummer`, `journalnummer` or `journal-id`.

The hybrid `redactWithNer` in [`maskera`](https://www.npmjs.com/package/maskera)
enables `adress`, `lagenhetsnummer` and `contextualDetectors` by default;
`redact()` here uses `defaultDetectors`.

## API

### `redact(input, options?) => RedactResult`

```ts
interface RedactOptions {
  detectors?: Detector[]                                  // default: defaultDetectors
  placeholder?: (label: string, index: number) => string // default: `[LABEL_n]`
}

interface RedactResult {
  text: string
  redactions: Redaction[]            // { start, end, value, label, replacement }
  map: Record<string, string>        // token -> original value
  restore: (text: string) => string  // bound to this call's map
}
```

### `restore(text, map) => string`

Re-inserts originals into any string containing the placeholder tokens, safe on
LLM output that reorders or quotes them.

### `regexDetector(label, globalRegex, validate?) => Detector`

Build a detector. If the regex has a capture group, group 1 is treated as the
value to redact. `validate` can reject false positives (e.g. failing a checksum).

### Validators

`luhnValid`, `isPersonnummer`, `isSamordningsnummer`, `isOrganisationsnummer`.

## Input size

`redact()` is synchronous and linear in the input size, which covers pastes,
documents and book-length text. The constant factor is worst on digit-dense
input: a megabyte of pure digits (a log dump) blocks the thread for roughly a
second per call. For documents in the megabyte class and up, split the text on
line or paragraph boundaries and redact chunk by chunk: detection is local to
each chunk, so only an identifier straddling a split point is affected.

## More

Add [`maskera`](https://www.npmjs.com/package/maskera) for free-text names and
places via the Swedish NER model. Architecture, privacy model and GDPR
positioning: [maskera.dev/whitepaper.pdf](https://maskera.dev/whitepaper.pdf).

## License

MIT
