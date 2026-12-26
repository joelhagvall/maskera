import { lstat, mkdir, open, readdir, readFile, readlink, realpath, stat } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { type FileFormat, snapshotFileBytes } from "@maskera/files"
import { writeLocalFile } from "./localFiles.js"
import { getSharedOcrProviderAsync } from "./ocr.js"

const MAX_FILE_BYTES = 2 * 1024 * 1024 // 2 MiB plain-text ceiling
const MAX_DOCUMENT_BYTES = 25 * 1024 * 1024 // 25 MiB PDF / DOCX / XLSX ceiling
const SEARCH_PEEK_THRESHOLD_BYTES = 65_536
const SEARCH_PEEK_BYTES = 1024
const WALK_STAT_CONCURRENCY = 16
const MAX_SYMLINK_HOPS = 40
const DEFAULT_LIST_MAX_ENTRIES = 200
const HARD_LIST_MAX_ENTRIES = 1_000
const DEFAULT_LIST_MAX_DEPTH = 6
const HARD_LIST_MAX_DEPTH = 12
const DEFAULT_SEARCH_MAX_MATCHES = 50
const HARD_SEARCH_MAX_MATCHES = 200
const DEFAULT_SEARCH_MAX_FILES = 500
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true })

const SKIP_DIRS = new Set([".git", "node_modules", "dist", "dist-ssr", ".next", ".turbo"])

let filesPkgPromise: Promise<typeof import("@maskera/files")> | null = null
function loadFilesPkg(): Promise<typeof import("@maskera/files")> {
  if (!filesPkgPromise) {
    filesPkgPromise = import("@maskera/files")
  }
  return filesPkgPromise
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

export interface ListedFile {
  path: string
  bytes: number
}

export interface SearchMatch {
  path: string
  line: number
  lineText: string
}

export interface ReadDocumentResult {
  resolvedPath: string
  content: string
  bytes: number
  format: FileFormat
  mimeType: string
  metadataFields: string[]
  warnings: string[]
  scannedPages: number[]
  totalPages?: number
  ocrApplied?: boolean
}

export interface FileGuard {
  readonly allowedRoots: readonly string[]
  readText(filePath: string): Promise<{ resolvedPath: string; content: string; bytes: number }>
  readDocument(filePath: string, options?: { ocr?: boolean }): Promise<ReadDocumentResult>
  readBytes(
    filePath: string,
    options?: { maxBytes?: number },
  ): Promise<{ resolvedPath: string; bytes: Uint8Array }>
  writeText(
    filePath: string,
    content: string,
    options?: { overwrite?: boolean },
  ): Promise<{ resolvedPath: string; bytes: number }>
  writeBytes(
    filePath: string,
    bytes: Uint8Array,
    options?: { overwrite?: boolean; maxBytes?: number },
  ): Promise<{ resolvedPath: string; bytes: number }>
  listFiles(
    dirPath?: string,
    options?: { maxEntries?: number; maxDepth?: number },
  ): Promise<{ root: string; files: ListedFile[]; truncated: boolean }>
  searchFiles(
    query: string,
    options?: { path?: string; caseSensitive?: boolean; maxMatches?: number; maxFiles?: number },
  ): Promise<{
    root: string
    scannedFiles: number
    matches: SearchMatch[]
    truncated: boolean
    /** Searched PDFs with pages that have little or no text, and may be images. */
    possiblyUnsearched?: Array<{ path: string; pages: number }>
  }>
}

const DIR_NAME_COLLATOR = new Intl.Collator()
const SEARCH_READ_CONCURRENCY = 8

function isWithinRoot(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

async function resolveExistingAncestor(
  target: string,
): Promise<{ ancestor: string; tail: string }> {
  let current = resolve(target)
  const segments: string[] = []
  for (;;) {
    try {
      const real = await realpath(current)
      return { ancestor: real, tail: segments.reverse().join(sep) }
    } catch {
      const parent = dirname(current)
      if (parent === current) {
        throw new Error(`Cannot resolve path "${target}".`)
      }
      segments.push(relative(parent, current))
      current = parent
    }
  }
}

/**
 * Resolves a destination path while following any dangling or live symlinks
 * step by step so a dangling symlink inside an allowed root pointing outside
 * can never bypass the root boundary on write.
 */
async function resolveCanonicalTarget(target: string): Promise<string> {
  let current = resolve(target)
  for (let hop = 0; hop < MAX_SYMLINK_HOPS; hop++) {
    const { ancestor, tail } = await resolveExistingAncestor(current)
    const candidate = tail ? resolve(ancestor, tail) : ancestor
    try {
      const info = await lstat(candidate)
      if (!info.isSymbolicLink()) {
        return candidate
      }
      const linkTarget = await readlink(candidate)
      current = resolve(dirname(candidate), linkTarget)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return candidate
      }
      throw err
    }
  }
  throw new Error(`Too many symlink hops while resolving "${target}".`)
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

/**
 * Confines file reads, writes, directory listings, and searches to explicitly
 * allowed local directories, resolving symlinks to prevent path-traversal
 * escapes and rejecting binary or oversized files.
 */
export function createFileGuard(roots: readonly string[] = [process.cwd()]): FileGuard {
  const rawRoots = Object.freeze(
    (roots.length > 0 ? roots : [process.cwd()]).map((root) => resolve(root)),
  )
  let canonicalRootsPromise: Promise<string[]> | null = null

  function getCanonicalRoots(): Promise<string[]> {
    if (!canonicalRootsPromise) {
      canonicalRootsPromise = Promise.all(
        rawRoots.map(async (root) => {
          const abs = resolve(root)
          try {
            return await realpath(abs)
          } catch {
            // Canonicalize through the nearest existing ancestor so a root
            // created after startup under a symlinked parent (e.g. /tmp ->
            // /private/tmp on macOS) matches realpath() once created.
            try {
              const { ancestor, tail } = await resolveExistingAncestor(abs)
              return tail ? resolve(ancestor, tail) : ancestor
            } catch {
              return abs
            }
          }
        }),
      )
    }
    return canonicalRootsPromise
  }

  function resolveAgainstBase(filePath: string): string {
    const trimmed = filePath.trim()
    if (!trimmed) throw new Error("Path must not be empty.")
    return isAbsolute(trimmed) ? resolve(trimmed) : resolve(rawRoots[0] ?? process.cwd(), trimmed)
  }

  async function resolveAllowedDirectory(dirPath?: string): Promise<{
    rootsList: string[]
    baseDir: string
  }> {
    const rootsList = await getCanonicalRoots()
    const targetRaw = dirPath?.trim()
      ? resolveAgainstBase(dirPath)
      : resolve(rawRoots[0] ?? process.cwd())
    const { ancestor, tail } = await resolveExistingAncestor(targetRaw)
    const candidateReal = tail ? resolve(ancestor, tail) : ancestor
    if (!rootsList.some((root) => isWithinRoot(root, candidateReal))) {
      throw new Error(
        `Access denied: "${dirPath ?? targetRaw}" is outside allowed workspace roots (${rootsList.join(", ")}).`,
      )
    }
    const real =
      tail === ""
        ? ancestor
        : await realpath(targetRaw).catch(() => {
            throw new Error(`Directory not found: "${dirPath ?? targetRaw}".`)
          })
    if (tail !== "" && !rootsList.some((root) => isWithinRoot(root, real))) {
      throw new Error(
        `Access denied: "${dirPath ?? targetRaw}" is outside allowed workspace roots (${rootsList.join(", ")}).`,
      )
    }
    const info = await stat(real)
    if (!info.isDirectory()) {
      throw new Error(`"${dirPath ?? targetRaw}" is not a directory.`)
    }
    return { rootsList, baseDir: real }
  }

  async function walkFiles(
    baseDir: string,
    rootsList: readonly string[],
    maxEntries: number,
    maxDepth: number,
  ): Promise<{
    files: Array<{ relPath: string; realPath: string; bytes: number }>
    truncated: boolean
  }> {
    const files: Array<{ relPath: string; realPath: string; bytes: number }> = []
    const visitedDirs = new Set<string>([baseDir])
    let truncated = false

    type ResolvedEntry =
      | { kind: "dir"; real: string }
      | { kind: "file"; full: string; real: string; bytes: number }
      | null

    async function visit(dir: string, depth: number): Promise<void> {
      if (truncated) return
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
      entries.sort((a, b) => DIR_NAME_COLLATOR.compare(a.name, b.name))

      const filtered = entries.filter((e) => !(e.isDirectory() && SKIP_DIRS.has(e.name)))

      // Batch stat()/realpath() with bounded concurrency, consuming each batch
      // immediately so large directories stop stat()ing as soon as maxEntries is hit.
      for (let start = 0; start < filtered.length; start += WALK_STAT_CONCURRENCY) {
        if (truncated) return
        const end = Math.min(filtered.length, start + WALK_STAT_CONCURRENCY)
        const batchLen = end - start
        const batch: ResolvedEntry[] = new Array(batchLen).fill(null)
        await Promise.all(
          filtered.slice(start, end).map(async (entry, offset) => {
            const full = join(dir, entry.name)
            const needsRealpath =
              entry.isSymbolicLink() || (!entry.isFile() && !entry.isDirectory())
            let real: string
            if (needsRealpath) {
              try {
                real = await realpath(full)
              } catch {
                return
              }
              if (!rootsList.some((root) => isWithinRoot(root, real))) return
            } else {
              // `dir` is already canonicalized within `rootsList` and `entry` is not a symlink.
              real = full
            }

            if (entry.isDirectory()) {
              batch[offset] = { kind: "dir", real }
              return
            }

            let info: Awaited<ReturnType<typeof stat>>
            try {
              info = await stat(real)
            } catch {
              return
            }
            if (info.isDirectory()) {
              if (!SKIP_DIRS.has(entry.name)) {
                batch[offset] = { kind: "dir", real }
              }
              return
            }
            if (info.isFile()) {
              batch[offset] = { kind: "file", full, real, bytes: info.size }
            }
          }),
        )

        for (let i = 0; i < batchLen; i++) {
          if (truncated) return
          const item = batch[i]
          if (!item) continue
          if (item.kind === "dir") {
            if (depth < maxDepth && !visitedDirs.has(item.real)) {
              visitedDirs.add(item.real)
              await visit(item.real, depth + 1)
            }
            continue
          }
          if (files.length >= maxEntries) {
            truncated = true
            return
          }
          const relPath = relative(baseDir, item.full).split(sep).join("/")
          files.push({ relPath, realPath: item.real, bytes: item.bytes })
        }
      }
    }

    await visit(baseDir, 0)
    return { files, truncated }
  }

  async function resolveReadableFile(
    filePath: string,
    maxBytes: number,
  ): Promise<{ resolvedPath: string; buffer: Buffer }> {
    const rootsList = await getCanonicalRoots()
    const candidate = resolveAgainstBase(filePath)
    const { ancestor, tail } = await resolveExistingAncestor(candidate)
    const candidateReal = tail ? resolve(ancestor, tail) : ancestor
    if (!rootsList.some((root) => isWithinRoot(root, candidateReal))) {
      throw new Error(
        `Access denied: "${filePath}" is outside allowed workspace roots (${rootsList.join(", ")}).`,
      )
    }
    const real =
      tail === ""
        ? ancestor
        : await realpath(candidate).catch(() => {
            throw new Error(`File not found: "${filePath}".`)
          })
    if (tail !== "" && !rootsList.some((root) => isWithinRoot(root, real))) {
      throw new Error(
        `Access denied: "${filePath}" is outside allowed workspace roots (${rootsList.join(", ")}).`,
      )
    }
    const info = await stat(real)
    if (!info.isFile()) {
      throw new Error(`"${filePath}" is not a regular file.`)
    }
    if (info.size > maxBytes) {
      throw new Error(
        `File "${filePath}" is ${info.size} bytes (max ${maxBytes} bytes for local redaction).`,
      )
    }
    const buffer = await readFile(real)
    return { resolvedPath: real, buffer }
  }

  async function writeCheckedBytes(
    filePath: string,
    data: Uint8Array | string,
    options: { overwrite?: boolean; maxBytes: number; encoding?: "utf8" },
  ): Promise<{ resolvedPath: string; bytes: number }> {
    // Pin the caller's bytes synchronously before yielding so later buffer
    // mutations cannot alter what gets written.
    if (typeof data !== "string") data = snapshotFileBytes(data, options.maxBytes, "Output")
    const rootsList = await getCanonicalRoots()
    const candidate = resolveAgainstBase(filePath)
    const targetReal = await resolveCanonicalTarget(candidate)
    if (!rootsList.some((root) => isWithinRoot(root, targetReal))) {
      throw new Error(
        `Access denied: "${filePath}" is outside allowed workspace roots (${rootsList.join(", ")}).`,
      )
    }
    const bytes = typeof data === "string" ? Buffer.byteLength(data, "utf8") : data.byteLength
    if (bytes > options.maxBytes) {
      throw new Error(`Output exceeds max allowed size (${options.maxBytes} bytes).`)
    }
    // Verify the deepest existing ancestor is inside allowedRoots BEFORE
    // creating any parent directories so a symlinked parent can never create
    // directories outside the workspace.
    const parentTarget = dirname(targetReal)
    const canonicalParent = await resolveCanonicalTarget(parentTarget)
    if (!rootsList.some((root) => isWithinRoot(root, canonicalParent))) {
      throw new Error(
        `Access denied: "${filePath}" is outside allowed workspace roots (${rootsList.join(", ")}).`,
      )
    }
    await mkdir(canonicalParent, { recursive: true })
    const parentReal = await realpath(canonicalParent)
    if (!rootsList.some((root) => isWithinRoot(root, parentReal))) {
      throw new Error(
        `Access denied: "${filePath}" is outside allowed workspace roots (${rootsList.join(", ")}).`,
      )
    }
    await writeLocalFile(targetReal, data, Boolean(options.overwrite)).catch(
      (err: NodeJS.ErrnoException) => {
        if (err.code === "EEXIST") {
          throw new Error(`File already exists: "${filePath}". Pass overwrite=true to replace it.`)
        }
        throw err
      },
    )
    return { resolvedPath: targetReal, bytes }
  }

  return {
    allowedRoots: rawRoots,

    async readText(filePath: string) {
      const { resolvedPath, buffer } = await resolveReadableFile(filePath, MAX_FILE_BYTES)
      if (buffer.includes(0)) {
        throw new Error(`"${filePath}" appears to be a binary file; only UTF-8 text is supported.`)
      }
      let content: string
      try {
        content = UTF8_DECODER.decode(buffer)
      } catch {
        throw new Error(
          `"${filePath}" is not valid UTF-8 text; convert it to UTF-8 before redacting.`,
        )
      }
      return {
        resolvedPath,
        content,
        bytes: buffer.byteLength,
      }
    },

    async readDocument(filePath: string, readOpts?: { ocr?: boolean }) {
      const { resolvedPath, buffer } = await resolveReadableFile(filePath, MAX_DOCUMENT_BYTES)
      const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
      const { detectFileFormat, extractFileText } = await loadFilesPkg()
      const detected = detectFileFormat(bytes, resolvedPath)
      if (detected.format === "text" && buffer.byteLength > MAX_FILE_BYTES) {
        throw new Error(
          `File "${filePath}" is ${buffer.byteLength} bytes (max ${MAX_FILE_BYTES} bytes for local text redaction).`,
        )
      }
      if (detected.format === "binary") {
        if (!buffer.includes(0)) {
          throw new Error(
            `"${filePath}" is not valid UTF-8 text; convert it to UTF-8 before redacting.`,
          )
        }
        throw new Error(
          `"${filePath}" appears to be an unsupported binary file (${detected.mimeType}); supported formats are UTF-8 text, PDF, DOCX, XLSX, and PNG/JPEG/WebP/GIF/BMP images.`,
        )
      }
      const useOcr = detected.format === "image" || readOpts?.ocr === true
      const extracted = await extractFileText(bytes, {
        fileName: resolvedPath,
        maxBytes: MAX_DOCUMENT_BYTES,
        ...(useOcr
          ? {
              ocrProvider: await getSharedOcrProviderAsync(),
              ocrScannedPdfPages: readOpts?.ocr === true,
            }
          : {}),
      })
      return {
        resolvedPath,
        content: extracted.text,
        bytes: buffer.byteLength,
        format: extracted.format,
        mimeType: extracted.mimeType,
        metadataFields: Object.keys(extracted.metadata),
        warnings: extracted.warnings,
        scannedPages: extracted.scannedPages,
        totalPages: extracted.totalPages,
        ...(extracted.ocrApplied ? { ocrApplied: true } : {}),
      }
    },

    async readBytes(filePath: string, options = {}) {
      const maxBytes = options.maxBytes ?? MAX_DOCUMENT_BYTES
      const { resolvedPath, buffer } = await resolveReadableFile(filePath, maxBytes)
      return {
        resolvedPath,
        bytes: new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength),
      }
    },

    async writeText(filePath: string, content: string, options = {}) {
      return writeCheckedBytes(filePath, content, {
        overwrite: options.overwrite,
        maxBytes: MAX_FILE_BYTES,
        encoding: "utf8",
      })
    },

    async writeBytes(filePath: string, bytes: Uint8Array, options = {}) {
      return writeCheckedBytes(filePath, bytes, {
        overwrite: options.overwrite,
        maxBytes: options.maxBytes ?? MAX_DOCUMENT_BYTES,
      })
    },

    async listFiles(dirPath, options = {}) {
      const { rootsList, baseDir } = await resolveAllowedDirectory(dirPath)
      const maxEntries = clampInt(
        options.maxEntries,
        DEFAULT_LIST_MAX_ENTRIES,
        1,
        HARD_LIST_MAX_ENTRIES,
      )
      const maxDepth = clampInt(options.maxDepth, DEFAULT_LIST_MAX_DEPTH, 0, HARD_LIST_MAX_DEPTH)
      const { files, truncated } = await walkFiles(baseDir, rootsList, maxEntries, maxDepth)
      return {
        root: baseDir,
        files: files.map((f) => ({ path: f.relPath, bytes: f.bytes })),
        truncated,
      }
    },

    async searchFiles(query, options = {}) {
      const trimmedQuery = query.trim()
      if (!trimmedQuery) throw new Error("Search query must not be empty.")
      const { rootsList, baseDir } = await resolveAllowedDirectory(options.path)
      const maxMatches = clampInt(
        options.maxMatches,
        DEFAULT_SEARCH_MAX_MATCHES,
        1,
        HARD_SEARCH_MAX_MATCHES,
      )
      const maxFiles = clampInt(
        options.maxFiles,
        DEFAULT_SEARCH_MAX_FILES,
        1,
        HARD_LIST_MAX_ENTRIES,
      )
      const caseSensitive = options.caseSensitive === true
      const hasLineBreak = trimmedQuery.includes("\n") || trimmedQuery.includes("\r")
      const queryRe = hasLineBreak
        ? null
        : new RegExp(escapeRegExp(trimmedQuery), caseSensitive ? "g" : "gi")

      const { files, truncated: walkTruncated } = await walkFiles(
        baseDir,
        rootsList,
        maxFiles,
        DEFAULT_LIST_MAX_DEPTH,
      )

      const matches: SearchMatch[] = []
      const possiblyUnsearched: Array<{ path: string; pages: number }> = []
      let scannedFiles = 0
      let truncated = walkTruncated

      const readSearchableText = async (
        file: (typeof files)[number],
      ): Promise<{ text: string; unsearchedPages: number } | null> => {
        if (file.bytes > MAX_DOCUMENT_BYTES) return null
        if (file.bytes > SEARCH_PEEK_THRESHOLD_BYTES) {
          let skipFile = false
          let fh: Awaited<ReturnType<typeof open>> | null = null
          try {
            const peekBuf = Buffer.allocUnsafe(SEARCH_PEEK_BYTES)
            fh = await open(file.realPath, "r")
            const { bytesRead } = await fh.read(peekBuf, 0, SEARCH_PEEK_BYTES, 0)
            const head = peekBuf.subarray(0, bytesRead)
            const hasNul = head.includes(0)
            if (!hasNul && file.bytes > MAX_FILE_BYTES) {
              skipFile = true
            } else if (hasNul) {
              const { detectFileFormat } = await loadFilesPkg()
              const detectedHead = detectFileFormat(
                new Uint8Array(head.buffer, head.byteOffset, head.byteLength),
                file.realPath,
              )
              if (
                detectedHead.format !== "pdf" &&
                detectedHead.format !== "docx" &&
                detectedHead.format !== "xlsx"
              ) {
                skipFile = true
              }
            }
          } catch {
            skipFile = true
          } finally {
            await fh?.close().catch(() => {})
          }
          if (skipFile) return null
        }

        let buffer: Buffer
        try {
          buffer = await readFile(file.realPath)
        } catch {
          return null
        }
        if (!buffer.includes(0)) {
          if (file.bytes > MAX_FILE_BYTES) return null
          try {
            return { text: UTF8_DECODER.decode(buffer), unsearchedPages: 0 }
          } catch {
            return null
          }
        }
        const { detectFileFormat, extractFileText } = await loadFilesPkg()
        const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
        const detected = detectFileFormat(bytes, file.realPath)
        if (detected.format !== "pdf" && detected.format !== "docx" && detected.format !== "xlsx") {
          return null
        }
        try {
          let unsearchedPages = 0
          const { text } = await extractFileText(bytes, {
            fileName: file.realPath,
            maxBytes: MAX_DOCUMENT_BYTES,
            leaveScannedPagesUnreported: true,
            onPagesWithLittleText: (pages) => {
              unsearchedPages = pages.length
            },
          })
          return { text, unsearchedPages }
        } catch {
          return null
        }
      }

      for (let start = 0; start < files.length; start += SEARCH_READ_CONCURRENCY) {
        const batch = files.slice(start, start + SEARCH_READ_CONCURRENCY)
        const reads = await Promise.all(batch.map((f) => readSearchableText(f)))
        for (let bi = 0; bi < batch.length; bi++) {
          const file = batch[bi] as (typeof files)[number]
          const read = reads[bi]
          if (!read) continue
          const { text, unsearchedPages } = read
          scannedFiles += 1
          if (unsearchedPages > 0) {
            possiblyUnsearched.push({ path: file.relPath, pages: unsearchedPages })
          }
          if (!queryRe) continue

          let lineNum = 1
          let scanIdx = 0
          let lineStart = 0
          queryRe.lastIndex = 0
          for (let m = queryRe.exec(text); m !== null; m = queryRe.exec(text)) {
            const matchIdx = m.index
            while (scanIdx < matchIdx) {
              const nl = text.indexOf("\n", scanIdx)
              if (nl < 0 || nl >= matchIdx) break
              lineNum += 1
              lineStart = nl + 1
              scanIdx = nl + 1
            }
            const nextNl = text.indexOf("\n", matchIdx)
            const rawLineEnd = nextNl < 0 ? text.length : nextNl
            const lineEnd =
              rawLineEnd > lineStart && text.charCodeAt(rawLineEnd - 1) === 13
                ? rawLineEnd - 1
                : rawLineEnd
            const lineText =
              lineEnd - lineStart > 16_384
                ? text.slice(lineStart, lineStart + 16_384)
                : text.slice(lineStart, lineEnd)
            // Keep the full line (up to a safe ceiling) so callers redact
            // BEFORE truncating and never slice a PII token in half.
            matches.push({
              path: file.relPath,
              line: lineNum,
              lineText,
            })
            if (matches.length >= maxMatches) {
              truncated = true
              return { root: baseDir, scannedFiles, matches, truncated, possiblyUnsearched }
            }
            if (nextNl < 0) break
            lineNum += 1
            lineStart = nextNl + 1
            scanIdx = nextNl + 1
            queryRe.lastIndex = nextNl + 1
          }
        }
      }

      return { root: baseDir, scannedFiles, matches, truncated, possiblyUnsearched }
    },
  }
}
