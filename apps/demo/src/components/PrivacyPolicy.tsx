import copy from "../i18n"
import { ArrowUpRightIcon } from "../icons"
import { linkify } from "../linkify"
import { portalUrl } from "../portal"
import { navClick, type View, viewPaths } from "../routing"
import { TopBar } from "./TopBar"

export function PrivacyPolicy({
  go,
  goSection,
}: {
  go: (view: View) => void
  goSection?: (view: View, id: string) => void
}) {
  const jump = (view: View, id: string) => (goSection ? goSection(view, id) : go(view))
  return (
    <>
      <header>
        <TopBar current="privacy" go={go} />
      </header>
      <main id="main-content">
        <article className="prose">
          <h1>{copy.privacy.title}</h1>
          <p className="prose-lede">{copy.privacy.lede}</p>
          <ul>
            {copy.privacy.items.map((item) => (
              <li key={item.title}>
                <strong>{item.title}:</strong> {linkify(item.body, { go })}
              </li>
            ))}
          </ul>
          <p className="prose-body">
            {copy.privacy.extensionNote}{" "}
            <a
              href={portalUrl("/extension/privacy", "privacy_extension_policy")}
              target="_blank"
              rel="noreferrer"
            >
              {copy.privacy.extensionCta}
              <ArrowUpRightIcon size={13} />
            </a>
            .
          </p>
          <p className="prose-body">
            <a
              href={`${viewPaths.security}#kontakt`}
              onClick={navClick(() => jump("security", "kontakt"))}
            >
              {copy.security.contactTitle}
            </a>{" "}
            ·{" "}
            <a href="https://hagvall-labs.com" target="_blank" rel="noreferrer">
              {copy.privacy.contactCta}
              <ArrowUpRightIcon size={13} />
            </a>
          </p>
          <p className="prose-foot">{copy.privacy.updated}</p>
        </article>
      </main>
    </>
  )
}
