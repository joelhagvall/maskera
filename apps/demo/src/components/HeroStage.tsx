import { memo, type ReactNode } from "react"
import {
  AGENT_CONNECTOR,
  AGENT_SCENE,
  CODE_SCENE,
  HERO_POPUP_HEIGHT,
  HERO_POPUP_SIZES,
  HERO_POPUP_WIDTH,
  HERO_PREVIEW_SIZES,
  HERO_SCENE,
  HERO_SCENE_WIDTH,
  HERO_STAGES,
  heroPopupPath,
  heroPopupSrcSet,
  heroScenePath,
  heroSceneSrcSet,
  placeholderCount,
  restoreMap,
  type HeroStage as Stage,
} from "../heroScenes"
import { highlight } from "../highlight"
import copy from "../i18n"
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  LockIcon,
  MaskeraMark,
  PauseIcon,
  PencilIcon,
  PlayIcon,
} from "../icons"
import { RedactedText, RestoredText } from "../segments"
import { useAutoAdvance } from "../useAutoAdvance"

/** The npm calls the code scene shows: the package README's redact call, then restore. */
const CODE_LINES = [
  { id: "import", text: 'import { createNerRecognizer, redactWithNer } from "maskera"' },
  { id: "gap-1", text: "" },
  { id: "create", text: "const recognizer = createNerRecognizer()" },
  { id: "redact", text: "const { text, restore } = await redactWithNer(input, { recognizer })" },
  { id: "gap-2", text: "" },
  { id: "reply", text: "const reply = await yourModel(text)" },
  { id: "restore", text: "restore(reply)" },
] as const

const HIGHLIGHTED_CODE_LINES = CODE_LINES.map((entry) => ({
  id: entry.id,
  nodes: highlight(entry.text),
}))
const AGENT_RESTORE_MAP = restoreMap(AGENT_SCENE.prompt, AGENT_SCENE.masked)
const AGENT_PLACEHOLDER_COUNT = String(placeholderCount(AGENT_SCENE.masked))
const CODE_RESTORE_MAP = restoreMap(CODE_SCENE.prompt, CODE_SCENE.masked)

/**
 * The hero stage: one task (HERO_SCENE) shown in the browser extension, in an
 * AI agent calling Maskera's MCP tools and in your own code, with the same
 * sentence and the same placeholders. The scenes share one grid cell, so the
 * stage keeps the tallest one's height and never jumps on switch. Only the
 * shown scene reaches assistive tech and the tab order. The stage stays light
 * in both themes, like the extension capture it starts with.
 */
export function HeroStage() {
  const stage = copy.header.stage
  // Phones give each scene its own height (styles.css), so a switch there
  // would move the page under the reader: no rotation at that width.
  const { index, select, playing, toggle, setHold } = useAutoAdvance(HERO_STAGES.length, {
    stillOn: "(max-width: 720px)",
  })
  const scenes: Record<Stage, ReactNode> = {
    browser: <BrowserScene />,
    agent: <AgentScene />,
    code: <CodeScene />,
  }

  return (
    <figure
      className="hero-product"
      onMouseEnter={() => setHold("hover", true)}
      onMouseLeave={() => setHold("hover", false)}
      onFocus={() => setHold("focus", true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setHold("focus", false)
        }
      }}
    >
      <figcaption className="hero-scene-bar">
        <fieldset className="tabs">
          <legend className="sr-only">{stage.label}</legend>
          {HERO_STAGES.map((id, i) => (
            <button
              key={id}
              type="button"
              className={`tab${i === index ? " on" : ""}`}
              aria-pressed={i === index}
              onClick={() => select(i)}
            >
              {stage.tabs[id]}
            </button>
          ))}
        </fieldset>
        <button
          type="button"
          className="hero-stage-play"
          aria-pressed={!playing}
          aria-label={playing ? stage.pause : stage.play}
          title={playing ? stage.pause : stage.play}
          onClick={toggle}
        >
          {playing ? <PauseIcon size={14} /> : <PlayIcon size={14} />}
        </button>
      </figcaption>
      {/* data-playing slows the crossfade for the timer's switches; a scene
          the visitor picks stops rotation and so swaps quickly. */}
      <div className="hero-stage" data-playing={playing || undefined}>
        {HERO_STAGES.map((id, i) => (
          <div
            key={id}
            className={`hero-stage-scene${i === index ? " is-active" : ""}`}
            data-stage={id}
            aria-hidden={i === index ? undefined : true}
            inert={i !== index}
          >
            {scenes[id]}
          </div>
        ))}
      </div>
    </figure>
  )
}

/**
 * One scene of the stage on its own, as the product page shows it next to
 * the product it depicts. Same components as the hero, so the two pages never
 * show the product differently; images load lazily below the fold.
 */
export function ProductScene({ stage }: { stage: Stage }) {
  const scenes: Record<Stage, ReactNode> = {
    browser: <BrowserScene lazy />,
    agent: <AgentScene />,
    code: <CodeScene />,
  }
  return (
    <figure className="product-scene" data-stage={stage}>
      {scenes[stage]}
    </figure>
  )
}

/** 1x1 transparent GIF used as the mobile <source> so phones skip downloading the hidden popup capture. */
const TRANSPARENT_PIXEL =
  "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"

/**
 * The real extension capture (fictional test data) in a plain browser
 * window, with the popup opened from the Maskera toolbar icon over the page's
 * empty right side so it never covers the text.
 */
const BrowserScene = memo(function BrowserScene({ lazy = false }: { lazy?: boolean }) {
  const text = copy.header
  return (
    <div className="hero-window">
      <div className="hero-window-bar" aria-hidden="true">
        <span className="hero-window-dots">
          <span />
          <span />
          <span />
        </span>
        <span className="hero-window-nav">
          <ChevronLeftIcon size={15} />
          <ChevronRightIcon size={15} />
        </span>
        <span className="hero-window-url">
          <LockIcon size={12} />
          {text.productLabel}
        </span>
        <span className="hero-window-ext">
          <MaskeraMark size={15} />
        </span>
      </div>
      <div className="hero-window-page">
        <div className="hero-scenes">
          <img
            className="hero-preview"
            src={heroScenePath(HERO_SCENE.id)}
            srcSet={heroSceneSrcSet(HERO_SCENE.id)}
            sizes={HERO_PREVIEW_SIZES}
            width={HERO_SCENE_WIDTH}
            height={HERO_SCENE.height}
            alt={text.stage.browserAlt}
            fetchPriority={lazy ? undefined : "high"}
            loading={lazy ? "lazy" : undefined}
            decoding="async"
          />
        </div>
        <picture className="hero-popup-picture">
          <source media="(max-width: 720px)" srcSet={TRANSPARENT_PIXEL} />
          <img
            className="hero-popup"
            src={heroPopupPath()}
            srcSet={heroPopupSrcSet()}
            sizes={HERO_POPUP_SIZES}
            width={HERO_POPUP_WIDTH}
            height={HERO_POPUP_HEIGHT}
            alt={text.productPopupAlt}
            loading={lazy ? "lazy" : undefined}
            decoding="async"
          />
        </picture>
      </div>
    </div>
  )
})

/**
 * A neutral coding-agent window (the genre of desktop agent apps, no real
 * product's look): a thread list, the run with Maskera as a connector and a
 * changed file. The agent calls `maskera_read_file`, which masks the file
 * before the model sees it; the model writes the decision with placeholders
 * through `maskera_write_file`, which restores them locally before the file
 * is written. Those are the real @maskera/mcp tool names, so the scene is
 * what a user sees in their agent.
 */
const AgentScene = memo(function AgentScene() {
  const agent = copy.header.stage.agent
  return (
    <div className="hero-window stage-window">
      <div className="stage-window-bar" aria-hidden="true">
        <span className="hero-window-dots">
          <span />
          <span />
          <span />
        </span>
        <span className="stage-window-title">{agent.windowLabel}</span>
      </div>
      <div className="agent-body">
        <div className="agent-side">
          <p className="agent-new-thread">
            <PencilIcon size={13} />
            {agent.newThread}
          </p>
          <p>{agent.threadsLabel}</p>
          <ul>
            {agent.threads.map((thread, i) => (
              <li key={thread} className={i === 0 ? "is-current" : undefined}>
                {thread}
              </li>
            ))}
          </ul>
        </div>
        <div className="agent-chat">
          <p className="agent-message">{agent.userMessage}</p>
          <ConnectorCall
            tool="maskera_read_file"
            status={agent.maskedCount.replace("{count}", AGENT_PLACEHOLDER_COUNT)}
          >
            <p className="agent-connector-label">{agent.request}</p>
            <dl className="agent-connector-args">
              <dt>{AGENT_CONNECTOR.readArg}</dt>
              <dd>{AGENT_SCENE.files.read}</dd>
            </dl>
            <p className="agent-connector-label">{agent.modelSees}</p>
            <p className="agent-connector-result">
              <RedactedText text={AGENT_SCENE.masked} />
            </p>
          </ConnectorCall>
          <p className="agent-reply">{agent.plan}</p>
          <ConnectorCall tool="maskera_write_file" status={agent.writeRestored} />
          <div className="agent-diff">
            <p className="agent-diff-head">{AGENT_SCENE.files.write}</p>
            <p className="agent-diff-line">
              <span className="agent-diff-gutter" aria-hidden="true">
                +
              </span>
              <span>
                <RestoredText text={AGENT_SCENE.reply} map={AGENT_RESTORE_MAP} />
              </span>
            </p>
          </div>
          <p className="agent-reply">{agent.done}</p>
          <div className="agent-composer" aria-hidden="true">
            <span>{agent.composer}</span>
            <span className="agent-composer-bar">
              <span className="agent-connector-chip">
                <ConnectorLogo />
                {AGENT_CONNECTOR.name}
              </span>
              <span className="agent-composer-send">↑</span>
            </span>
          </div>
        </div>
      </div>
      <p className="stage-window-foot">
        <span>{agent.worksWith}</span>
      </p>
    </div>
  )
})

/** Maskera's mark on the dark tile agents show next to a connector's name. */
function ConnectorLogo() {
  return (
    <span className="agent-connector-logo">
      <MaskeraMark size={13} />
    </span>
  )
}

/**
 * One MCP tool call as desktop agents show a connector: the connector's logo
 * and name, the tool's real @maskera/mcp name, a status and a chevron. With
 * children it is shown open, with the request and what the model got.
 */
function ConnectorCall({
  tool,
  status,
  children,
}: {
  tool: string
  status: string
  children?: ReactNode
}) {
  return (
    <div className="agent-connector">
      <p className="agent-connector-head">
        <ConnectorLogo />
        <span className="agent-connector-title">
          <strong>{AGENT_CONNECTOR.name}</strong> <span className="agent-call-name">{tool}</span>
        </span>
        <span className="agent-connector-status">{status}</span>
        <ChevronRightIcon size={13} className={children ? "is-open" : undefined} />
      </p>
      {children && <div className="agent-connector-body">{children}</div>}
    </div>
  )
}

/** The npm package in your own code: the calls, what the model gets, and the reply restored. */
const CodeScene = memo(function CodeScene() {
  const code = copy.header.stage.code
  return (
    <div className="hero-window stage-window">
      <div className="stage-window-bar" aria-hidden="true">
        <span className="hero-window-dots">
          <span />
          <span />
          <span />
        </span>
        <span className="stage-window-title">{code.fileLabel}</span>
      </div>
      <div className="hero-code">
        <pre tabIndex={0}>
          <code>
            {HIGHLIGHTED_CODE_LINES.map((entry) => (
              <span key={entry.id} className="code-line">
                {entry.nodes}
              </span>
            ))}
          </code>
        </pre>
        <div className="hero-code-output">
          <p className="agent-tool-label">{code.outputLabel}</p>
          <p className="hero-code-text">
            <RedactedText text={CODE_SCENE.masked} />
          </p>
          <p className="agent-tool-label">{code.restoredLabel}</p>
          <p className="hero-code-text">
            <RestoredText text={CODE_SCENE.reply} map={CODE_RESTORE_MAP} />
          </p>
        </div>
      </div>
      <p className="stage-window-foot">
        <span>{code.note}</span>
      </p>
    </div>
  )
})
