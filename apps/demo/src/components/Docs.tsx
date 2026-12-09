import type { ReactNode } from "react"
import { GITHUB, HF_MODEL, NPM_MCP, NPM_NER } from "../constants"
import { DOCTOR_COMMAND, doctorSample } from "../doctorSample"
import copy from "../i18n"
import { ArrowUpRightIcon } from "../icons"
import { linkify } from "../linkify"
import { navClick, type View, viewPaths } from "../routing"
import { AgentPromptCard } from "./AgentPromptCard"
import { ArchitectureFigure } from "./ArchitectureFigure"
import { Code } from "./CodeSnippet"
import { InstallTabs } from "./InstallTabs"
import { PageToc } from "./PageToc"
import { TopBar } from "./TopBar"

interface DocsTable {
  headers: readonly string[]
  rows: readonly (readonly string[])[]
}

interface DocsSection {
  id: string
  title: string
  body?: string
  bullets?: readonly string[]
  codeLabel?: string
  code?: string
  table?: DocsTable
}

interface DocsPageData {
  title: string
  lede: string
  verifyTitle: string
  verifyBody: string
  doctorRoot: string
  sections: readonly DocsSection[]
}

// CLI flags and URL query parameters (--no-raw-restore, ?read_only=1) must not
// break at their inner hyphen or after the "?", or a reader copies half a flag.
const FLAG = /(?:--|\?)[\w-]+(?:=\w+)?/g

/** Docs prose with every flag and query parameter kept on one line. */
export function keepFlagsWhole(text: string): ReactNode[] {
  const nodes: ReactNode[] = []
  let last = 0
  for (const m of text.matchAll(FLAG)) {
    if (m.index > last) nodes.push(text.slice(last, m.index))
    nodes.push(
      <span key={m.index} className="no-break">
        {m[0]}
      </span>,
    )
    last = m.index + m[0].length
  }
  if (last < text.length) nodes.push(text.slice(last))
  return nodes
}

function formatDocsText(text: string, go: (view: View) => void): ReactNode[] {
  return linkify(text, { go, formatText: keepFlagsWhole })
}

export function DocsOverview({
  go,
  onCoverage,
}: {
  go: (view: View) => void
  onCoverage: () => void
}) {
  const data = copy.docs.overview as DocsPageData
  const tocItems = data.sections.map((section) => ({
    href: `#${section.id}`,
    label: section.title,
  }))
  const afterSection: Partial<Record<string, ReactNode>> = {
    "valj-lage": <ArchitectureFigure onCoverage={onCoverage} />,
    sdk: (
      <>
        <InstallTabs />
        <Code languageLabel={copy.developerApi.sharedLanguageLabel}>
          {copy.developerApi.codeExample}
        </Code>
      </>
    ),
  }

  return (
    <>
      <header>
        <TopBar current="docs" go={go} />
      </header>

      <main id="main-content">
        <article className="prose prose-with-toc docs-page">
          <h1>{data.title}</h1>
          <p className="prose-lede">{formatDocsText(data.lede, go)}</p>

          <PageToc items={tocItems} />

          <AgentPromptCard />

          <aside className="docs-verify" aria-labelledby="docs-verify-title">
            <p id="docs-verify-title" className="docs-verify-title">
              {data.verifyTitle}
            </p>
            <p>{formatDocsText(data.verifyBody, go)}</p>
            <Code languageLabel="Terminal" output={doctorSample(data.doctorRoot)}>
              {DOCTOR_COMMAND}
            </Code>
          </aside>

          {data.sections.map((section) => (
            <section key={section.id} aria-labelledby={section.id}>
              <h2 id={section.id}>{section.title}</h2>
              {section.body ? (
                <p className="prose-body">{formatDocsText(section.body, go)}</p>
              ) : null}
              {section.bullets && section.bullets.length > 0 ? (
                <ul>
                  {section.bullets.map((bullet) => (
                    <li key={bullet}>{formatDocsText(bullet, go)}</li>
                  ))}
                </ul>
              ) : null}
              {section.table ? (
                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        {section.table.headers.map((header) => (
                          <th key={header} scope="col">
                            {header}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {section.table.rows.map((row) => (
                        <tr key={row[0]}>
                          {row.map((cell, idx) => {
                            const header = section.table?.headers[idx]
                            return (
                              <td key={`${row[0]}-${header ?? cell}`} data-label={header}>
                                {formatDocsText(cell, go)}
                              </td>
                            )
                          })}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : null}
              {section.code ? (
                <Code languageLabel={section.codeLabel ?? "Terminal"}>{section.code}</Code>
              ) : null}
              {afterSection[section.id]}
            </section>
          ))}

          <nav className="prose-foot foot-links" aria-label={copy.docs.resourcesLabel}>
            <ul>
              <li>
                <a href={viewPaths.demo} onClick={navClick(() => go("demo"))}>
                  {copy.accuracy.demoCta}
                </a>
              </li>
              <li>
                <a href={viewPaths.services} onClick={navClick(() => go("services"))}>
                  {copy.navigation.services}
                </a>
              </li>
              <li>
                <a href={viewPaths.accuracy} onClick={navClick(() => go("accuracy"))}>
                  {copy.navigation.accuracy}
                </a>
              </li>
              <li>
                <a href={viewPaths.vsPresidio} onClick={navClick(() => go("vsPresidio"))}>
                  {copy.navigation.vsPresidio}
                </a>
              </li>
              <li>
                <a href="/setup-prompt.md" target="_blank" rel="noreferrer">
                  {copy.docs.setupPromptCta}
                  <ArrowUpRightIcon size={13} />
                </a>
              </li>
              <li>
                <a href="/llms.txt" target="_blank" rel="noreferrer">
                  {copy.docs.llmsCta}
                  <ArrowUpRightIcon size={13} />
                </a>
              </li>
              <li>
                <a href={NPM_MCP} target="_blank" rel="noreferrer">
                  {copy.developerApi.mcpNpmCta}
                  <ArrowUpRightIcon size={13} />
                </a>
              </li>
              <li>
                <a href={NPM_NER} target="_blank" rel="noreferrer">
                  {copy.developerApi.npmCta}
                  <ArrowUpRightIcon size={13} />
                </a>
              </li>
              <li>
                <a href={GITHUB} target="_blank" rel="noreferrer">
                  {copy.developerApi.githubCta}
                  <ArrowUpRightIcon size={13} />
                </a>
              </li>
              <li>
                <a href={HF_MODEL} target="_blank" rel="noreferrer">
                  {copy.developerApi.modelCta}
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
