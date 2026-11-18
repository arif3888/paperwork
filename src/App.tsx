import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChangeEvent, PointerEvent } from 'react';
import {
  ArrowDown,
  ArrowDownToLine,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  CircleHelp,
  Download,
  FileCheck2,
  FileText,
  FileUp,
  Highlighter,
  Layers,
  LoaderCircle,
  LockKeyhole,
  Minus,
  MousePointer2,
  PanelLeft,
  PenLine,
  Plus,
  RotateCw,
  ShieldCheck,
  Sparkles,
  Trash2,
  Type,
  Undo2,
  Upload,
  X,
} from 'lucide-react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import PdfCanvas from './PdfCanvas';
import { MAX_FILE_BYTES } from './shared';
import type { DocumentInfo, EditAction, Point, TextLine } from './shared';

type Mode = 'edit' | 'convert';
type Tool = 'select' | 'edit' | 'text' | 'highlight' | 'sign';
interface Snapshot {
  name: string;
  bytes: Uint8Array<ArrayBuffer>;
  info: DocumentInfo;
}
interface WorkingDocument extends Snapshot {
  pdf: PDFDocumentProxy;
}
type Selection = { kind: 'existing'; line: TextLine } | { kind: 'new'; point: Point };
const toolDetails: Record<Tool, { title: string; help: string }> = {
  select: {
    title: 'Take a look around',
    help: 'Use the page list to navigate. Choose a tool above when you are ready to make a change.',
  },
  edit: {
    title: 'Make it your own',
    help: 'Click an outlined line on the page to replace its text. Original text is removed from the PDF.',
  },
  text: {
    title: 'A few words more',
    help: 'Click anywhere on the page to place a new line of text. Then write your note below.',
  },
  highlight: {
    title: 'Make the important pop',
    help: 'Click and drag across the page to highlight a detail. Highlights keep the text underneath readable.',
  },
  sign: {
    title: 'Leave your mark',
    help: 'Draw directly on the page with your mouse, stylus, or finger. Each stroke is saved separately.',
  },
};

function fileSize(bytes: number) {
  return bytes < 1024 * 1024
    ? `${Math.max(1, Math.round(bytes / 1024))} KB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

async function checkedResponse(response: Response): Promise<Response> {
  if (response.ok) return response;
  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    const body: unknown = await response.json();
    if (body && typeof body === 'object' && 'error' in body && typeof body.error === 'string') {
      throw new Error(body.error);
    }
  }
  throw new Error(
    `The server could not complete this request (${response.status}). Please try again.`,
  );
}

function fileForm(bytes: Uint8Array<ArrayBuffer>, name: string) {
  const form = new FormData();
  form.append('file', new Blob([bytes], { type: 'application/pdf' }), name);
  return form;
}

async function previewPdf(bytes: Uint8Array<ArrayBuffer>): Promise<PDFDocumentProxy> {
  const { getDocument, GlobalWorkerOptions } = await import('pdfjs-dist');
  GlobalWorkerOptions.workerSrc = workerUrl;
  const task = getDocument({ data: bytes.slice() });
  try {
    return await task.promise;
  } catch (error) {
    await task.destroy();
    throw error;
  }
}

async function prepareDocument(
  bytes: Uint8Array<ArrayBuffer>,
  name: string,
): Promise<WorkingDocument> {
  const response = await checkedResponse(
    await fetch('/api/inspect', { method: 'POST', body: fileForm(bytes, name) }),
  );
  const info: DocumentInfo = await response.json();
  const pdf = await previewPdf(bytes);
  return { bytes, name, info, pdf };
}

export default function App() {
  const [mode, setMode] = useState<Mode>('edit');
  const [document, setDocument] = useState<WorkingDocument | null>(null);
  const [history, setHistory] = useState<Snapshot[]>([]);
  const [page, setPage] = useState(0);
  const [tool, setTool] = useState<Tool>('edit');
  const [selection, setSelection] = useState<Selection | null>(null);
  const [text, setText] = useState('');
  const [fontSize, setFontSize] = useState(16);
  const [color, setColor] = useState('#26334d');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [dragging, setDragging] = useState(false);
  const [draft, setDraft] = useState<Point[]>([]);
  const [zoom, setZoom] = useState(100);
  const [stageWidth, setStageWidth] = useState(760);
  const [showPages, setShowPages] = useState(true);
  const [showHelp, setShowHelp] = useState(false);
  const [conversionReady, setConversionReady] = useState<boolean | null>(null);
  const [dirty, setDirty] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const operation = useRef(false);
  const stroke = useRef<Point[]>([]);

  useEffect(() => {
    const controller = new AbortController();
    void fetch('/api/health', { signal: controller.signal })
      .then(checkedResponse)
      .then((response) => response.json())
      .then((status: { wordConversion: boolean }) => setConversionReady(status.wordConversion))
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) {
          console.error('Server health check failed:', reason);
          setError(
            'The document server is unavailable. Start the app with npm run dev and try again.',
          );
        }
      });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!stage.current) return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) setStageWidth(entry.contentRect.width);
    });
    observer.observe(stage.current);
    return () => observer.disconnect();
  }, [document !== null, showPages]);

  useEffect(
    () => () => {
      void document?.pdf.loadingTask
        .destroy()
        .catch((reason) => console.error('PDF worker cleanup failed:', reason));
    },
    [document?.pdf],
  );
  useEffect(() => {
    const handleUnload = (event: BeforeUnloadEvent) => {
      if (dirty) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', handleUnload);
    return () => window.removeEventListener('beforeunload', handleUnload);
  }, [dirty]);
  useEffect(() => {
    if (!notice) return;
    const timeout = setTimeout(() => setNotice(''), 5000);
    return () => clearTimeout(timeout);
  }, [notice]);
  useEffect(() => {
    if (!showHelp) return;
    const close = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setShowHelp(false);
    };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [showHelp]);

  const reportError = useCallback((message: string) => setError(message), []);

  async function run(label: string, work: () => Promise<void>) {
    if (operation.current) return;
    operation.current = true;
    setBusy(label);
    setError('');
    setNotice('');
    try {
      await work();
    } catch (reason) {
      console.error(label, reason);
      setError(
        reason instanceof Error ? reason.message : 'Something went wrong. Please try again.',
      );
    } finally {
      operation.current = false;
      setBusy('');
    }
  }

  function goHome(nextMode: Mode) {
    if (busy) return;
    if (dirty && !window.confirm('Leave this document? Download it first to keep your changes.'))
      return;
    setDocument(null);
    setHistory([]);
    setDirty(false);
    setMode(nextMode);
    setError('');
    setNotice('');
    setSelection(null);
  }

  async function openFile(file: File) {
    if (busy) return;
    if (!/\.(pdf|docx?)$/i.test(file.name)) {
      setError('Please choose a PDF, DOC, or DOCX file.');
      return;
    }
    if (!file.size || file.size > MAX_FILE_BYTES) {
      setError('Choose a non-empty file that is 25 MB or smaller.');
      return;
    }
    if (
      dirty &&
      !window.confirm('Replace the current document? Download it first to keep your changes.')
    )
      return;
    const word = /\.docx?$/i.test(file.name);
    await run(word ? 'Converting your Word document...' : 'Opening your document...', async () => {
      let bytes = new Uint8Array(await file.arrayBuffer());
      const name = file.name.replace(/\.[^.]+$/, '.pdf');
      if (word) {
        const form = new FormData();
        form.append('file', file);
        const response = await checkedResponse(
          await fetch('/api/convert', { method: 'POST', body: form }),
        );
        bytes = new Uint8Array(await response.arrayBuffer());
      }
      const prepared = await prepareDocument(bytes, name);
      setDocument(prepared);
      setHistory([]);
      setPage(0);
      setSelection(null);
      setZoom(100);
      setTool('edit');
      setDirty(word);
      if (word) setNotice('Word to PDF, done. Make any finishing touches or download your file.');
    });
  }

  async function openSample() {
    await run('Getting your sample ready...', async () => {
      const response = await checkedResponse(await fetch('/api/sample'));
      const prepared = await prepareDocument(
        new Uint8Array(await response.arrayBuffer()),
        'A fresh start.pdf',
      );
      setDocument(prepared);
      setHistory([]);
      setPage(0);
      setSelection(null);
      setTool('edit');
      setDirty(false);
      setZoom(100);
    });
  }

  async function applyAction(action: EditAction) {
    if (!document) return;
    await run('Applying your change...', async () => {
      const body = fileForm(document.bytes, document.name);
      body.append('action', JSON.stringify(action));
      const response = await checkedResponse(await fetch('/api/edit', { method: 'POST', body }));
      const updated = await prepareDocument(
        new Uint8Array(await response.arrayBuffer()),
        document.name,
      );
      setHistory((previous) => {
        const next = [
          ...previous,
          { name: document.name, bytes: document.bytes, info: document.info },
        ].slice(-8);
        while (next.reduce((total, item) => total + item.bytes.byteLength, 0) > 75 * 1024 * 1024)
          next.shift();
        return next;
      });
      setDocument(updated);
      setPage(
        action.type === 'movePage' ? action.to : Math.min(page, updated.info.pages.length - 1),
      );
      setSelection(null);
      setDirty(true);
      setNotice('Change applied. Your download will include it.');
    });
  }

  async function undo() {
    const previous = history.at(-1);
    if (!previous) return;
    await run('Undoing the last change...', async () => {
      const pdf = await previewPdf(previous.bytes);
      setDocument({ ...previous, pdf });
      setHistory((items) => items.slice(0, -1));
      setPage((value) => Math.min(value, previous.info.pages.length - 1));
      setSelection(null);
      setDirty(true);
      setNotice('Last change undone.');
    });
  }

  function download() {
    if (!document || busy) return;
    const url = URL.createObjectURL(new Blob([document.bytes], { type: 'application/pdf' }));
    const anchor = window.document.createElement('a');
    anchor.href = url;
    anchor.download = document.name.replace(/\.pdf$/i, '-edited.pdf');
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    setDirty(false);
    setNotice('Your PDF download has started.');
  }

  function selectTool(value: Tool) {
    setTool(value);
    setSelection(null);
    setDraft([]);
    stroke.current = [];
  }

  function changePage(value: number) {
    setPage(value);
    setSelection(null);
    setDraft([]);
  }

  const currentPage = document?.info.pages[page];
  const pageWidth = (Math.min(720, Math.max(240, stageWidth - 64)) * zoom) / 100;
  const scale = currentPage ? pageWidth / currentPage.width : 1;
  const pageHeight = currentPage ? currentPage.height * scale : 0;

  function position(event: PointerEvent<HTMLDivElement>): Point {
    const bounds = event.currentTarget.getBoundingClientRect();
    return [
      Math.max(
        0,
        Math.min(
          currentPage!.width,
          ((event.clientX - bounds.left) / bounds.width) * currentPage!.width,
        ),
      ),
      Math.max(
        0,
        Math.min(
          currentPage!.height,
          ((event.clientY - bounds.top) / bounds.height) * currentPage!.height,
        ),
      ),
    ];
  }

  function pointerDown(event: PointerEvent<HTMLDivElement>) {
    if (busy || !currentPage || event.button !== 0) return;
    if (tool === 'text') {
      setSelection({ kind: 'new', point: position(event) });
      setText('');
    } else if (tool === 'highlight' || tool === 'sign') {
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      stroke.current = [position(event)];
      setDraft(stroke.current);
    }
  }

  function pointerMove(event: PointerEvent<HTMLDivElement>) {
    if (!stroke.current.length || busy) return;
    const point = position(event);
    if (tool === 'highlight') {
      stroke.current = [stroke.current[0]!, point];
    } else if (stroke.current.length < 3000) {
      const last = stroke.current.at(-1)!;
      if (Math.hypot(point[0] - last[0], point[1] - last[1]) < 0.8) return;
      stroke.current = [...stroke.current, point];
    }
    setDraft(stroke.current);
  }

  function pointerUp(event: PointerEvent<HTMLDivElement>) {
    const points = stroke.current;
    stroke.current = [];
    setDraft([]);
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
    if (points.length < 2 || busy) return;
    if (tool === 'sign') void applyAction({ type: 'ink', page, points, color });
    if (tool === 'highlight') {
      const a = points[0]!;
      const b = points.at(-1)!;
      if (Math.abs(a[0] - b[0]) < 2 || Math.abs(a[1] - b[1]) < 2) {
        setError('Drag a rectangle with a little height to create a highlight.');
        return;
      }
      void applyAction({
        type: 'highlight',
        page,
        rect: [
          Math.min(a[0], b[0]),
          Math.min(a[1], b[1]),
          Math.max(a[0], b[0]),
          Math.max(a[1], b[1]),
        ],
      });
    }
  }

  function applyText() {
    if (!selection) return;
    void applyAction(
      selection.kind === 'existing'
        ? { type: 'replaceText', page, lineId: selection.line.id, text }
        : { type: 'addText', page, point: selection.point, text, fontSize, color },
    );
  }

  const onInput = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (file) void openFile(file);
    event.target.value = '';
  };

  return (
    <div className={`app ${document ? 'app-editor' : ''}`}>
      <header className="site-header">
        <button
          className="brand"
          onClick={() => goHome('edit')}
          aria-label="Paperwork home"
          disabled={Boolean(busy)}
        >
          <span className="brand-icon">
            <Layers size={23} strokeWidth={2.3} />
          </span>
          paperwork<span className="brand-dot">.</span>
        </button>
        <nav className="main-nav" aria-label="Main navigation">
          <button
            className={!document && mode === 'edit' ? 'active' : ''}
            onClick={() => goHome('edit')}
            disabled={Boolean(busy)}
          >
            Workspace
          </button>
          <button
            className={document ? 'active' : ''}
            onClick={() => (document ? selectTool('edit') : fileInput.current?.click())}
            disabled={Boolean(busy)}
          >
            PDF editor
          </button>
          <button
            className={!document && mode === 'convert' ? 'active' : ''}
            onClick={() => goHome('convert')}
            disabled={Boolean(busy)}
          >
            Word to PDF
          </button>
        </nav>
        <button className="help-button" onClick={() => setShowHelp(true)}>
          <CircleHelp size={17} />
          <span>Quick guide</span>
        </button>
      </header>

      <input
        ref={fileInput}
        className="hidden-input"
        type="file"
        accept=".pdf,.doc,.docx"
        onChange={onInput}
        aria-label="Upload a document"
        disabled={Boolean(busy)}
      />

      {error && (
        <div className="message error-message" role="alert">
          <CircleHelp size={18} />
          <span>{error}</span>
          <button aria-label="Dismiss error" onClick={() => setError('')}>
            <X size={16} />
          </button>
        </div>
      )}
      {notice && (
        <div className="message success-message" role="status">
          <CheckCircle2 size={18} />
          <span>{notice}</span>
          <button aria-label="Dismiss notification" onClick={() => setNotice('')}>
            <X size={16} />
          </button>
        </div>
      )}

      {!document ? (
        <main className="home">
          <div className="workspace-label">
            <span /> YOUR DOCUMENT WORKSPACE
          </div>
          <section className="hero">
            <div>
              <h1>
                A little less paperwork.
                <br />
                <span>A lot more possibility.</span>
              </h1>
              <p>
                Edit a PDF. Convert a Word doc. Make it yours.
                <br className="desktop-break" /> Everything your documents need, in one simple
                space.
              </p>
            </div>
            <div className="hero-illustration" aria-hidden="true">
              <div className="decor-dot dot-one" />
              <div className="decor-dot dot-two" />
              <div className="document-back">
                <FileText size={34} />
                <i />
                <i />
                <i />
              </div>
              <div className="document-front">
                <span className="pdf-tag">PDF</span>
                <div className="doc-lines">
                  <i />
                  <i />
                  <i />
                  <i />
                </div>
                <span className="doc-highlight" />
                <PenLine size={30} className="doc-pen" />
              </div>
              <span className="floating-check">
                <Check size={23} strokeWidth={3} />
              </span>
              <span className="floating-spark">
                <Sparkles size={21} />
              </span>
            </div>
          </section>

          <section className="workspace-grid">
            <div className="upload-card">
              <div className="upload-tabs" role="tablist" aria-label="Document task">
                <button
                  role="tab"
                  aria-selected={mode === 'edit'}
                  className={mode === 'edit' ? 'selected' : ''}
                  onClick={() => setMode('edit')}
                  disabled={Boolean(busy)}
                >
                  <PenLine size={17} />
                  Edit a PDF
                </button>
                <button
                  role="tab"
                  aria-selected={mode === 'convert'}
                  className={mode === 'convert' ? 'selected' : ''}
                  onClick={() => setMode('convert')}
                  disabled={Boolean(busy)}
                >
                  <FileText size={17} />
                  Word to PDF
                </button>
              </div>
              <div
                className={`drop-zone ${dragging ? 'drag-over' : ''}`}
                onDragOver={(event) => {
                  event.preventDefault();
                  if (!busy) setDragging(true);
                }}
                onDragLeave={(event) => {
                  if (
                    !(event.relatedTarget instanceof Node) ||
                    !event.currentTarget.contains(event.relatedTarget)
                  )
                    setDragging(false);
                }}
                onDrop={(event) => {
                  event.preventDefault();
                  setDragging(false);
                  if (event.dataTransfer.files.length !== 1) {
                    setError('Please upload one file at a time.');
                    return;
                  }
                  const file = event.dataTransfer.files[0];
                  if (file) void openFile(file);
                }}
              >
                <div className="upload-icon">
                  {busy ? (
                    <LoaderCircle className="spin" size={30} />
                  ) : (
                    <FileUp size={30} strokeWidth={1.6} />
                  )}
                  <span>
                    <Plus size={13} />
                  </span>
                </div>
                <h2>
                  {busy ||
                    (mode === 'edit'
                      ? 'Your next great document starts here'
                      : 'From Word to ready-to-share')}
                </h2>
                <p>
                  {mode === 'edit'
                    ? 'Drag & drop your PDF here, or choose a file below'
                    : 'Drop a DOC or DOCX file. We will take care of the PDF.'}
                </p>
                <button
                  className="button primary upload-button"
                  onClick={() => fileInput.current?.click()}
                  disabled={Boolean(busy)}
                >
                  <Upload size={18} />
                  {mode === 'edit' ? 'Choose a file' : 'Choose a Word document'}
                  <ArrowRight size={17} />
                </button>
                <span className="file-hint">
                  {mode === 'edit' ? 'PDF, DOC, DOCX' : 'DOC, DOCX'}
                  <span>&middot;</span>Up to 25 MB per file
                </span>
              </div>
              <div className="upload-bottom">
                <span>
                  <LockKeyhole size={14} />
                  No account. No saved copies on our server.
                </span>
                <button onClick={() => void openSample()} disabled={Boolean(busy)}>
                  Try a sample
                  <ArrowUpRight size={15} />
                </button>
              </div>
              {mode === 'convert' && conversionReady === false && (
                <p className="conversion-warning" role="status">
                  Word conversion is not available yet. Install LibreOffice on the server to enable
                  it.
                </p>
              )}
            </div>
            <aside className="how-it-works">
              <span className="eyebrow">FROM TO-DO TO DONE</span>
              <h2>
                Goodbye, document <br />
                complications.
              </h2>
              <ol>
                <li>
                  <span className="step-number">01</span>
                  <div>
                    <h3>Bring your file</h3>
                    <p>Start with a PDF or Word document.</p>
                  </div>
                </li>
                <li>
                  <span className="step-number">02</span>
                  <div>
                    <h3>Make your changes</h3>
                    <p>Edit, highlight, sign, or rearrange.</p>
                  </div>
                </li>
                <li>
                  <span className="step-number">03</span>
                  <div>
                    <h3>Download. You&apos;re done.</h3>
                    <p>A fresh PDF, ready for whatever&apos;s next.</p>
                  </div>
                </li>
              </ol>
              <div className="small-note">
                <Sparkles size={16} />
                <span>Less busywork. More getting things done.</span>
              </div>
            </aside>
          </section>

          <section className="tool-section">
            <div className="section-heading">
              <h2>Small tools. Big possibilities.</h2>
              <span>A smoother way to work with documents</span>
            </div>
            <div className="tool-cards">
              <button
                className="feature-card"
                onClick={() => {
                  setMode('edit');
                  fileInput.current?.click();
                }}
                disabled={Boolean(busy)}
              >
                <span className="feature-icon blue">
                  <PenLine size={22} />
                </span>
                <h3>
                  Edit your PDF
                  <ArrowUpRight size={17} />
                </h3>
                <p>
                  The right words, in the right place. <br />
                  Edit text and add your own notes.
                </p>
                <span className="feature-tag">MAKE IT YOURS</span>
              </button>
              <button
                className="feature-card"
                onClick={() => setMode('convert')}
                disabled={Boolean(busy)}
              >
                <span className="feature-icon purple">
                  <FileText size={22} />
                </span>
                <h3>
                  Word to PDF
                  <ArrowUpRight size={17} />
                </h3>
                <p>
                  From working draft to polished PDF. <br />
                  Keep your document ready to share.
                </p>
                <span className="feature-tag">READY TO SHARE</span>
              </button>
              <button
                className="feature-card"
                onClick={() => {
                  setMode('edit');
                  fileInput.current?.click();
                }}
                disabled={Boolean(busy)}
              >
                <span className="feature-icon peach">
                  <Highlighter size={22} />
                </span>
                <h3>
                  Highlight & sign
                  <ArrowUpRight size={17} />
                </h3>
                <p>
                  Make the key details stand out. <br />
                  Add a personal finishing touch.
                </p>
                <span className="feature-tag">LEAVE YOUR MARK</span>
              </button>
              <button
                className="feature-card"
                onClick={() => {
                  setMode('edit');
                  fileInput.current?.click();
                }}
                disabled={Boolean(busy)}
              >
                <span className="feature-icon green">
                  <Layers size={22} />
                </span>
                <h3>
                  Organize pages
                  <ArrowUpRight size={17} />
                </h3>
                <p>
                  A little order goes a long way. <br />
                  Rotate, reorder, or remove pages.
                </p>
                <span className="feature-tag">GET IT TOGETHER</span>
              </button>
            </div>
          </section>
          <footer className="home-footer">
            <span className="footer-brand">
              <Layers size={17} />
              Made for your everyday documents.
            </span>
            <div>
              <span>
                <ShieldCheck size={15} />
                Temporary processing
              </span>
              <span>
                <CheckCircle2 size={15} />
                No sign-up needed
              </span>
            </div>
          </footer>
        </main>
      ) : (
        <main className="editor">
          <div className="document-bar">
            <div className="document-title">
              <button
                className="icon-button back-button"
                onClick={() => goHome('edit')}
                aria-label="Back to workspace"
                disabled={Boolean(busy)}
              >
                <ArrowLeft size={20} />
              </button>
              <span className="file-icon">
                <FileText size={23} />
              </span>
              <div>
                <h1 title={document.name}>{document.name}</h1>
                <p>
                  {document.info.pages.length} {document.info.pages.length === 1 ? 'page' : 'pages'}
                  <span>&middot;</span>
                  {fileSize(document.bytes.length)}
                  <span>&middot;</span>
                  <span className="saved-label">
                    {dirty ? 'Ready to download' : 'PDF workspace'}
                  </span>
                </p>
              </div>
            </div>
            <div className="document-actions">
              <button
                className="button secondary"
                onClick={() => void undo()}
                disabled={!history.length || Boolean(busy)}
              >
                <Undo2 size={16} />
                <span>Undo</span>
              </button>
              <button className="button primary" onClick={download} disabled={Boolean(busy)}>
                <Download size={17} />
                Download PDF
              </button>
            </div>
          </div>
          <div className="editor-toolbar">
            <button
              className={`icon-button ${showPages ? 'is-active' : ''}`}
              onClick={() => setShowPages((value) => !value)}
              aria-label="Toggle pages"
              aria-pressed={showPages}
            >
              <PanelLeft size={19} />
            </button>
            <div className="toolbar-divider" />
            <div className="edit-tools" role="toolbar" aria-label="Editing tools">
              {(
                [
                  ['select', MousePointer2, 'View'],
                  ['edit', PenLine, 'Edit text'],
                  ['text', Type, 'Add text'],
                  ['highlight', Highlighter, 'Highlight'],
                  ['sign', PenLine, 'Sign'],
                ] as const
              ).map(([value, Icon, label]) => (
                <button
                  key={value}
                  className={`tool-button ${tool === value ? 'active' : ''}`}
                  onClick={() => selectTool(value)}
                  disabled={Boolean(busy)}
                  aria-pressed={tool === value}
                >
                  <Icon size={17} />
                  <span>{label}</span>
                </button>
              ))}
            </div>
            <div className="zoom-controls">
              <button
                className="icon-button"
                aria-label="Zoom out"
                disabled={zoom <= 60}
                onClick={() => setZoom((value) => value - 20)}
              >
                <Minus size={15} />
              </button>
              <span>{zoom}%</span>
              <button
                className="icon-button"
                aria-label="Zoom in"
                disabled={zoom >= 160}
                onClick={() => setZoom((value) => value + 20)}
              >
                <Plus size={15} />
              </button>
            </div>
          </div>
          <div className={`editor-body ${showPages ? '' : 'pages-hidden'}`}>
            {showPages && (
              <aside className="page-sidebar">
                <div className="sidebar-heading">
                  Pages<span>{document.info.pages.length}</span>
                </div>
                <div className="thumbnail-list">
                  {document.info.pages.map((info, index) => (
                    <button
                      key={index}
                      className={`thumbnail ${page === index ? 'active' : ''}`}
                      aria-label={`Go to page ${index + 1}`}
                      aria-current={page === index ? 'page' : undefined}
                      onClick={() => changePage(index)}
                      disabled={Boolean(busy)}
                    >
                      <div className="thumbnail-paper">
                        <PdfCanvas
                          pdf={document.pdf}
                          page={index}
                          width={94}
                          height={(94 * info.height) / info.width}
                          onError={reportError}
                        />
                      </div>
                      <span>{index + 1}</span>
                    </button>
                  ))}
                </div>
              </aside>
            )}
            <div className="document-stage" ref={stage}>
              <div className="stage-tip">
                <span className="tip-dot" />
                {tool === 'edit'
                  ? 'Click a text line to edit it'
                  : tool === 'highlight'
                    ? 'Drag to highlight a detail'
                    : tool === 'sign'
                      ? 'Draw your signature on the page'
                      : tool === 'text'
                        ? 'Click the page to add text'
                        : 'Your document, at a glance'}
              </div>
              {currentPage && (
                <div
                  className="paper"
                  style={{ width: pageWidth, height: pageHeight }}
                  data-testid="pdf-page"
                >
                  <PdfCanvas
                    pdf={document.pdf}
                    page={page}
                    width={pageWidth}
                    height={pageHeight}
                    onError={reportError}
                  />
                  <div
                    className={`page-overlay tool-${tool}`}
                    onPointerDown={pointerDown}
                    onPointerMove={pointerMove}
                    onPointerUp={pointerUp}
                    onPointerCancel={() => {
                      stroke.current = [];
                      setDraft([]);
                    }}
                  >
                    {tool === 'edit' &&
                      currentPage.lines
                        .filter((line) => line.editable)
                        .map((line) => (
                          <button
                            key={line.id}
                            className={`text-target ${selection?.kind === 'existing' && selection.line.id === line.id ? 'selected' : ''}`}
                            style={{
                              left: line.rect[0] * scale,
                              top: line.rect[1] * scale,
                              width: (line.rect[2] - line.rect[0]) * scale,
                              height: (line.rect[3] - line.rect[1]) * scale,
                            }}
                            aria-label={`Edit: ${line.text}`}
                            title={line.text}
                            disabled={Boolean(busy)}
                            onClick={() => {
                              setSelection({ kind: 'existing', line });
                              setText(line.text);
                            }}
                          />
                        ))}
                    {selection?.kind === 'new' && (
                      <div
                        className="new-text-preview"
                        style={{
                          left: selection.point[0] * scale,
                          top: selection.point[1] * scale,
                          fontSize: fontSize * scale,
                          color,
                        }}
                      >
                        {text || 'Your text here'}
                      </div>
                    )}
                    {draft.length > 0 && (
                      <svg
                        className="drawing-preview"
                        viewBox={`0 0 ${currentPage.width} ${currentPage.height}`}
                      >
                        {tool === 'sign' ? (
                          <polyline
                            points={draft.map((point) => point.join(',')).join(' ')}
                            fill="none"
                            stroke={color}
                            strokeWidth={1.7}
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        ) : (
                          <rect
                            x={Math.min(draft[0]![0], draft.at(-1)![0])}
                            y={Math.min(draft[0]![1], draft.at(-1)![1])}
                            width={Math.abs(draft[0]![0] - draft.at(-1)![0])}
                            height={Math.abs(draft[0]![1] - draft.at(-1)![1])}
                            fill="#ffcf19"
                            opacity={0.35}
                          />
                        )}
                      </svg>
                    )}
                  </div>
                </div>
              )}
              <div className="page-navigation">
                <button
                  className="icon-button"
                  aria-label="Previous page"
                  disabled={page === 0 || Boolean(busy)}
                  onClick={() => changePage(page - 1)}
                >
                  <ChevronLeft size={17} />
                </button>
                <span>
                  Page <strong>{page + 1}</strong> of {document.info.pages.length}
                </span>
                <button
                  className="icon-button"
                  aria-label="Next page"
                  disabled={page === document.info.pages.length - 1 || Boolean(busy)}
                  onClick={() => changePage(page + 1)}
                >
                  <ChevronRight size={17} />
                </button>
              </div>
            </div>
            <aside className="properties-panel">
              <div className="properties-top">
                <span className="feature-icon blue">
                  {tool === 'highlight' ? (
                    <Highlighter size={21} />
                  ) : tool === 'sign' ? (
                    <PenLine size={21} />
                  ) : (
                    <Type size={21} />
                  )}
                </span>
                <span className="eyebrow">YOUR FINISHING TOUCHES</span>
                <h2>{toolDetails[tool].title}</h2>
                <p>{toolDetails[tool].help}</p>
              </div>
              {tool === 'edit' && currentPage?.lines.every((line) => !line.editable) && (
                <div className="info-note">
                  No editable text on this page. It may be a scan or contain rotated text. You can
                  still add text, highlight, and sign.
                </div>
              )}
              {selection && (
                <form
                  className="text-form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    applyText();
                  }}
                >
                  <label htmlFor="edit-text">
                    {selection.kind === 'existing' ? 'Replacement text' : 'Your text'}
                  </label>
                  <input
                    id="edit-text"
                    value={text}
                    onChange={(event) => setText(event.target.value)}
                    maxLength={2000}
                    placeholder="Write something..."
                    disabled={Boolean(busy)}
                    autoFocus
                  />
                  {selection.kind === 'existing' ? (
                    <p className="field-help">
                      Similar fonts are used. Longer text shrinks to fit the original line. Clear
                      the field to remove the text.
                    </p>
                  ) : (
                    <label className="size-field">
                      Font size
                      <input
                        type="number"
                        min={8}
                        max={72}
                        value={fontSize}
                        onChange={(event) => setFontSize(Number(event.target.value))}
                        required
                        disabled={Boolean(busy)}
                      />
                    </label>
                  )}
                  {selection.kind === 'new' && (
                    <label className="color-field">
                      Text color
                      <input
                        type="color"
                        value={color}
                        onChange={(event) => setColor(event.target.value)}
                        disabled={Boolean(busy)}
                      />
                    </label>
                  )}
                  <button
                    className="button primary full-width"
                    type="submit"
                    disabled={Boolean(busy) || (selection.kind === 'new' && !text.trim())}
                  >
                    <Check size={16} />
                    Apply text
                  </button>
                  <button
                    className="text-button full-width"
                    type="button"
                    onClick={() => setSelection(null)}
                    disabled={Boolean(busy)}
                  >
                    Cancel
                  </button>
                </form>
              )}
              {tool === 'sign' && (
                <label className="color-field signature-color">
                  Ink color
                  <input
                    type="color"
                    value={color}
                    onChange={(event) => setColor(event.target.value)}
                    disabled={Boolean(busy)}
                  />
                </label>
              )}
              <div className="page-options">
                <h3>PAGE {page + 1}</h3>
                <button
                  onClick={() => void applyAction({ type: 'rotate', page })}
                  disabled={Boolean(busy)}
                >
                  <RotateCw size={16} />
                  Rotate clockwise<span>90&deg;</span>
                </button>
                <button
                  onClick={() => void applyAction({ type: 'movePage', page, to: page - 1 })}
                  disabled={page === 0 || Boolean(busy)}
                >
                  <ArrowUp size={16} />
                  Move page earlier
                </button>
                <button
                  onClick={() => void applyAction({ type: 'movePage', page, to: page + 1 })}
                  disabled={page === document.info.pages.length - 1 || Boolean(busy)}
                >
                  <ArrowDown size={16} />
                  Move page later
                </button>
                <button
                  className="danger-text"
                  onClick={() => {
                    if (window.confirm(`Delete page ${page + 1}? You can undo this change.`))
                      void applyAction({ type: 'deletePage', page });
                  }}
                  disabled={document.info.pages.length === 1 || Boolean(busy)}
                >
                  <Trash2 size={16} />
                  Delete page
                </button>
              </div>
              <div className="download-note">
                <FileCheck2 size={24} />
                <h3>All set? Take it with you.</h3>
                <p>
                  Your edits are included in the PDF you download. Files are not saved between
                  visits.
                </p>
                <button className="text-button" onClick={download} disabled={Boolean(busy)}>
                  Download your PDF
                  <ArrowDownToLine size={15} />
                </button>
              </div>
            </aside>
          </div>
          <footer className="editor-footer">
            <span>
              <LockKeyhole size={13} />
              Files are processed temporarily on this server
            </span>
            <span>
              One less thing on your to-do list.
              <Sparkles size={13} />
            </span>
          </footer>
        </main>
      )}
      {busy && (
        <div className="busy-indicator" role="status" aria-live="polite">
          <LoaderCircle size={18} className="spin" />
          {busy}
        </div>
      )}
      {showHelp && (
        <div
          className="modal-backdrop"
          onClick={(event) => {
            if (event.target === event.currentTarget) setShowHelp(false);
          }}
        >
          <section
            className="help-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="help-title"
          >
            <button
              className="icon-button modal-close"
              onClick={() => setShowHelp(false)}
              aria-label="Close guide"
              autoFocus
            >
              <X size={21} />
            </button>
            <span className="feature-icon blue">
              <Sparkles size={24} />
            </span>
            <h2 id="help-title">Meet your document workspace.</h2>
            <p>
              Upload a PDF or Word file up to 25 MB. Word files are converted to PDF before editing.
            </p>
            <ul>
              <li>
                <strong>Edit text:</strong> Select a line, replace its words, and apply. Latin
                characters are supported; a similar standard font is used. Scans and rotated text
                are not editable.
              </li>
              <li>
                <strong>Add text:</strong> Click a spot and write a single-line note.
              </li>
              <li>
                <strong>Highlight & sign:</strong> Drag a highlight or draw a signature directly on
                the page. A drawn signature is not a digital certificate.
              </li>
              <li>
                <strong>Organize:</strong> Rotate, move, or delete the current page. Undo restores
                recent changes (up to 8, within a 75 MB history budget).
              </li>
              <li>
                <strong>Download:</strong> Save your finished PDF before leaving. There is no
                account or cloud storage.
              </li>
            </ul>
            <div className="info-note">
              <ShieldCheck size={19} />
              <p>
                Documents are sent to this app&apos;s server for processing, never to a third-party
                conversion service. Word conversion uses temporary files that are deleted after the
                request. PDF work happens in server memory. Do not use this local prototype for
                public uploads without production hardening.
              </p>
            </div>
            <button className="button primary full-width" onClick={() => setShowHelp(false)}>
              Let&apos;s get to it
              <ArrowRight size={17} />
            </button>
          </section>
        </div>
      )}
    </div>
  );
}
