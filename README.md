# Paperwork

A responsive website for uploading, editing, converting, and downloading documents. No accounts or database are required.

## Run locally

Requires **Node.js 22.18 or later** and npm.

```powershell
npm install
npm run dev
```

Open **http://localhost:5173**. Vite serves the React interface and proxies document requests to the Node server on port 3001.

For the production build:

```powershell
npm run build
npm start
```

Open **http://127.0.0.1:3001**. Both commands run from the project directory. The server binds to loopback by default; `HOST` and `PORT` can override this.

## Container deployment

The [Dockerfile](./Dockerfile) builds the app and installs LibreOffice and fonts for `.doc`/`.docx` conversion. [compose.yaml](./compose.yaml) configures a non-root, read-only container with temporary storage, dropped Linux capabilities, a 128-process limit, and 2 GB / 2 CPU limits. Temporary LibreOffice files are stored in the container's `/tmp` tmpfs and are discarded when the container stops.

Requires Docker Engine with Compose v2:

```powershell
docker compose build
docker compose up -d
docker compose ps
curl.exe http://127.0.0.1:3000/api/health
```

The health endpoint should return `{"ok":true,"wordConversion":true}`. Open **http://127.0.0.1:3000**. Review startup output with `docker compose logs`, and stop the app with `docker compose down`.

The Compose file binds only to localhost. For an internet-facing deployment, build and run the image on your selected container host, configure the provider's HTTPS and request-body limits (at least **26 MB**) and timeouts (at least **90 seconds**), and add per-client rate limits. Configure the provider's health check to `GET /api/health`. On Cloud Run or a similar platform that assigns its port dynamically, the `PORT` environment variable is honored and the image already binds to `0.0.0.0`. Retain the container CPU and memory limits; raise the 2 GB memory limit if real documents need more. Block container egress where your chosen host allows it.

**I have not run `docker compose build` or deployed this image to a public host.** Docker is not installed in the current development environment. The Compose commands and health response above are the instructions to validate on a machine with Docker. Public deployment additionally requires selecting a hosting provider and configuring an account, HTTPS/domain, and reviewing the PDF-processing dependency notices below.

## Word conversion

Both `.doc` and `.docx` are converted using LibreOffice, not an external conversion API.

**This workspace already has a local LibreOffice copy** in `.tools\LibreOffice`. It was extracted without a system-wide installation. Its installer was verified against the SHA-256 published in Microsoft's winget manifest.

On another machine, install [LibreOffice](https://www.libreoffice.org/download/download-libreoffice/), or set its executable explicitly before starting the app:

```powershell
$env:LIBREOFFICE_PATH = 'C:\Program Files\LibreOffice\program\soffice.exe'
npm run dev
```

The server automatically checks the project's local copy, standard Windows locations, `/usr/bin/libreoffice`, `/usr/bin/soffice`, and the standard macOS app location. If unavailable, PDF editing still works and conversion returns a clear setup error.

## What works

- Upload or drag and drop one PDF, DOC, or DOCX, up to **25 MB**.
- Replace existing PDF text by selecting a line. The selected text is destructively redacted, and the PDF is fully rewritten before replacement text is inserted.
- Add single-line text with a chosen size and color.
- Drag rectangular highlights and draw signature strokes.
- Rotate, reorder, and delete pages; at least one page must remain.
- Undo up to eight recent changes, within a **75 MB** history budget.
- Download the actual edited PDF, including all applied changes.
- Try a generated two-page sample without uploading a document.
- Use the responsive editor on desktop and mobile.

The preview refreshes from the actual exported PDF after every edit, so applied changes and downloads use the same file.

## Important limitations

- Up to **250 pages** per document. Password-protected PDFs are rejected.
- Existing-text editing is **line-based**, not a full word processor. Standard PDF fonts approximate embedded fonts, and longer replacements shrink to fit. Overly long replacements are rejected.
- Newly entered text supports the Latin character set available in PDF standard fonts; unsupported characters return an error. Original non-Latin text is otherwise preserved.
- Text that is scanned, outlined, or rotated cannot be selected for replacement. These pages still support new text, highlights, and signatures. There is no OCR.
- A drawn signature is not a cryptographic digital signature. Editing a previously digitally signed PDF invalidates that signature.
- New notes, highlights, and signature strokes are written into page content. Undo is available during the session, not after reopening the file.
- Word conversion depends on the fonts installed on the server. Complex layouts may differ from Microsoft Word.
- Files are not saved between visits. Download before closing or replacing a document.
- Text replacement redacts only the selected occurrence. It does not sanitize document metadata, attachments, or other occurrences, so it is not a complete document-sanitization tool.

## Privacy and deployment

All uploads go to **this application's backend**, including PDFs. PDF processing uses server memory. Word files and a unique, macro-restricted LibreOffice profile use a per-request temporary directory, deleted in a `finally` block. The app has no document database or analytics. The interface currently loads fonts from Google Fonts, but does not send document content there.

The backend enforces a file-size limit, limits simultaneous uploads/processing to three requests, rejects malformed edits, applies a 60-second Word conversion timeout, and returns explicit errors. A crash or forced machine shutdown may leave temporary `paperwork-*` directories in the operating system's temp folder; apply an operational retention policy on a deployed server.

**Do not expose this local prototype directly to anonymous internet uploads.** Before public deployment:

1. Run document processors in isolated, nonprivileged containers/workers with no outbound network, CPU/memory/process-tree limits, and bounded processing time. PDF parsing currently runs in the API process; Windows LibreOffice launcher timeouts do not guarantee termination of every descendant process.
2. Add HTTPS, origin/CSRF policy appropriate to your deployment, per-client rate limits, upload quotas, and request timeouts at a reverse proxy.
3. Review malformed documents, external document links, malware scanning, logging, temp-file retention, and crash cleanup. Avoid logging document content.
4. Keep EmbedPDF/PDFium, PDF.js, and LibreOffice updated. Do not assume downloads are sanitized of pre-existing active content.
5. Verify fonts and representative Word layouts on the deployment operating system.

### Dependency licensing

The PDF engine (`@embedpdf/engine`) and its bundled PDFium runtime are Apache-2.0 licensed. PDF.js is Apache-2.0 and pdf-lib is MIT. Keep the dependency license and notice files when distributing the application; review any bundled third-party font notices as well. LibreOffice has separate open-source licenses included with its distribution. This project does not select a license for your application.

**Deployment gate:** `npm audit` currently reports a high-severity advisory in the Zod 3 dependency used by `@embedpdf/engine-core` 3.2.0. The official engine release has no compatible patched update yet; forcing Zod 4 breaks engine validation. Do not expose this version to untrusted public uploads until an upstream fix or a separately reviewed mitigation is available.

## Verification

```powershell
npm run build
npm test
npm run test:ui
```

- The build checks TypeScript and creates the production frontend.
- Backend tests verify actual text removal/replacement, placement on rotated/cropped pages, visible highlights/signatures, page operations, upload limits, validation, and real DOC/DOCX conversion through HTTP. Conversion tests skip with an explicit message if LibreOffice is absent.
- Browser tests use installed Google Chrome via Playwright. They cover PDF and Word uploads, editing, annotations, page controls, undo, downloaded PDF content, invalid files, and mobile layout. Build first; the test runner starts and stops its own isolated server on port 4173.
- Dependencies are pinned in [package-lock.json](./package-lock.json). For repeatable installs, use `npm ci`.

## Structure

- [src/App.tsx](./src/App.tsx): workspace and editor interactions.
- [src/PdfCanvas.tsx](./src/PdfCanvas.tsx): lazy PDF.js page rendering.
- [src/server/app.ts](./src/server/app.ts): upload and document API.
- [src/server/documents.ts](./src/server/documents.ts): PDF validation, text extraction, edits, and sample document.
- [src/server/converter.ts](./src/server/converter.ts): local LibreOffice conversion and temporary-file lifecycle.
- [tests/editor.spec.ts](./tests/editor.spec.ts): browser workflow checks.

API routes: `GET /api/health`, `GET /api/sample`, `POST /api/inspect`, `POST /api/edit`, and `POST /api/convert`. POST routes accept multipart form data with a `file` field; `/api/edit` also requires a JSON `action` field matching [src/shared.ts](./src/shared.ts).
