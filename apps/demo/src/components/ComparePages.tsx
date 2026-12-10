import { DEMO_ANCHOR, GITHUB } from "../constants"
import copy, { fill } from "../i18n"
import { ArrowUpRightIcon } from "../icons"
import {
  COVERAGE_CELLS,
  formatMb,
  formatMs,
  formatPct,
  latencyMs,
  PRESIDIO_SYSTEMS,
  sizeMb,
  suc3,
  summary,
} from "../independentBench"
import { navClick, type View, viewPaths } from "../routing"
import { Code } from "./CodeSnippet"
import { SERVICES_SECTIONS } from "./ExtensionInstall"
import { PageToc } from "./PageToc"
import { TopBar } from "./TopBar"

/**
 * Fair, benchmark-backed comparison between Maskera and Microsoft Presidio on
 * Swedish text (configurations A-D). Every accuracy, size and latency number
 * comes straight from independentBench.ts (docs/benchmark-independent-v28.json)
 * so it cannot drift.
 */
export function VsPresidio({
  go,
  onTryDemo,
}: {
  go: (view: View) => void
  onTryDemo?: () => void
}) {
  const c = copy.comparePresidio
  const maskera = summary.maskera
  const presidioSpacy = summary["presidio-b-spacy-se"]
  const presidioKbBert = summary["presidio-c-kb-bert-hbg"]
  const presidioCombined = summary["presidio-d-combined"]
  const maskeraSucCased = suc3.maskera?.cased
  const presidioSpacySucCased = suc3["presidio-b-spacy-se"]?.cased
  const vars = {
    maskeraNames: formatPct(maskera.names?.maskedPct ?? 0),
    maskeraLower: formatPct(maskera.namesLowercase?.maskedPct ?? 0),
    maskeraAddresses: formatPct(maskera.addresses?.maskedPct ?? 0),
    maskeraAddressF1: formatPct(maskera.addresses?.f1Pct ?? 0),
    maskeraOver: formatPct(maskera.overMasking?.pct ?? 0),
    maskeraSize: formatMb(sizeMb("maskera")),
    maskeraMs: formatMs(latencyMs("maskera") ?? 0),
    presidioNames: formatPct(presidioKbBert.names?.maskedPct ?? 0),
    presidioLower: formatPct(presidioKbBert.namesLowercase?.maskedPct ?? 0),
    presidioAddresses: formatPct(presidioKbBert.addresses?.maskedPct ?? 0),
    presidioAddressF1: formatPct(presidioKbBert.addresses?.f1Pct ?? 0),
    presidioOver: formatPct(presidioKbBert.overMasking?.pct ?? 0),
    presidioSize: formatMb(sizeMb("presidio-c-kb-bert-hbg")),
    presidioMs: formatMs(latencyMs("presidio-c-kb-bert-hbg") ?? 0),
    presidioSpacyNames: formatPct(presidioSpacy.names?.maskedPct ?? 0),
    presidioSpacySize: formatMb(sizeMb("presidio-b-spacy-se")),
    presidioSpacyMs: formatMs(latencyMs("presidio-b-spacy-se") ?? 0),
    presidioSpacySucOver: formatPct(presidioSpacySucCased?.clean?.withDetectionPct ?? 0),
    maskeraSucOver: formatPct(maskeraSucCased?.clean?.withDetectionPct ?? 0),
    presidioCombinedNames: formatPct(presidioCombined.names?.maskedPct ?? 0),
    presidioCombinedLower: formatPct(presidioCombined.namesLowercase?.maskedPct ?? 0),
    presidioCombinedPlaces: formatPct(presidioCombined.places?.maskedPct ?? 0),
    presidioCombinedSize: formatMb(sizeMb("presidio-d-combined")),
  }

  return (
    <>
      <header>
        <TopBar current="vsPresidio" go={go} />
      </header>

      <main id="main-content">
        <article className="prose prose-with-toc">
          <h1>{c.title}</h1>
          <p className="prose-lede">{fill(c.lede, vars)}</p>

          <PageToc items={c.toc} />

          <section id="matning" aria-labelledby="matning-heading">
            <h2 id="matning-heading">{c.benchmarkTitle}</h2>
            <p className="prose-body">{fill(c.benchmarkBody, vars)}</p>
            <div className="comparison-case comparison-unified model-comparison">
              <table className="data-table" aria-labelledby="matning-heading">
                <caption className="sr-only">{c.benchmarkCaption}</caption>
                <thead>
                  <tr>
                    <th scope="col">{copy.accuracy.table.system}</th>
                    <th scope="col">{copy.accuracy.table.size}</th>
                    <th scope="col">{c.latencyCol}</th>
                    {COVERAGE_CELLS.map((cell) => (
                      <th scope="col" key={cell}>
                        {copy.accuracy.table[cell]}
                      </th>
                    ))}
                    <th scope="col">{c.cleanSic2Col}</th>
                  </tr>
                </thead>
                <tbody>
                  {PRESIDIO_SYSTEMS.map((system) => {
                    const row = summary[system]
                    const ms = latencyMs(system)
                    return (
                      <tr
                        key={system}
                        className={system === "maskera" ? "comparison-own" : undefined}
                      >
                        <th scope="row">
                          <span translate="no">{copy.accuracy.systems[system].name}</span>
                          <span className="model-description">
                            {copy.accuracy.systems[system].description}
                          </span>
                        </th>
                        <td data-label={copy.accuracy.table.size}>{formatMb(sizeMb(system))}</td>
                        <td data-label={c.latencyCol}>
                          {ms != null ? formatMs(ms) : copy.accuracy.table.notMeasured}
                        </td>
                        {COVERAGE_CELLS.map((cell) => (
                          <td data-label={copy.accuracy.table[cell]} key={cell}>
                            {row[cell]
                              ? formatPct(row[cell].maskedPct)
                              : copy.accuracy.table.notMeasured}
                          </td>
                        ))}
                        <td data-label={c.cleanSic2Col}>
                          {row.overMasking
                            ? formatPct(row.overMasking.pct)
                            : copy.accuracy.table.notMeasured}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
            <p className="prose-note">{c.benchmarkNote}</p>

            <h3>{c.sucTitle}</h3>
            <p className="prose-body">{c.sucBody}</p>
            <div className="comparison-case comparison-unified model-comparison">
              <table className="data-table">
                <caption className="sr-only">{c.sucCaption}</caption>
                <thead>
                  <tr>
                    <th scope="col">{copy.accuracy.table.system}</th>
                    <th scope="col">{c.sucCols.casedPer}</th>
                    <th scope="col">{c.sucCols.lowerPer}</th>
                    <th scope="col">{c.sucCols.casedOrg}</th>
                    <th scope="col">{c.sucCols.cleanCased}</th>
                  </tr>
                </thead>
                <tbody>
                  {PRESIDIO_SYSTEMS.map((system) => {
                    const cased = suc3[system]?.cased
                    const lower = suc3[system]?.lower
                    return (
                      <tr
                        key={system}
                        className={system === "maskera" ? "comparison-own" : undefined}
                      >
                        <th scope="row" translate="no">
                          {copy.accuracy.systems[system].name}
                        </th>
                        <td data-label={c.sucCols.casedPer}>
                          {cased
                            ? `${formatPct(cased.byType.PER.f1Pct)} (${formatPct(cased.byType.PER.maskedRecallPct)})`
                            : copy.accuracy.table.notMeasured}
                        </td>
                        <td data-label={c.sucCols.lowerPer}>
                          {lower
                            ? `${formatPct(lower.byType.PER.f1Pct)} (${formatPct(lower.byType.PER.maskedRecallPct)})`
                            : copy.accuracy.table.notMeasured}
                        </td>
                        <td data-label={c.sucCols.casedOrg}>
                          {cased
                            ? `${formatPct(cased.byType.ORG.f1Pct)} (${formatPct(cased.byType.ORG.maskedRecallPct)})`
                            : copy.accuracy.table.notMeasured}
                        </td>
                        <td data-label={c.sucCols.cleanCased}>
                          {cased?.clean
                            ? formatPct(cased.clean.withDetectionPct)
                            : copy.accuracy.table.notMeasured}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
            <p className="prose-note">{c.sucNote}</p>
          </section>

          <section id="skillnader" aria-labelledby="skillnader-heading">
            <h2 id="skillnader-heading">{c.diffTitle}</h2>
            <div className="ext-table-wrap">
              <table className="data-table" aria-labelledby="skillnader-heading">
                <caption className="sr-only">{c.diffCaption}</caption>
                <thead>
                  <tr>
                    <th scope="col">{c.diffCols.area}</th>
                    <th scope="col">{c.diffCols.maskera}</th>
                    <th scope="col">{c.diffCols.presidio}</th>
                  </tr>
                </thead>
                <tbody>
                  {c.diffRows.map((row) => (
                    <tr key={row.area}>
                      <th scope="row">{row.area}</th>
                      <td>{fill(row.maskera, vars)}</td>
                      <td>{fill(row.presidio, vars)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section id="val" aria-labelledby="val-heading">
            <h2 id="val-heading">{c.chooseTitle}</h2>
            <h3>{c.chooseMaskeraTitle}</h3>
            <ul>
              {c.chooseMaskera.map((item) => (
                <li key={item}>{fill(item, vars)}</li>
              ))}
            </ul>
            <h3>{c.choosePresidioTitle}</h3>
            <ul>
              {c.choosePresidio.map((item) => (
                <li key={item}>{fill(item, vars)}</li>
              ))}
            </ul>
          </section>

          <section id="kod" aria-labelledby="kod-heading">
            <h2 id="kod-heading">{c.codeTitle}</h2>
            <Code languageLabel="TypeScript (maskera)">{c.maskeraSnippet}</Code>
            <Code languageLabel="Python (Microsoft Presidio)">{c.presidioSnippet}</Code>
            <p className="prose-note">{c.asOf}</p>
          </section>

          <nav className="prose-foot foot-links" aria-label={copy.docs.resourcesLabel}>
            <ul>
              <li>
                <a
                  href={`${viewPaths.demo}#${DEMO_ANCHOR}`}
                  onClick={navClick(() => (onTryDemo ? onTryDemo() : go("demo")))}
                >
                  {copy.accuracy.demoCta}
                </a>
              </li>
              <li>
                <a href={viewPaths.accuracy} onClick={navClick(() => go("accuracy"))}>
                  {copy.navigation.accuracy}
                </a>
              </li>
              <li>
                <a href={viewPaths.docsSdk} onClick={navClick(() => go("docsSdk"))}>
                  {copy.docs.nav.sdk}
                </a>
              </li>
              <li>
                <a href={viewPaths.services} onClick={navClick(() => go("services"))}>
                  {copy.navigation.services}
                </a>
              </li>
              <li>
                <a href={viewPaths.vsAvidentifiera} onClick={navClick(() => go("vsAvidentifiera"))}>
                  {copy.navigation.vsAvidentifiera}
                </a>
              </li>
              <li>
                <a
                  href={viewPaths.guideChatgptGdpr}
                  onClick={navClick(() => go("guideChatgptGdpr"))}
                >
                  {copy.navigation.guideChatgptGdpr}
                </a>
              </li>
              <li>
                <a
                  href={`${GITHUB}/blob/main/docs/benchmark-independent-v28.json`}
                  target="_blank"
                  rel="noreferrer"
                >
                  {c.rawJsonCta}
                  <ArrowUpRightIcon size={13} />
                </a>
              </li>
            </ul>
          </nav>
        </article>
      </main>
    </>
  )
}

/**
 * Fair, source-dated comparison between Maskera (100% on-device masking) and
 * Avidentifiera.se (Swedish cloud web UI + OCR + API).
 */
export function VsAvidentifiera({
  go,
  goSection,
  onTryDemo,
}: {
  go: (view: View) => void
  goSection?: (view: View, id: string) => void
  onTryDemo?: () => void
}) {
  const c = copy.compareAvidentifiera
  const jump = (view: View, id: string) => (goSection ? goSection(view, id) : go(view))

  return (
    <>
      <header>
        <TopBar current="vsAvidentifiera" go={go} />
      </header>

      <main id="main-content">
        <article className="prose prose-with-toc">
          <h1>{c.title}</h1>
          <p className="prose-lede">{c.lede}</p>

          <PageToc items={c.toc} />

          <section id="oversikt" aria-labelledby="oversikt-heading">
            <h2 id="oversikt-heading">{c.tableTitle}</h2>
            <div className="ext-table-wrap">
              <table className="data-table" aria-labelledby="oversikt-heading">
                <caption className="sr-only">{c.tableCaption}</caption>
                <thead>
                  <tr>
                    <th scope="col">{c.cols.area}</th>
                    <th scope="col">{c.cols.maskera}</th>
                    <th scope="col">{c.cols.avidentifiera}</th>
                  </tr>
                </thead>
                <tbody>
                  {c.rows.map((row) => (
                    <tr key={row.area}>
                      <th scope="row">{row.area}</th>
                      <td>{row.maskera}</td>
                      <td>{row.avidentifiera}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="prose-note">{c.sourceNote}</p>
          </section>

          <section id="val" aria-labelledby="val-heading">
            <h2 id="val-heading">{c.chooseTitle}</h2>
            <h3>{c.chooseMaskeraTitle}</h3>
            <ul>
              {c.chooseMaskera.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
            <h3>{c.chooseAvidentifieraTitle}</h3>
            <ul>
              {c.chooseAvidentifiera.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </section>

          <section id="gdpr" aria-labelledby="gdpr-heading">
            <h2 id="gdpr-heading">{c.gdprTitle}</h2>
            {c.gdprBody.map((paragraph) => (
              <p className="prose-body" key={paragraph}>
                {paragraph}
              </p>
            ))}
          </section>

          <nav className="prose-foot foot-links" aria-label={copy.docs.resourcesLabel}>
            <ul>
              <li>
                <a
                  href={`${viewPaths.demo}#${DEMO_ANCHOR}`}
                  onClick={navClick(() => (onTryDemo ? onTryDemo() : go("demo")))}
                >
                  {copy.accuracy.demoCta}
                </a>
              </li>
              <li>
                <a
                  href={`${viewPaths.services}#${SERVICES_SECTIONS.compare}`}
                  onClick={navClick(() => jump("services", SERVICES_SECTIONS.compare))}
                >
                  {copy.navigation.services}
                </a>
              </li>
              <li>
                <a
                  href={`${viewPaths.security}#dpo`}
                  onClick={navClick(() => jump("security", "dpo"))}
                >
                  {copy.industries.dpoCta}
                </a>
              </li>
              <li>
                <a href={viewPaths.transparency} onClick={navClick(() => go("transparency"))}>
                  {copy.navigation.transparency}
                </a>
              </li>
              <li>
                <a href={viewPaths.vsPresidio} onClick={navClick(() => go("vsPresidio"))}>
                  {copy.navigation.vsPresidio}
                </a>
              </li>
              <li>
                <a
                  href={viewPaths.guideChatgptGdpr}
                  onClick={navClick(() => go("guideChatgptGdpr"))}
                >
                  {copy.navigation.guideChatgptGdpr}
                </a>
              </li>
            </ul>
          </nav>
        </article>
      </main>
    </>
  )
}
