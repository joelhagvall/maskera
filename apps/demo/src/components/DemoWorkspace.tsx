import type { Redaction } from "@maskera/core"
import type { ImageRedactionBoxInfo, ManualRedactionBox } from "@maskera/files"
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react"
import { DEMO_ANCHOR } from "../constants"
import type { LoadedDemoFile } from "../fileRedaction"
import { invalidPersonnummer } from "../hints"
import copy, { activeLocale } from "../i18n"
import { applySurrogates } from "../privacyLab"
import { navClick, type View, viewPaths } from "../routing"
import { getScenarios, OWN_TEXT_ID, type Scenario } from "../scenarios"
import { type ModelActivation, useSwedishNer } from "../useSwedishNer"
import { useWhenNear } from "../useWhenNear"
import { Controls } from "./Controls"
import { Header } from "./Header"
import { HomeClosing, HomeProof, HomeTracks, HomeTrust } from "./HomeTracks"
import { InputCard } from "./InputCard"
import { OutputCard, type OutputMode } from "./OutputCard"
import { RestoreDemo } from "./RestoreDemo"

export type RestoreVisibilityState = "hidden" | "visible" | "holding_visible"

/**
 * Pure hysteresis state machine for the restore card: stays visible while the
 * worker is still answering for a new text (interim rules-only output can be
 * empty before NER adds names), and hides once a non-pending result has no
 * tokens to restore.
 */
export function transitionRestoreVisibility(
  state: RestoreVisibilityState,
  input: { hasTokens: boolean; pending: boolean },
): RestoreVisibilityState {
  if (input.hasTokens) return "visible"
  if (input.pending) {
    return state === "visible" || state === "holding_visible" ? "holding_visible" : "hidden"
  }
  return "hidden"
}

export function isRestoreVisible(state: RestoreVisibilityState): boolean {
  return state === "visible" || state === "holding_visible"
}

export interface DemoWorkspaceProps {
  go: (next: View) => void
  goSection: (next: View, anchor: string) => void
  onCoverage: () => void
  requestedScenarioId: string | null
  onRequestedScenarioConsumed: () => void
}

/**
 * Interactive local-masking demo view, code-split into its own chunk so
 * content pages (/tjanster, /traffsakerhet, /docs, etc.) never download
 * the rules engine or NER worker glue unless the visitor enters the demo.
 */
export function DemoWorkspace({
  go,
  goSection,
  onCoverage,
  requestedScenarioId,
  onRequestedScenarioConsumed,
}: DemoWorkspaceProps) {
  const scenarios = getScenarios()
  const [activeId, setActiveId] = useState(() => {
    if (requestedScenarioId && scenarios.some((s) => s.id === requestedScenarioId)) {
      return requestedScenarioId
    }
    return scenarios[0].id
  })
  const active = scenarios.find((scenario) => scenario.id === activeId) ?? scenarios[0]
  const [text, setText] = useState<string>(active.text)
  const [mapOpen, setMapOpen] = useState(false)
  const [outputMode, setOutputMode] = useState<OutputMode>("placeholders")
  const [loadedFile, setLoadedFile] = useState<LoadedDemoFile | null>(null)
  const [manualBoxes, setManualBoxes] = useState<ManualRedactionBox[]>([])
  const [fileLoading, setFileLoading] = useState(false)
  const [fileError, setFileError] = useState<string | null>(null)
  const [downloadingFile, setDownloadingFile] = useState(false)
  const [downloadError, setDownloadError] = useState<string | null>(null)
  const lastDownloadUrlRef = useRef<string | null>(null)
  const fileLoadSeqRef = useRef(0)
  const computeBoxesFnRef = useRef<
    ((loaded: LoadedDemoFile, redactions: readonly Redaction[]) => ImageRedactionBoxInfo[]) | null
  >(null)

  useEffect(() => {
    return () => {
      fileLoadSeqRef.current += 1
      if (lastDownloadUrlRef.current) {
        URL.revokeObjectURL(lastDownloadUrlRef.current)
        lastDownloadUrlRef.current = null
      }
    }
  }, [])
  // Dormant until the visitor heads for the demo: the model (about 40 MB) is
  // only fetched when the demo comes within 200 px of the viewport or is used.
  // The demo sits about 1 500 px down, so a 1080p or 1440p window does not
  // trigger it on load.
  const [modelActivation, setModelActivation] = useState<ModelActivation>({ status: "dormant" })
  const activateModel = useCallback(
    () =>
      setModelActivation((current) =>
        current.status === "dormant" ? { status: "active", attempt: 1 } : current,
      ),
    [],
  )
  const demoRef = useWhenNear(activateModel, "200px 0px")

  const deferredText = useDeferredValue(text)
  // Every example text is analyzed in the background once the model is ready,
  // so picking an example shows the model's placeholders at once.
  const exampleTexts = useMemo(
    () => scenarios.map((scenario) => scenario.text).filter(Boolean),
    [scenarios],
  )
  const ner = useSwedishNer(deferredText, modelActivation, exampleTexts)
  const invalidPnrs = useMemo(
    () => invalidPersonnummer(deferredText, ner.result.redactions),
    [deferredText, ner.result.redactions],
  )
  const surrogateResult = useMemo(
    () =>
      outputMode === "surrogates" && Object.keys(ner.result.map).length > 0
        ? applySurrogates(ner.result, { seed: active.id })
        : null,
    [outputMode, ner.result, active.id],
  )

  const hasTokens = Object.keys(ner.result.map).length > 0
  const [restoreVisibility, setRestoreVisibility] = useState<RestoreVisibilityState>(() =>
    hasTokens ? "visible" : "hidden",
  )
  const nextRestoreVisibility = transitionRestoreVisibility(restoreVisibility, {
    hasTokens,
    pending: ner.pending,
  })
  if (nextRestoreVisibility !== restoreVisibility) {
    setRestoreVisibility(nextRestoreVisibility)
  }
  const showRestore = isRestoreVisible(nextRestoreVisibility)

  useEffect(() => {
    if (!requestedScenarioId) return
    const target = scenarios.find((scenario) => scenario.id === requestedScenarioId)
    if (target) {
      fileLoadSeqRef.current += 1
      setFileLoading(false)
      setLoadedFile(null)
      setManualBoxes([])
      setFileError(null)
      setDownloadError(null)
      setActiveId(target.id)
      setText(target.text)
    }
    onRequestedScenarioConsumed()
  }, [requestedScenarioId, scenarios, onRequestedScenarioConsumed])

  function pick(s: Scenario) {
    fileLoadSeqRef.current += 1
    setFileLoading(false)
    setActiveId(s.id)
    setText(s.text)
    setLoadedFile(null)
    setManualBoxes([])
    setFileError(null)
    setDownloadError(null)
    activateModel()
  }

  function edit(next: string) {
    setText(next)
    if (next === "") {
      fileLoadSeqRef.current += 1
      setFileLoading(false)
      setLoadedFile(null)
      setManualBoxes([])
      setFileError(null)
      setDownloadError(null)
    }
    activateModel()
  }

  async function handleSelectFile(file: File) {
    const reqId = fileLoadSeqRef.current + 1
    fileLoadSeqRef.current = reqId
    setFileLoading(true)
    setLoadedFile(null)
    setFileError(null)
    setDownloadError(null)
    setManualBoxes([])
    activateModel()
    try {
      const mod = await import("../fileRedaction")
      computeBoxesFnRef.current = mod.computeImagePreviewBoxes
      const extracted = await mod.loadBrowserFile(file)
      if (fileLoadSeqRef.current !== reqId) return
      setLoadedFile(extracted)
      setText(extracted.text)
    } catch {
      if (fileLoadSeqRef.current !== reqId) return
      setLoadedFile(null)
      setFileError(copy.inputCard.fileError)
    } finally {
      if (fileLoadSeqRef.current === reqId) {
        setFileLoading(false)
      }
    }
  }

  function handleClearFile() {
    fileLoadSeqRef.current += 1
    setFileLoading(false)
    setLoadedFile(null)
    setManualBoxes([])
    setFileError(null)
    setDownloadError(null)
    setActiveId(OWN_TEXT_ID)
    setText("")
  }

  const autoPreviewBoxes = useMemo(() => {
    if (loadedFile?.format !== "image" || !computeBoxesFnRef.current) return []
    return computeBoxesFnRef.current(loadedFile, ner.result.redactions)
  }, [loadedFile, ner.result.redactions])

  const handleAddManualBox = useCallback((box: ManualRedactionBox) => {
    setManualBoxes((prev) => [...prev, box])
  }, [])

  const handleUndoManualBox = useCallback(() => {
    setManualBoxes((prev) => prev.slice(0, -1))
  }, [])

  const handleClearManualBoxes = useCallback(() => {
    setManualBoxes([])
  }, [])

  const waitingForModel =
    loadedFile !== null &&
    ner.status !== "error" &&
    (ner.status === "loading" || ner.status === "idle" || ner.pending)
  const modelFailedForFile = loadedFile !== null && ner.status === "error"
  const scannedPagesForFile = loadedFile !== null && loadedFile.scannedPages.length > 0
  const fileDownloadBlocked = modelFailedForFile || scannedPagesForFile

  async function handleDownloadFile() {
    if (
      !loadedFile ||
      fileLoading ||
      waitingForModel ||
      fileDownloadBlocked ||
      ner.status !== "ready"
    )
      return
    const reqId = fileLoadSeqRef.current
    setDownloadingFile(true)
    setDownloadError(null)
    try {
      const mod = await import("../fileRedaction")
      const precomputed = text === loadedFile.text && !ner.pending ? ner.result : null
      const output = await mod.buildRedactedBrowserFile(
        loadedFile,
        ner.redactText,
        precomputed,
        manualBoxes,
      )
      if (fileLoadSeqRef.current !== reqId) return
      if (lastDownloadUrlRef.current) {
        URL.revokeObjectURL(lastDownloadUrlRef.current)
      }
      const url = URL.createObjectURL(output.blob)
      lastDownloadUrlRef.current = url
      const anchor = document.createElement("a")
      anchor.href = url
      anchor.download = output.fileName
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
    } catch {
      if (fileLoadSeqRef.current === reqId) {
        setDownloadError(copy.outputCard.downloadError)
      }
    } finally {
      if (fileLoadSeqRef.current === reqId) {
        setDownloadingFile(false)
      }
    }
  }

  function retryModel() {
    setModelActivation((current) => ({
      status: "active",
      attempt: current.status === "active" ? current.attempt + 1 : 1,
    }))
  }

  return (
    <>
      <Header go={go} goSection={goSection} onPrefetchDemo={activateModel} />
      <main id="main-content">
        <HomeProof go={go} />
        <HomeTracks goSection={goSection} />
        <div className="home-try-head" ref={demoRef}>
          <h2 id={DEMO_ANCHOR}>{copy.demo.tryTitle}</h2>
          {/* The examples are Swedish; say why where English readers meet them. */}
          {activeLocale === "en" ? <p>{copy.demo.languageNote}</p> : null}
        </div>
        <Controls
          activeId={loadedFile || fileLoading ? "" : activeId}
          onPick={pick}
          phase={ner.phase}
          status={ner.status}
          progress={ner.progress}
          analyzing={ner.analyzing}
          onRetryModel={retryModel}
        />
        <ol className="try-steps">
          <InputCard
            tagline={active.tagline}
            text={text}
            redactions={ner.result.redactions}
            onChange={edit}
            attachedFile={
              loadedFile
                ? {
                    name: loadedFile.name,
                    format: loadedFile.format,
                    totalPages: loadedFile.totalPages,
                    scannedPages: loadedFile.scannedPages,
                    ocrApplied: loadedFile.ocrApplied,
                  }
                : null
            }
            fileLoading={fileLoading}
            fileError={fileError}
            onSelectFile={handleSelectFile}
            onClearFile={handleClearFile}
          />
          <OutputCard
            result={ner.result}
            analyzing={ner.analyzing}
            invalidPnrs={invalidPnrs}
            showMap={mapOpen}
            onToggleMap={() => setMapOpen((v) => !v)}
            onCoverage={onCoverage}
            outputMode={outputMode}
            onChangeOutputMode={setOutputMode}
            surrogateResult={surrogateResult}
            canDownloadFile={loadedFile !== null}
            downloadingFile={downloadingFile}
            waitingForModel={waitingForModel}
            downloadBlocked={fileDownloadBlocked}
            downloadError={
              downloadError ??
              (modelFailedForFile
                ? copy.outputCard.downloadModelRequired
                : scannedPagesForFile && loadedFile
                  ? copy.inputCard.scannedWarning.replace(
                      "{pages}",
                      loadedFile.scannedPages.join(", "),
                    )
                  : null)
            }
            onDownloadFile={handleDownloadFile}
            imagePreview={
              loadedFile && loadedFile.format === "image"
                ? {
                    bytes: loadedFile.bytes,
                    mimeType: loadedFile.mimeType,
                    autoBoxes: autoPreviewBoxes,
                    manualBoxes,
                    onAddManualBox: handleAddManualBox,
                    onUndoManualBox: handleUndoManualBox,
                    onClearManualBoxes: handleClearManualBoxes,
                  }
                : null
            }
          />
          {showRestore && (
            // A file gets the generic reply, woven from its own placeholders;
            // the scenario replies only fit their own example texts.
            <RestoreDemo
              key={`${loadedFile ? "file" : active.id}-${outputMode}`}
              result={ner.result}
              scenarioId={loadedFile ? undefined : active.id}
              surrogateResult={surrogateResult}
            />
          )}
        </ol>
        <p className="exnote">
          {copy.demo.testDataNote}{" "}
          <a href={viewPaths.testdata} onClick={navClick(() => go("testdata"))}>
            {copy.demo.testDataCta}
          </a>
        </p>
        <HomeTrust go={go} />
        <HomeClosing go={go} goSection={goSection} />
      </main>
    </>
  )
}
