import type { ReactNode } from "react"
import { GITHUB, HF_MODEL } from "../constants"
import copy from "../i18n"
import { ArrowUpRightIcon } from "../icons"
import { portalUrl } from "../portal"
import { navClick, type View, viewPaths } from "../routing"
import { loadView } from "../views"

type FooterLink = { view: View; anchor?: string; label: string } | { href: string; label: string }

/**
 * The site footer: three columns of links. Internal pages navigate in-app
 * through `go` and warm their code chunk on hover or focus; external links
 * open in a new tab.
 */
export function Footer({
  go,
  goSection,
}: {
  go: (view: View) => void
  goSection?: (view: View, id: string) => void
}) {
  const columns: { heading: string; links: FooterLink[] }[] = [
    {
      heading: copy.footer.columns.product,
      links: [
        { view: "services", label: copy.navigation.services },
        { view: "docs", label: copy.navigation.docs },
        { view: "accuracy", label: copy.navigation.accuracy },
        { view: "vsPresidio", label: copy.navigation.vsPresidio },
        { href: portalUrl("/login", "footer_portal"), label: copy.footer.portal },
      ],
    },
    {
      heading: copy.footer.columns.trust,
      links: [
        { view: "security", label: copy.navigation.security },
        { view: "security", anchor: "vad-maskeras", label: copy.outputCard.coverageLink },
        { view: "security", anchor: "dpo", label: copy.security.dpoTitle },
        { view: "privacy", label: copy.navigation.privacyPolicy },
      ],
    },
    {
      heading: copy.footer.columns.project,
      links: [
        { href: GITHUB, label: copy.footer.openSource },
        { href: HF_MODEL, label: copy.footer.modelLink },
        { href: "/whitepaper.pdf", label: copy.footer.whitepaper },
        { view: "security", anchor: "kontakt", label: copy.security.contactTitle },
      ],
    },
  ]

  const renderLink = (link: FooterLink): ReactNode => {
    if ("href" in link) {
      return (
        <a href={link.href} target="_blank" rel="noreferrer">
          {link.label}
          <ArrowUpRightIcon size={12} />
        </a>
      )
    }
    const warm = () => {
      void loadView(link.view)
    }
    const href = link.anchor ? `${viewPaths[link.view]}#${link.anchor}` : viewPaths[link.view]
    return (
      <a
        className="footer-link"
        href={href}
        onMouseEnter={warm}
        onFocus={warm}
        onClick={navClick(() =>
          link.anchor && goSection ? goSection(link.view, link.anchor) : go(link.view),
        )}
      >
        {link.label}
      </a>
    )
  }

  return (
    <footer className="footer">
      <nav className="footer-grid" aria-label={copy.footer.navLabel}>
        {columns.map((column) => (
          <div key={column.heading} className="footer-col">
            <p className="footer-heading">{column.heading}</p>
            <ul>
              {column.links.map((link) => (
                <li key={link.label}>{renderLink(link)}</li>
              ))}
            </ul>
          </div>
        ))}
      </nav>
      <p className="footer-row footer-credit">
        {copy.footer.creditPrefix}{" "}
        <a href="https://hagvall-labs.com" target="_blank" rel="noreferrer">
          {copy.footer.author}
        </a>
        .
      </p>
    </footer>
  )
}
