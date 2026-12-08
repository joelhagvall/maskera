import type { RedactResult } from "@maskera/core"
import type { ImageRedactionBoxInfo, ManualRedactionBox } from "@maskera/files"
import copy from "../i18n"
import { navClick, viewPaths } from "../routing"
import { RedactedText } from "../segments"
import { CopyButton } from "./CopyButton"
import { ImageRedactionPreview } from "./ImageRedactionPreview"
import { TryStep } from "./TryStep"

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

export function OutputCard({
  result,
  analyzing,
  invalidPnrs,
  showMap,
  onToggleMap,
  onCoverage,
  canDownloadFile,
  downloadingFile,
  waitingForModel,
  downloadBlocked,
  downloadError,
  onDownloadFile,
  imagePreview,
}: {
  result: RedactResult
  analyzing: boolean
  invalidPnrs: string[]
  /** Owned by App so the toggle survives scenario switches. */
  showMap: boolean
  onToggleMap: () => void
  /** Client-side navigation to the "Vad maskeras?" section on the transparency page. */
  onCoverage: () => void
  canDownloadFile?: boolean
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
  const unique = Object.keys(result.map).length
  const count = result.redactions.length + (imagePreview?.manualBoxes.length ?? 0)
  const downloadLabel = downloadingFile
    ? copy.outputCard.downloadingFile
    : waitingForModel
      ? copy.outputCard.waitingForModel
      : copy.outputCard.downloadFile

  return (
    <TryStep
      n={2}
      label={
        <>
          {copy.outputCard.title} · {count}{" "}
          {count === 1 ? copy.outputCard.singularCount : copy.outputCard.pluralCount}
          {analyzing ? <span className="try-busy"> · {copy.outputCard.analyzing}</span> : null}
        </>
      }
      action={
        result.text || canDownloadFile ? (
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
            {result.text ? <CopyButton text={result.text} className="clear copy" /> : null}
          </span>
        ) : null
      }
    >
      {imagePreview ? (
        <ImageRedactionPreview
          imageBytes={imagePreview.bytes}
          mimeType={imagePreview.mimeType}
          autoBoxes={imagePreview.autoBoxes}
          manualBoxes={imagePreview.manualBoxes}
          onAddManualBox={imagePreview.onAddManualBox}
          onUndoManualBox={imagePreview.onUndoManualBox}
          onClearManualBoxes={imagePreview.onClearManualBoxes}
        />
      ) : null}

      <div className={`output ${analyzing ? "analyzing" : ""}`} lang="sv" translate="no">
        <RedactedText text={result.text} />
      </div>

      {canDownloadFile && !downloadBlocked ? (
        <p className="file-verified-note">{copy.outputCard.fileVerifiedNote}</p>
      ) : null}

      {downloadError ? (
        <p className="checksum-note file-warning" role="alert">
          {downloadError}
        </p>
      ) : null}

      {/* 19900101-2385 är ett av Skatteverkets reserverade testpersonnummer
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
            {showMap ? copy.outputCard.hideKey : copy.outputCard.showKey} ({unique})
          </button>
        )}
        <a
          className="link"
          href={`${viewPaths.transparency}#vad-maskeras`}
          onClick={navClick(onCoverage)}
        >
          {copy.outputCard.coverageLink}
        </a>
      </div>
      {unique > 0 && (showMap ? <RestoreMap map={result.map} /> : <div id="restore-map" hidden />)}
    </TryStep>
  )
}
