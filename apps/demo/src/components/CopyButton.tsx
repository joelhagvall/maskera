import { type ReactNode, useEffect, useRef, useState } from "react"
import strings from "../i18n"
import { CheckIcon, CopyIcon } from "../icons"

/**
 * Copy-to-clipboard button with the shared copied-state machinery. The base
 * className gets " copied" appended while the confirmation shows.
 */
export function CopyButton({
  text,
  className,
  iconSize = 13,
  iconPosition = "start",
  leading,
  ariaLabel,
  title,
  label,
  copiedLabel,
  disabled,
}: {
  text: string
  className: string
  iconSize?: number
  iconPosition?: "start" | "end"
  leading?: ReactNode
  ariaLabel?: string
  title?: string
  label?: string
  copiedLabel?: string
  disabled?: boolean
}) {
  type CopyLifecycle = "idle" | "copied"
  const [status, setStatus] = useState<CopyLifecycle>("idle")
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      clearTimeout(timer.current)
    }
  }, [])

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      return // clipboard unavailable (permissions/insecure context): keep quiet
    }
    if (!mountedRef.current) return
    setStatus("copied")
    clearTimeout(timer.current)
    timer.current = setTimeout(() => {
      if (mountedRef.current) setStatus("idle")
    }, 1500)
  }

  const copied = status === "copied"

  const idleText = label ?? strings.copyButton.copy
  const doneText = copiedLabel ?? strings.copyButton.copied
  const icon = copied ? <CheckIcon size={iconSize} /> : <CopyIcon size={iconSize} />

  return (
    <button
      type="button"
      className={`${className}${copied ? " copied" : ""}`}
      onClick={copy}
      disabled={disabled}
      aria-label={ariaLabel ? (copied ? doneText : ariaLabel) : undefined}
      title={title}
    >
      {leading}
      {iconPosition === "start" ? icon : null}
      <span aria-live="polite">{copied ? doneText : idleText}</span>
      {iconPosition === "end" ? icon : null}
    </button>
  )
}
