# @maskera/files

## 0.1.7

### Patch Changes

- Flag scanned PDF pages whose images are too large to decode, such as A4 at 600 dpi. They used to look empty, so nobody was told that their text was unread. `maskera_search_files` now lists PDFs that may hold scanned pages it could not search, in `possibly_unsearched_pdfs`.

## 0.1.6

### Patch Changes

- Updated dependencies
  - @maskera/core@0.9.7

## 0.1.5

### Patch Changes

- Updated dependencies
  - @maskera/core@0.9.6

## 0.1.4

### Patch Changes

- Updated dependencies
  - @maskera/core@0.9.5

## 0.1.3

### Patch Changes

- Accelerate local image OCR and PDF redaction via a zero-zlib PNM fast path, lazy Tesseract worker pool, single-render scanned PDF canvas reuse, and parallel PDF verification. Document local image OCR support across the MCP README and tests.

## 0.1.2

### Patch Changes

- Updated dependencies
  - @maskera/core@0.9.4

## 0.1.1

### Patch Changes

- Updated dependencies
  - @maskera/core@0.9.3
