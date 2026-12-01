import { DEMO_ANCHOR } from "../constants"
import { restoreMap } from "../heroScenes"
import copy from "../i18n"
import { navClick, type View, viewPaths } from "../routing"
import { RedactedText, RestoredText } from "../segments"
import { SERVICES_SECTIONS } from "./ExtensionInstall"
import { PageToc } from "./PageToc"
import { TopBar } from "./TopBar"

/**
 * One section per industry: the kind of text, a real model-verified before/after
 * example (checked by `pnpm check:claims`), what is masked, and a link that
 * opens the home demo on the matching example.
 */
export function Industries({
  go,
  goSection,
  onTryScenario,
}: {
  go: (view: View) => void
  goSection?: (view: View, id: string) => void
  onTryScenario: (id: string) => void
}) {
  const industries = copy.industries
  const jump = (view: View, id: string) => (goSection ? goSection(view, id) : go(view))

  return (
    <>
      <header>
        <TopBar current="industries" go={go} />
      </header>

      <main id="main-content">
        <article className="prose prose-with-toc industries-page">
          <h1>{industries.title}</h1>

          <PageToc
            items={industries.sections.map((section) => ({
              href: `#${section.id}`,
              label: section.title,
            }))}
          />

          {industries.sections.map((section) => (
            <section key={section.id} aria-labelledby={section.id}>
              <h2 id={section.id}>{section.title}</h2>
              <p className="prose-body">{section.body}</p>
              <div className="context-card industry-example">
                <p className="context-input" lang="sv">
                  <RestoredText
                    text={section.exampleMasked}
                    map={restoreMap(section.exampleInput, section.exampleMasked)}
                  />
                </p>
                <p className="context-masked" lang="sv">
                  <span className="context-masked-label">{copy.outputCard.title}</span>
                  <span>
                    <RedactedText text={section.exampleMasked} />
                  </span>
                </p>
              </div>
              <p className="prose-note">
                <strong>{industries.maskedLabel}</strong> {section.masked}
              </p>
              <p className="prose-body">
                <a
                  href={`${viewPaths.demo}#${DEMO_ANCHOR}`}
                  onClick={navClick(() => onTryScenario(section.scenario))}
                >
                  {industries.tryCta}
                  <span className="sr-only">: {section.title}</span> →
                </a>
              </p>
            </section>
          ))}

          <nav className="prose-foot foot-links" aria-label={copy.docs.resourcesLabel}>
            <ul>
              <li>
                <a
                  href={`${viewPaths.security}#dpo`}
                  onClick={navClick(() => jump("security", "dpo"))}
                >
                  {industries.dpoCta}
                </a>
              </li>
              <li>
                <a
                  href={`${viewPaths.services}#${SERVICES_SECTIONS.compare}`}
                  onClick={navClick(() => jump("services", SERVICES_SECTIONS.compare))}
                >
                  {industries.teamCta}
                </a>
              </li>
              <li>
                <a href={viewPaths.faq} onClick={navClick(() => go("faq"))}>
                  {copy.navigation.faq}
                </a>
              </li>
              <li>
                <a href={viewPaths.accuracy} onClick={navClick(() => go("accuracy"))}>
                  {copy.navigation.accuracy}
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
                <a href={viewPaths.vsAvidentifiera} onClick={navClick(() => go("vsAvidentifiera"))}>
                  {copy.navigation.vsAvidentifiera}
                </a>
              </li>
            </ul>
          </nav>
        </article>
      </main>
    </>
  )
}
