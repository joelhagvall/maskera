import copy, { activeLocale, hasLocale, type Locale, loadLocale, setActiveLocale } from "../i18n"
import { type View, viewPath } from "../meta"
import { navClick } from "../routing"

export function LanguageToggle({ current }: { current: View }) {
  const nextLocale: Locale = activeLocale === "sv" ? "en" : "sv"
  // location.hash is user-controlled; keep it only when it is a plain anchor
  // id (all in-page anchors are, e.g. #main-content, #vad-maskeras), so the
  // value can never carry anything else into href/pushState.
  const rawHash = typeof window === "undefined" ? "" : window.location.hash
  const hash = /^#[A-Za-z][\w-]*$/.test(rawHash) ? rawHash : ""
  const href = `${viewPath(current, nextLocale)}${hash}`

  const switchLanguage = () => {
    const commit = () => {
      window.history.pushState(null, "", href)
      setActiveLocale(nextLocale)
    }
    if (hasLocale(nextLocale)) {
      commit()
      return
    }
    void loadLocale(nextLocale)
      .then(commit)
      .catch(() => {})
  }

  return (
    <a
      className="ghlink language-toggle"
      href={href}
      hrefLang={nextLocale}
      lang={nextLocale}
      aria-label={copy.language.switchLabel}
      title={copy.language.switchLabel}
      onClick={navClick(switchLanguage)}
    >
      {copy.language.switchCode}
    </a>
  )
}
