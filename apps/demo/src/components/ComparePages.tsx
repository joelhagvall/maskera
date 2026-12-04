import { DEMO_ANCHOR, GITHUB } from "../constants"
import copy, { fill } from "../i18n"
import { ArrowUpRightIcon } from "../icons"
import { COVERAGE_CELLS, formatMb, formatPct, sizeMb, summary } from "../independentBench"
import { navClick, type View, viewPaths } from "../routing"
import { Code } from "./CodeSnippet"
import { SERVICES_SECTIONS } from "./ExtensionInstall"
import { PageToc } from "./PageToc"
import { TopBar } from "./TopBar"

/**
 * Fair, benchmark-backed comparison between Maskera and Microsoft Presidio on
 * Swedish text. Every accuracy and size number comes straight from
 * independentBench.ts (docs/benchmark-independent-v25.json) so it cannot drift.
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
  const presidio = summary.presidio
  const vars = {
    maskeraNames: formatPct(maskera.names?.maskedPct ?? 0),
    presidioNames: formatPct(presidio.names?.maskedPct ?? 0),
    maskeraAddresses: formatPct(maskera.addresses?.maskedPct ?? 0),
    presidioAddresses: formatPct(presidio.addresses?.maskedPct ?? 0),
    maskeraOver: formatPct(maskera.overMasking?.pct ?? 0),
    presidioOver: formatPct(presidio.overMasking?.pct ?? 0),
    maskeraSize: formatMb(sizeMb("maskera")),
    presidioSize: formatMb(sizeMb("presidio")),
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
                    {COVERAGE_CELLS.map((cell) => (
                      <th scope="col" key={cell}>
                        {copy.accuracy.table[cell]}
                      </th>
                    ))}
                    <th scope="col">{copy.accuracy.table.overMasking}</th>
                  </tr>
                </thead>
                <tbody>
                  {(["maskera", "presidio"] as const).map((system) => {
                    const row = summary[system]
                    return (
                      <tr
                        key={system}
                        className={system === "maskera" ? "comparison-own" : undefined}
                      >
                        <th scope="row" translate="no">
                          {copy.accuracy.systems[system].name}
                        </th>
                        <td data-label={copy.accuracy.table.size}>{formatMb(sizeMb(system))}</td>
                        {COVERAGE_CELLS.map((cell) => (
                          <td data-label={copy.accuracy.table[cell]} key={cell}>
                            {row[cell]
                              ? formatPct(row[cell].maskedPct)
                              : copy.accuracy.table.notMeasured}
                          </td>
                        ))}
                        <td data-label={copy.accuracy.table.overMasking}>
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
                  href={`${GITHUB}/blob/main/docs/benchmark-independent-v25.json`}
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
