import { DEMO_ANCHOR } from "../constants"
import copy from "../i18n"
import { navClick, type View, viewPaths } from "../routing"
import { SERVICES_SECTIONS } from "./ExtensionInstall"
import { PageToc } from "./PageToc"
import { TopBar } from "./TopBar"

/**
 * Fair, source-dated comparison between Maskera (100% on-device masking) and
 * Avidentifiera.se (Swedish cloud web UI + OCR + API).
 *
 * Split into its own module so `/jamfor/avidentifiera` does not pull the
 * independent benchmark bundle used by `VsPresidio`.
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
