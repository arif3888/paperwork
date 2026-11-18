import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import type { Server } from 'node:http';
import { PDFDocument, StandardFonts, degrees } from 'pdf-lib';
import { localEngine } from '@embedpdf/engine';
import { app } from './app.ts';
import { closePdfEngine, editPdf, inspectPdf, samplePdf } from './documents.ts';
import { convertWord, findLibreOffice } from './converter.ts';

const sample = await samplePdf();
const renderEngine = localEngine({ runtime: { prefer: 'wasm' } });
const exec = promisify(execFile);
let server: Server;
let base: string;

before(async () => {
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const address = server.address();
      assert(address && typeof address !== 'string');
      base = `http://127.0.0.1:${address.port}`;
      resolve();
    });
  });
});
after(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  await renderEngine.destroy();
  await closePdfEngine();
});

async function textOf(bytes: Uint8Array) {
  return (await inspectPdf(bytes)).pages
    .flatMap((page) => page.lines.map((line) => line.text))
    .join('\n');
}

test('replacement removes original text, preserves neighbors, and keeps placement', async () => {
  const before = (await inspectPdf(sample)).pages[0]!;
  const original = before.lines.find((line) => line.text === 'Make room for')!;
  assert.equal(original.color, '#1f2b47');
  assert.equal(original.font, 'Helvetica Bold');
  const edited = await editPdf(sample, {
    type: 'replaceText',
    page: 0,
    lineId: original.id,
    text: 'Your new idea',
  });
  const after = (await inspectPdf(edited)).pages[0]!;
  const editedText = await textOf(edited);
  assert(!editedText.includes('Make room for'));
  assert(editedText.includes('Your new idea'));
  assert(editedText.includes('your next big idea.'));
  const replacement = after.lines.find((line) => line.text === 'Your new idea')!;
  assert.equal(replacement.color, original.color);
  assert.equal(replacement.font, original.font);
  assert(Math.abs(original.rect[0] - replacement.rect[0]) < 0.1);
  assert(Math.abs(original.rect[1] - replacement.rect[1]) < 3);
  assert.equal(after.lines.length, before.lines.length);
});

test('empty replacement deletes only the selected text', async () => {
  const edited = await editPdf(sample, { type: 'replaceText', page: 0, lineId: 0, text: '' });
  const editedText = await textOf(edited);
  assert(!editedText.includes('PAPERWORK / A FRESH START'));
  assert(editedText.includes('Make room for'));
});

test('adds searchable text and rejects overflow and unsupported characters', async () => {
  const action = {
    type: 'addText' as const,
    page: 1,
    point: [60, 220] as [number, number],
    text: 'Approved today',
    fontSize: 16,
    color: '#26334d',
  };
  const edited = await editPdf(sample, action);
  assert((await textOf(edited)).includes('Approved today'));
  await assert.rejects(editPdf(sample, { ...action, point: [590, 820] }), /inside the page/);
  await assert.rejects(editPdf(sample, { ...action, text: '\u{1f680}' }), /Latin/);
  await assert.rejects(
    editPdf(sample, {
      type: 'replaceText',
      page: 0,
      lineId: 0,
      text: 'Very long replacement '.repeat(30),
    }),
    /too long/,
  );
});

async function renderedPixels(bytes: Uint8Array, pageNumber: number) {
  const doc = await renderEngine.open({ kind: 'bytes', bytes: Uint8Array.from(bytes) });
  try {
    const { pages } = await doc.pages.list();
    const image = await doc
      .page(pages[pageNumber]!.ref)
      .render.image({ viewport: { kind: 'width', width: 595 }, format: 'png' });
    return new Uint8Array(await (await image.blob()).arrayBuffer());
  } finally {
    await doc.close();
  }
}

test('highlights and signatures visibly change the exported PDF without removing text', async () => {
  const highlighted = await editPdf(sample, {
    type: 'highlight',
    page: 0,
    rect: [48, 198, 190, 221],
  });
  assert.notDeepEqual(await renderedPixels(highlighted, 0), await renderedPixels(sample, 0));
  assert.equal(await textOf(highlighted), await textOf(sample));
  const signed = await editPdf(highlighted, {
    type: 'ink',
    page: 0,
    points: [
      [50, 650],
      [80, 620],
      [100, 652],
      [140, 630],
    ],
    color: '#26334d',
  });
  assert.notDeepEqual(await renderedPixels(signed, 0), await renderedPixels(highlighted, 0));
  assert.equal(await textOf(signed), await textOf(sample));
});

test('rotation, reordering, deletion and last-page protection persist', async () => {
  const rotated = await editPdf(sample, { type: 'rotate', page: 0 });
  const info = await inspectPdf(rotated);
  assert.equal(info.pages[0]!.width, 842);
  assert.equal(info.pages[0]!.height, 595);
  const moved = await editPdf(rotated, { type: 'movePage', page: 0, to: 1 });
  const movedInfo = await inspectPdf(moved);
  assert.equal(movedInfo.pages[1]!.width, 842);
  assert(movedInfo.pages[0]!.lines.some((line) => line.text === 'A little space to think.'));
  const deleted = await editPdf(moved, { type: 'deletePage', page: 1 });
  assert.equal((await inspectPdf(deleted)).pages.length, 1);
  await assert.rejects(editPdf(deleted, { type: 'deletePage', page: 0 }), /at least one page/);
  await assert.rejects(editPdf(deleted, { type: 'rotate', page: 99 }), /no longer exists/);
});

test('added text follows displayed coordinates on rotated and cropped pages', async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([600, 800]);
  page.setCropBox(40, 60, 500, 660);
  page.setRotation(degrees(90));
  page.drawText('Original rotated text', { x: 100, y: 600, size: 14, font });
  const input = await doc.save();
  const result = await editPdf(input, {
    type: 'addText',
    page: 0,
    point: [70, 120],
    fontSize: 16,
    color: '#000000',
    text: 'Visible coordinates',
  });
  const line = (await inspectPdf(result)).pages[0]!.lines.find(
    (line) => line.text === 'Visible coordinates',
  )!;
  assert(line.editable);
  assert(Math.abs(line.rect[0] - 70) < 0.5);
  assert(Math.abs(line.rect[1] - 120) < 3);
  const replaced = await editPdf(result, {
    type: 'replaceText',
    page: 0,
    lineId: line.id,
    text: 'New coordinates',
  });
  const replacedText = await textOf(replaced);
  assert(replacedText.includes('New coordinates'));
  assert(!replacedText.includes('Visible coordinates'));
});

test('HTTP upload, edit, and validation report real errors', async () => {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(sample)]), 'sample.pdf');
  const response = await fetch(`${base}/api/inspect`, { method: 'POST', body: form });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).pages.length, 2);

  form.append(
    'action',
    JSON.stringify({ type: 'replaceText', page: 0, lineId: 0, text: 'HTTP VERIFIED' }),
  );
  const edited = await fetch(`${base}/api/edit`, { method: 'POST', body: form });
  assert.equal(edited.status, 200);
  assert.match(edited.headers.get('content-type')!, /application\/pdf/);
  assert((await textOf(new Uint8Array(await edited.arrayBuffer()))).includes('HTTP VERIFIED'));

  const invalid = new FormData();
  invalid.append('file', new Blob(['not a PDF']), 'fake.pdf');
  const rejected = await fetch(`${base}/api/inspect`, { method: 'POST', body: invalid });
  assert.equal(rejected.status, 400);
  assert.match((await rejected.json()).error, /not a PDF/);
  const missing = await fetch(`${base}/api/inspect`, { method: 'POST', body: new FormData() });
  assert.equal(missing.status, 400);
  form.set('action', '{bad json');
  const malformed = await fetch(`${base}/api/edit`, { method: 'POST', body: form });
  assert.equal(malformed.status, 400);
  const unsupported = new FormData();
  unsupported.append('file', new Blob(['not Word']), 'fake.docx');
  const word = await fetch(`${base}/api/convert`, { method: 'POST', body: unsupported });
  assert.equal(word.status, 400);
});

test('25 MB upload limit is enforced at the API', async () => {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(25 * 1024 * 1024 + 1)]), 'too-large.pdf');
  const response = await fetch(`${base}/api/inspect`, { method: 'POST', body: form });
  assert.equal(response.status, 413);
  assert.match((await response.json()).error, /25 MB/);
});

const libreOffice = await findLibreOffice();
test(
  'real DOC and DOCX uploads convert to readable, editable PDFs',
  {
    skip: !libreOffice && 'Install LibreOffice to run conversion integration tests',
    timeout: 180000,
  },
  async () => {
    assert(libreOffice);
    const directory = await mkdtemp(path.join(tmpdir(), 'paperwork-test-'));
    try {
      const input = path.join(directory, 'source.txt');
      await writeFile(input, 'Word conversion verified\nA document ready to edit and download.\n');
      const profile = pathToFileURL(path.join(directory, 'profile')).href;
      for (const [extension, filter] of [
        ['docx', 'Office Open XML Text'],
        ['doc', 'MS Word 97'],
      ]) {
        await exec(
          libreOffice,
          [
            `-env:UserInstallation=${profile}`,
            '--headless',
            '--convert-to',
            `${extension}:${filter}`,
            '--outdir',
            directory,
            input,
          ],
          { timeout: 60000, windowsHide: true },
        );
        const wordBytes = await readFile(path.join(directory, `source.${extension}`));
        const form = new FormData();
        form.append('file', new Blob([wordBytes]), `source.${extension}`);
        const response = await fetch(`${base}/api/convert`, { method: 'POST', body: form });
        assert.equal(response.status, 200, await response.clone().text());
        assert.match(response.headers.get('content-disposition')!, /source\.pdf/);
        const converted = new Uint8Array(await response.arrayBuffer());
        assert((await textOf(converted)).includes('Word conversion verified'));
        const lines = (await inspectPdf(converted)).pages[0]!.lines;
        const target = lines.find((line) => line.text.includes('Word conversion verified'))!;
        const edited = await editPdf(converted, {
          type: 'replaceText',
          page: 0,
          lineId: target.id,
          text: 'Conversion and editing verified',
        });
        const editedText = await textOf(edited);
        assert(editedText.includes('Conversion and editing verified'));
        assert(!editedText.includes('Word conversion verified'));
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test('Word format validation rejects mislabeled uploads', async () => {
  await assert.rejects(convertWord(Buffer.from('invalid'), '.doc'), /does not match/);
  await assert.rejects(convertWord(Buffer.from('invalid'), '.docx'), /does not match/);
});
