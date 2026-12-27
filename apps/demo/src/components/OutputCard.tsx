import type { RedactResult } from "@maskera/core"
import type { ImageRedactionBoxInfo, ManualRedactionBox } from "@maskera/files"
import { lazy, memo, Suspense, useEffect, useState } from "react"
import copy from "../i18n"
import { ArrowUpRightIcon, KeyIcon, ReceiptIcon } from "../icons"
import type { SurrogateResult } from "../privacyLab"
import { C413_MODEL_SHA256, sha256HexLocal } from "../receiptCrypto"
import { navClick, viewPaths } from "../routing"
import { RedactedText, SurrogateText } from "../segments"
import { CopyButton } from "./CopyButton"
import { TryStep } from "./TryStep"

const ImageRedactionPreview = lazy(() =>
  import("./ImageRedactionPreview").then((m) => ({ default: m.ImageRedactionPreview })),
)

export type OutputMode = "placeholders" | "surrogates"

function RestoreMap({ map }: { map: Record<string, string> }) {
  return (
    <div className="map" id="restore-map">
      <p className="map-note">{copy.outputCard.restoreMapNote}</p>
      <table lang="sv" translate="no">
        <tbody>
          {Object.entries(map).map(([token, value]) => (
            <tr key={token}>
              <td className="map-token">{token}</td>
              <td className="arrow">→</td>
              <td>{value}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function C413ReceiptPanel({
  redactedCount,
  payloadHash,
  analyzing,
  modelUsed,
}: {
  redactedCount: number
  /** `undefined` while computing, `null` if Web Crypto SHA-256 is unavailable, else 64-char hex. */
  payloadHash: string | null | undefined
  analyzing: boolean
  modelUsed: boolean
}) {
  const statusText = analyzing
    ? copy.outputCard.receiptStatusAnalyzing
    : modelUsed
      ? copy.outputCard.receiptStatusOk
      : copy.outputCard.receiptStatusRulesOnly
  const modelText = analyzing
    ? copy.outputCard.receiptComputing
    : modelUsed
      ? `${C413_MODEL_SHA256.slice(0, 12)}…${C413_MODEL_SHA256.slice(-8)}`
      : copy.outputCard.receiptModelNotUsed
  const shortPayload =
    analyzing || payloadHash === undefined
      ? copy.outputCard.receiptComputing
      : payloadHash === null
        ? copy.outputCard.receiptHashUnavailable
        : `${payloadHash.slice(0, 12)}…${payloadHash.slice(-8)}`

  return (
    <div className="map receipt-panel" id="c413-receipt">
      <p className="map-note">
        {copy.outputCard.receiptNotePrefix} (
        <a href={copy.outputCard.receiptRulingUrl} target="_blank" rel="noreferrer">
          {copy.outputCard.receiptRulingLabel}
          <ArrowUpRightIcon size={12} className="map-note-icon" />
        </a>
        ). {copy.outputCard.receiptNoteSuffix}
      </p>
      <table>
        <tbody>
          <tr>
            <td className="map-token">{copy.outputCard.receiptStatusLabel}</td>
            <td>{statusText}</td>
          </tr>
          <tr>
            <td className="map-token">{copy.outputCard.receiptKeyLabel}</td>
            <td>{copy.outputCard.receiptKeyValue}</td>
          </tr>
          <tr>
            <td className="map-token">{copy.outputCard.receiptDirectLabel}</td>
            <td>{redactedCount}</td>
          </tr>
          <tr>
            <td className="map-token">{copy.outputCard.receiptPayloadLabel}</td>
            <td translate="no">{shortPayload}</td>
          </tr>
          <tr>
            <td className="map-token">{copy.outputCard.receiptModelLabel}</td>
            <td translate="no">{modelText}</td>
          </tr>
        </tbody>
      </table>
    </div>
  )
}

export const OutputCard = memo(function OutputCard({
  result,
  analyzing,
  analyzedPercent = null,
  modelUsed = true,
  invalidPnrs,
  showMap,
  onToggleMap,
  onCoverage,
  outputMode = "placeholders",
  onChangeOutputMode,
  surrogateResult = null,
  canDownloadFile,
  previewOnly,
  textPending,
  downloadingFile,
  waitingForModel,
  downloadBlocked,
  downloadError,
  onDownloadFile,
  imagePreview,
}: {
  result: RedactResult
  analyzing: boolean
  analyzedPercent?: number | null
  modelUsed?: boolean
  invalidPnrs: string[]
  /** Owned by App so the toggle survives scenario switches. */
  showMap: boolean
  onToggleMap: () => void
  /** Client-side navigation to the "Vad maskeras?" section on the transparency page. */
  onCoverage: () => void
  outputMode?: OutputMode
  onChangeOutputMode?: (mode: OutputMode) => void
  surrogateResult?: SurrogateResult | null
  canDownloadFile?: boolean
  previewOnly?: boolean
  textPending?: boolean
  downloadingFile?: boolean
  waitingForModel?: boolean
  downloadBlocked?: boolean
  downloadError?: string | null
  onDownloadFile?: () => void
  imagePreview?: {
    bytes: Uint8Array
    mimeType: string
    autoBoxes: readonly ImageRedactionBoxInfo[]
    manualBoxes: readonly ManualRedactionBox[]
    onAddManualBox: (box: ManualRedactionBox) => void
    onUndoManualBox: () => void
    onClearManualBoxes: () => void
  } | null
}) {
  const [showReceipt, setShowReceipt] = useState(false)
  const [payloadHashState, setPayloadHashState] = useState<{
    text: string
    hash: string | null
  } | null>(null)

  const useSurrogates = outputMode === "surrogates" && surrogateResult !== null
  const displayText = useSurrogates ? surrogateResult.text : result.text
  const fileResult = canDownloadFile || previewOnly || imagePreview
  const showActions = displayText && !fileResult && !textPending
  const activeMap = useSurrogates ? surrogateResult.map : result.map
  const currentPayloadHash =
    payloadHashState?.text === displayText ? payloadHashState.hash : undefined

  useEffect(() => {
    if (!showReceipt || !showActions || analyzing) return
    let cancelled = false
    void sha256HexLocal(displayText).then((hash) => {
      if (!cancelled) setPayloadHashState({ text: displayText, hash })
    })
    return () => {
      cancelled = true
    }
  }, [showReceipt, displayText, showActions, analyzing])

  const unique = Object.keys(activeMap).length
  const count = result.redactions.length + (imagePreview?.manualBoxes.length ?? 0)
  const downloadLabel = downloadingFile
    ? copy.outputCard.downloadingFile
    : waitingForModel
      ? copy.outputCard.waitingForModel
      : copy.outputCard.downloadFile

  const showModeToggle = Boolean(onChangeOutputMode && unique > 0)
  const modeToggle = showModeToggle ? (
    <fieldset className="try-toggle">
      <legend className="sr-only">{copy.outputCard.modeLabel}</legend>
      <button
        type="button"
        aria-pressed={outputMode === "placeholders"}
        onClick={() => onChangeOutputMode?.("placeholders")}
      >
        {copy.outputCard.modePlaceholders}
      </button>
      <button
        type="button"
        aria-pressed={outputMode === "surrogates"}
        onClick={() => onChangeOutputMode?.("surrogates")}
      >
        {copy.outputCard.modeSurrogates}
      </button>
    </fieldset>
  ) : null

  return (
    <TryStep
      n={2}
      label={
        <>
          {copy.outputCard.title} · {count}{" "}
          {count === 1 ? copy.outputCard.singularCount : copy.outputCard.pluralCount}
          {analyzing ? (
            <span className="try-busy">
              {" "}
              · {copy.outputCard.analyzing}
              {analyzedPercent !== null ? <span className="pct"> {analyzedPercent}%</span> : null}
            </span>
          ) : null}{" "}
          {modeToggle}
        </>
      }
      action={
        showActions || canDownloadFile ? (
          <span className="try-actions">
            {canDownloadFile && onDownloadFile ? (
              <button
                type="button"
                className="clear file-download-btn"
                disabled={analyzing || downloadingFile || waitingForModel || downloadBlocked}
                onClick={onDownloadFile}
              >
                {downloadLabel}
              </button>
            ) : null}
            {showActions ? (
              // Until the model is done, names it would mask can still be in the text.
              <CopyButton text={displayText} className="clear copy" disabled={analyzing} />
            ) : null}
          </span>
        ) : null
      }
    >
      {imagePreview ? (
        <Suspense fallback={null}>
          <ImageRedactionPreview
            imageBytes={imagePreview.bytes}
            mimeType={imagePreview.mimeType}
            autoBoxes={imagePreview.autoBoxes}
            manualBoxes={imagePreview.manualBoxes}
            onAddManualBox={imagePreview.onAddManualBox}
            onUndoManualBox={imagePreview.onUndoManualBox}
            onClearManualBoxes={imagePreview.onClearManualBoxes}
          />
        </Suspense>
      ) : null}

      <div className={`output ${analyzing ? "analyzing" : ""}`} lang="sv" translate="no">
        {useSurrogates ? (
          <SurrogateText
            text={displayText}
            replacements={surrogateResult.replacements}
            tokenToSurrogate={surrogateResult.tokenToSurrogate}
          />
        ) : (
          <RedactedText text={displayText} />
        )}
      </div>

      {previewOnly ? (
        <p className="checksum-note file-warning">{copy.outputCard.previewOnly}</p>
      ) : null}
      {downloadError ? (
        <p className="checksum-note file-warning" role="alert">
          {downloadError}
        </p>
      ) : null}

      {/* Exempelnumret i texten nedan är ett av Skatteverkets reserverade testpersonnummer
          (öppna data, spärrat från att någonsin tilldelas en verklig person),
          så demon uppmanar aldrig någon att skriva in ett riktigt nummer. */}
      {invalidPnrs.length > 0 && (
        <p className="checksum-note">
          <span className="checksum-value">{invalidPnrs.join(", ")}</span>{" "}
          {invalidPnrs.length === 1
            ? copy.outputCard.invalidPersonnummerSingular
            : copy.outputCard.invalidPersonnummerPlural}{" "}
          {copy.outputCard.testPersonnummerCta}
        </p>
      )}

      {/* The moment someone wonders why a value was (or was not) masked is
          right here, so the coverage page is one click away from the result. */}
      <div className="card-links">
        {unique > 0 && (
          <button
            type="button"
            className="link"
            aria-expanded={showMap}
            aria-controls="restore-map"
            onClick={onToggleMap}
          >
            <KeyIcon size={13} />
            {showMap ? copy.outputCard.hideKey : copy.outputCard.showKey} ({unique})
          </button>
        )}
        {showActions ? (
          <button
            type="button"
            className="link"
            aria-expanded={showReceipt}
            aria-controls="c413-receipt"
            onClick={() => setShowReceipt((v) => !v)}
          >
            <ReceiptIcon size={13} />
            {showReceipt ? copy.outputCard.hideReceipt : copy.outputCard.showReceipt}
          </button>
        ) : null}
        <a
          className="link"
          href={`${viewPaths.transparency}#vad-maskeras`}
          onClick={navClick(onCoverage)}
        >
          {copy.outputCard.coverageLink}
        </a>
      </div>
      {unique > 0 && (showMap ? <RestoreMap map={activeMap} /> : <div id="restore-map" hidden />)}
      {showActions &&
        (showReceipt ? (
          <C413ReceiptPanel
            redactedCount={count}
            payloadHash={currentPayloadHash}
            analyzing={analyzing}
            modelUsed={modelUsed}
          />
        ) : (
          <div id="c413-receipt" hidden />
        ))}
    </TryStep>
  )
})
