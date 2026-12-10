import copy from "../i18n"
import { linkify } from "../linkify"
import { navClick, type View, viewPaths } from "../routing"
import { PageToc } from "./PageToc"
import { TopBar } from "./TopBar"

/**
 * Buyer and IT questions in one place, grouped by topic. Each answer is plain
 * text so the page, its Markdown sibling and the FAQPage JSON-LD in meta.ts
 * all read the same strings.
 */
export function Faq({ go }: { go: (view: View) => void }) {
  const faq = copy.faq
  return (
    <>
      <header>
        <TopBar current="faq" go={go} />
      </header>

      <main id="main-content">
        <article className="prose prose-with-toc faq-page">
          <h1>{faq.title}</h1>

          <PageToc
            items={faq.groups.map((group) => ({ href: `#${group.id}`, label: group.title }))}
          />

          {faq.groups.map((group) => (
            <section key={group.id} aria-labelledby={group.id}>
              <h2 id={group.id}>{group.title}</h2>
              <dl className="faq-list">
                {group.items.map((item) => (
                  <div key={item.id} id={item.id} className="faq-item">
                    <dt>{item.q}</dt>
                    <dd>{linkify(item.a, { go })}</dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}

          <p className="prose-foot">
            {faq.contactLead} <a href="mailto:hej@maskera.dev">{faq.contactCta}</a> ·{" "}
            <a href={viewPaths.services} onClick={navClick(() => go("services"))}>
              {copy.navigation.services}
            </a>{" "}
            ·{" "}
            <a href={viewPaths.industries} onClick={navClick(() => go("industries"))}>
              {copy.navigation.industries}
            </a>{" "}
            ·{" "}
            <a href={viewPaths.about} onClick={navClick(() => go("about"))}>
              {copy.navigation.about}
            </a>{" "}
            ·{" "}
            <a href={viewPaths.guideChatgptGdpr} onClick={navClick(() => go("guideChatgptGdpr"))}>
              {copy.navigation.guideChatgptGdpr}
            </a>{" "}
            ·{" "}
            <a href={viewPaths.vsPresidio} onClick={navClick(() => go("vsPresidio"))}>
              {copy.navigation.vsPresidio}
            </a>
          </p>
        </article>
      </main>
    </>
  )
}
