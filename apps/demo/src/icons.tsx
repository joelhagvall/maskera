import type { ReactElement, ReactNode, SVGProps } from "react"
import { AGENT_LOGO_PATHS, type AgentLogoId, BROWSER_LOGO_PATHS } from "./browserLogos"
import type { BrowserId } from "./extensionBrowsers"

type IconProps = SVGProps<SVGSVGElement> & { size?: number }

/** Shared wrapper: all icons are 24×24 line drawings using currentColor. */
function Svg({ size = 16, children, ...rest }: IconProps & { children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...rest}
    >
      {children}
    </svg>
  )
}

// --- brand mark ---------------------------------------------------------

/**
 * maskera logomark: redacted text (two bars) inside placeholder brackets, the
 * shape of the product's own output, `[PERSONNUMMER_1]`.
 */
export function MaskeraMark({ size = 22, ...rest }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" {...rest}>
      <path
        d="M9 4H6v16h3"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M15 4h3v16h-3"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <rect x="8.5" y="8.7" width="7" height="2.3" rx="1.15" fill="currentColor" />
      <rect x="8.5" y="13" width="4.6" height="2.3" rx="1.15" fill="currentColor" />
    </svg>
  )
}

// --- domain icons -------------------------------------------------------

const HealthIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 8v8M8 12h8" />
  </Svg>
)

const LawIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M12 4v16M9 20h6" />
    <path d="M6 7h12" />
    <circle cx="12" cy="4" r="1" />
    <path d="M6 7 4 12h4zM18 7l-2 5h4z" />
  </Svg>
)

const HrIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect x="3" y="7" width="18" height="12" rx="2" />
    <path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
    <path d="M3 12h18" />
  </Svg>
)

const SupportIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M5 13v-2a7 7 0 0 1 14 0v2" />
    <rect x="3" y="13" width="3.5" height="6" rx="1.5" />
    <rect x="17.5" y="13" width="3.5" height="6" rx="1.5" />
    <path d="M19 19a4 4 0 0 1-4 3h-2" />
  </Svg>
)

const MailAlertIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M3 6h13v12H3z" />
    <path d="m3 7 6.5 5L16 7" />
    <path d="M20 5v6M20 14v.5" />
  </Svg>
)

const LandmarkIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M12 3 21 8H3z" />
    <path d="M4 21h16" />
    <path d="M5 11v7M9.5 11v7M14.5 11v7M19 11v7" />
  </Svg>
)

// --- ui icons -----------------------------------------------------------

export const PencilIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M5 19l-1 1 1-4L16 5l3 3L8 19z" />
    <path d="M14 7l3 3" />
  </Svg>
)

export const ArrowUpRightIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M7 17 17 7" />
    <path d="M8 7h9v9" />
  </Svg>
)

export const EyeIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7S2 12 2 12Z" />
    <circle cx="12" cy="12" r="3" />
  </Svg>
)

export const CopyIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect x="9" y="9" width="11" height="11" rx="2" />
    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
  </Svg>
)

export const PauseIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M9 5v14M15 5v14" />
  </Svg>
)

export const PlayIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M8 5.5v13l10-6.5z" />
  </Svg>
)

export const CheckIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="m4 12.5 5 5L20 6.5" />
  </Svg>
)

const ChatIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M4 5h16v11H9l-4 4v-4H4z" />
    <path d="M8 10h8M8 13h5" />
  </Svg>
)

/* Browser chrome for the hero's window frame. */
export const LockIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect x="5" y="11" width="14" height="10" rx="2" />
    <path d="M8 11V8a4 4 0 0 1 8 0v3" />
  </Svg>
)

export const ChevronLeftIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="m15 18-6-6 6-6" />
  </Svg>
)

export const ChevronRightIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="m9 18 6-6-6-6" />
  </Svg>
)

export const KeyIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="7.5" cy="8.5" r="3.5" />
    <path d="M10 11l8 8M15 16l2-2M18 19l2-2" />
  </Svg>
)

export const ReceiptIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M5 3v18l2.5-1.5L10 21l2-1.5L14 21l2.5-1.5L19 21V3H5Z" />
    <path d="M8.5 8h7M8.5 12h7M8.5 16h4" />
  </Svg>
)

const BrowserWindowIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <path d="M3 9h18M7 6.5h.01M10 6.5h.01" />
  </Svg>
)

const TerminalIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <path d="m8 10 3 2.5L8 15M13 15h4" />
  </Svg>
)

const CodeBracesIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="m8 7-4 5 4 5M16 7l4 5-4 5M13.5 5l-3 14" />
  </Svg>
)

/* Theme toggle pair: the moon shows in light mode (click for dark), the sun
   in dark mode (click for light). Same paths as app.maskera.dev's toggle. */
export const MoonIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z" />
  </Svg>
)

export const SunIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="12" cy="12" r="4" />
    <path d="M12 2v2m0 16v2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M2 12h2m16 0h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
  </Svg>
)

// --- browser logos ------------------------------------------------------

/* Monochrome brand marks filled with currentColor so they follow the theme
   like the line icons above. Path data lives in browserLogos.ts. */
function BrowserLogo({ size = 16, browser, ...rest }: IconProps & { browser: BrowserId }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      {...rest}
    >
      <path d={BROWSER_LOGO_PATHS[browser]} />
    </svg>
  )
}

export const BROWSER_ICONS: Record<BrowserId, (p: IconProps) => ReactElement> = {
  chrome: (p) => <BrowserLogo {...p} browser="chrome" />,
  edge: (p) => <BrowserLogo {...p} browser="edge" />,
  firefox: (p) => <BrowserLogo {...p} browser="firefox" />,
  safari: (p) => <BrowserLogo {...p} browser="safari" />,
}

const AGENT_STACK_ITEMS: readonly { id: AgentLogoId; fill: string }[] = [
  { id: "claude", fill: "#D97757" },
  { id: "openai", fill: "currentColor" },
  { id: "cursor", fill: "currentColor" },
  { id: "opencode", fill: "currentColor" },
]

/** Overlapping circular coding-agent marks used inside agent-prompt CTAs. */
export function AgentLogoStack() {
  return (
    <span className="agent-logo-stack" aria-hidden="true">
      {AGENT_STACK_ITEMS.map(({ id, fill }) => (
        <span key={id} className="agent-logo-badge">
          <svg viewBox="0 0 24 24" fill={fill} aria-hidden="true">
            <path d={AGENT_LOGO_PATHS[id]} />
          </svg>
        </span>
      ))}
    </span>
  )
}

// --- mapping: scenario id -> icon ---------------------------------------

export const DOMAIN_ICONS: Record<string, (p: IconProps) => ReactElement> = {
  vard: HealthIcon,
  juridik: LawIcon,
  hr: HrIcon,
  kontext: ChatIcon,
  support: SupportIcon,
  klagomal: MailAlertIcon,
  kommun: LandmarkIcon,
  fritext: PencilIcon,
}

export const TRACK_ICONS: Record<string, (p: IconProps) => ReactElement> = {
  extension: BrowserWindowIcon,
  agents: TerminalIcon,
  sdk: CodeBracesIcon,
}
