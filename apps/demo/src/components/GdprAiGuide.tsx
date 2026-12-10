import { DEMO_ANCHOR } from "../constants"
import copy from "../i18n"
import { navClick, type View, viewPaths } from "../routing"
import { SERVICES_SECTIONS } from "./ExtensionInstall"
import { PageToc } from "./PageToc"
import { TopBar } from "./TopBar"

/**
 * Practical GDPR guide for using AI chats like ChatGPT and Microsoft Copilot
 * with Swedish text by masking personal data locally before transmission.
 */
export function GdprAiGuide({
  go,
  goSection,
  onTryDemo,
}: {
  go: (view: View) => void
  goSection?: (view: View, id: string) => void
  onTryDemo?: () => void
}) {
  const g = copy.gdprAiGuide
  const jump = (view: View, id: string) => (goSection ? goSection(view, id) : go(view))

  return (
    <>
      <header>
        <TopBar current="guideChatgptGdpr" go={go} />
      </header>

      <main id="main-content">
        <article className="prose prose-with-toc">
          <h1>{g.title}</h1>
          <p className="prose-lede">{g.lede}</p>

          <PageToc items={g.toc} />

          <section id="gdpr" aria-labelledby="gdpr-heading">
            <h2 id="gdpr-heading">{g.whyTitle}</h2>
            {g.whyBody.map((paragraph) => (
              <p className="prose-body" key={paragraph}>
                {paragraph}
              </p>
            ))}
          </section>

          <section id="pseudonymisering" aria-labelledby="pseudonymisering-heading">
            <h2 id="pseudonymisering-heading">{g.pseudoTitle}</h2>
            {g.pseudoBody.map((paragraph) => (
              <p className="prose-body" key={paragraph}>
                {paragraph}
              </p>
            ))}
          </section>

          <section id="steg" aria-labelledby="steg-heading">
            <h2 id="steg-heading">{g.stepsTitle}</h2>
            <ol>
              {g.steps.map((step) => (
                <li key={step.title}>
                  <strong>{step.title}:</strong> {step.body}
                </li>
              ))}
            </ol>
          </section>

          <section id="pub-avtal" aria-labelledby="pub-avtal-heading">
            <h2 id="pub-avtal-heading">{g.dpaTitle}</h2>
            {g.dpaBody.map((paragraph) => (
              <p className="prose-body" key={paragraph}>
                {paragraph}
              </p>
            ))}
          </section>

          <section id="checklista" aria-labelledby="checklista-heading">
            <h2 id="checklista-heading">{g.checklistTitle}</h2>
            <ul>
              {g.checklist.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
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
                  href={`${viewPaths.services}#${SERVICES_SECTIONS.extension}`}
                  onClick={navClick(() => jump("services", SERVICES_SECTIONS.extension))}
                >
                  {copy.navigation.services}
                </a>
              </li>
              <li>
                <a href={viewPaths.industries} onClick={navClick(() => go("industries"))}>
                  {copy.navigation.industries}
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
                <a href={viewPaths.faq} onClick={navClick(() => go("faq"))}>
                  {copy.navigation.faq}
                </a>
              </li>
              <li>
                <a href={viewPaths.vsAvidentifiera} onClick={navClick(() => go("vsAvidentifiera"))}>
                  {copy.navigation.vsAvidentifiera}
                </a>
              </li>
              <li>
                <a href={viewPaths.vsPresidio} onClick={navClick(() => go("vsPresidio"))}>
                  {copy.navigation.vsPresidio}
                </a>
              </li>
            </ul>
          </nav>
        </article>
      </main>
    </>
  )
}
