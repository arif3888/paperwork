import express from 'express';
import type { ErrorRequestHandler, Request, RequestHandler, Response } from 'express';
import multer from 'multer';
import path from 'node:path';
import { ZodError } from 'zod';
import { MAX_FILE_BYTES } from '../shared.ts';
import { actionSchema, DocumentError, editPdf, inspectPdf, samplePdf } from './documents.ts';
import { convertWord, findLibreOffice } from './converter.ts';

export const app = express();
app.disable('x-powered-by');
app.use('/api', (_req, res, next) => {
  res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  next();
});
// Reject cross-site browser POSTs; production deployments still need abuse controls.
app.use('/api', (req, _res, next) => {
  if (req.method === 'POST' && req.get('sec-fetch-site') === 'cross-site') {
    next(new DocumentError('Cross-site uploads are not allowed.', 403));
    return;
  }
  next();
});
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_BYTES, files: 1, fields: 1, fieldSize: 256 * 1024, parts: 2 },
}).single('file');

let activeRequests = 0;
function uploadDocument(
  handler: (req: Request, res: Response) => void | Promise<void>,
): RequestHandler {
  return (req, res, next) => {
    if (activeRequests >= 3) {
      next(new DocumentError('The server is busy. Please try again in a moment.', 429));
      return;
    }
    activeRequests++;
    let processing = false;
    let released = false;
    const release = () => {
      if (!released) activeRequests--;
      released = true;
    };
    res.once('close', () => {
      if (!processing) release();
    });
    upload(req, res, (error: unknown) => {
      if (error) {
        release();
        next(error);
        return;
      }
      if (res.destroyed) {
        release();
        return;
      }
      processing = true;
      // Keep the slot until processing ends, even if the browser disconnects.
      void Promise.resolve()
        .then(() => handler(req, res))
        .catch(next)
        .finally(release);
    });
  };
}

function requireFile(file: Express.Multer.File | undefined) {
  if (!file?.size) throw new DocumentError('Choose a non-empty file to continue.');
  return file;
}

function downloadName(name: string) {
  return (
    path
      .basename(name)
      .replace(/\.[^.]+$/, '')
      .replace(/[^a-zA-Z0-9 _-]/g, '_')
      .slice(0, 100) || 'document'
  );
}

app.get('/api/health', async (_req, res) => {
  res.json({ ok: true, wordConversion: Boolean(await findLibreOffice()) });
});
app.get('/api/sample', async (_req, res) => {
  res.type('pdf').send(Buffer.from(await samplePdf()));
});
app.post(
  '/api/inspect',
  uploadDocument(async (req, res) => {
    res.json(await inspectPdf(requireFile(req.file).buffer));
  }),
);
app.post(
  '/api/edit',
  uploadDocument(async (req, res) => {
    const file = requireFile(req.file);
    let raw: unknown;
    try {
      raw = JSON.parse(String(req.body.action));
    } catch {
      throw new DocumentError('The edit request is invalid.');
    }
    const action = actionSchema.parse(raw);
    const bytes = await editPdf(file.buffer, action);
    if (bytes.length > MAX_FILE_BYTES)
      throw new DocumentError('This edit would exceed the 25 MB file limit.', 413);
    res.type('pdf').send(Buffer.from(bytes));
  }),
);
app.post(
  '/api/convert',
  uploadDocument(async (req, res) => {
    const file = requireFile(req.file);
    const extension = path.extname(file.originalname).toLowerCase();
    if (extension !== '.doc' && extension !== '.docx')
      throw new DocumentError('Choose a .doc or .docx Word document.');
    const bytes = await convertWord(file.buffer, extension);
    res.attachment(`${downloadName(file.originalname)}.pdf`).send(Buffer.from(bytes));
  }),
);
app.use('/api', (_req, res) =>
  res.status(404).json({ error: 'This API endpoint does not exist.' }),
);

const dist = path.resolve(import.meta.dirname, '..', '..', 'dist');
app.use(express.static(dist));
app.get('/{*path}', (_req, res) => res.sendFile(path.join(dist, 'index.html')));

const errorHandler: ErrorRequestHandler = (error: unknown, _req, res, _next) => {
  if (error instanceof DocumentError) {
    res.status(error.status).json({ error: error.message });
  } else if (error instanceof ZodError) {
    res.status(400).json({ error: error.issues[0]?.message ?? 'The edit request is invalid.' });
  } else if (error instanceof multer.MulterError) {
    res.status(413).json({
      error:
        error.code === 'LIMIT_FILE_SIZE'
          ? 'Files must be 25 MB or smaller.'
          : 'Upload one file at a time, with a valid edit request.',
    });
  } else {
    console.error('Document request failed:', error);
    res.status(500).json({
      error:
        'The document could not be processed. Your current file is unchanged. Try another file or check the server logs.',
    });
  }
};
app.use(errorHandler);
