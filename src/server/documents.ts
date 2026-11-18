import { EngineError, EngineErrorCode, localEngine } from '@embedpdf/engine';
import {
  BlendMode,
  PDFDocument,
  StandardFonts,
  concatTransformationMatrix,
  degrees,
  popGraphicsState,
  pushGraphicsState,
  rgb,
} from 'pdf-lib';
import { getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { PDFPageProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { z } from 'zod';
import { MAX_PAGES } from '../shared.ts';
import type { DocumentInfo, EditAction, Point, Rect, TextLine } from '../shared.ts';

export class DocumentError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

const coordinate = z.number().finite().min(0).max(20000);
const point = z.tuple([coordinate, coordinate]);
const rect = z
  .tuple([coordinate, coordinate, coordinate, coordinate])
  .refine(([x0, y0, x1, y1]) => x1 > x0 && y1 > y0, 'Draw a non-empty rectangle.');
const pageIndex = z
  .number()
  .int()
  .min(0)
  .max(MAX_PAGES - 1);
const text = z
  .string()
  .max(2000)
  .refine((value) => !/[\r\n\t\0]/.test(value), 'Use a single line of text.');
const color = z.string().regex(/^#[0-9a-f]{6}$/i);

const engine = localEngine({ runtime: { prefer: 'wasm' } });
type EngineDocument = Awaited<ReturnType<typeof engine.open>>;
type ListedPage = Awaited<ReturnType<EngineDocument['pages']['list']>>['pages'][number];
type Matrix = [number, number, number, number, number, number];

interface QuadPoint {
  x: number;
  y: number;
}

interface TextQuad {
  upperLeft: QuadPoint;
  upperRight: QuadPoint;
  lowerLeft: QuadPoint;
  lowerRight: QuadPoint;
}

interface SourceLine extends TextLine {
  origin: Point;
  quads: TextQuad[];
}

interface InspectedDocument {
  info: DocumentInfo;
  lines: SourceLine[][];
  transforms: Matrix[];
}

interface PdfTextStyle {
  text: string;
  font: string;
  color: string;
  point: QuadPoint;
}

export const actionSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('replaceText'),
    page: pageIndex,
    lineId: z.number().int().min(0),
    text,
  }),
  z.object({
    type: z.literal('addText'),
    page: pageIndex,
    point,
    text: text.refine((value) => value.trim().length > 0),
    fontSize: z.number().min(8).max(72),
    color,
  }),
  z.object({ type: z.literal('highlight'), page: pageIndex, rect }),
  z.object({
    type: z.literal('ink'),
    page: pageIndex,
    points: z.array(point).min(2).max(3000),
    color,
  }),
  z.object({ type: z.literal('rotate'), page: pageIndex }),
  z.object({ type: z.literal('deletePage'), page: pageIndex }),
  z.object({ type: z.literal('movePage'), page: pageIndex, to: pageIndex }),
]);

function invalidPdfError(error: unknown): DocumentError {
  console.warn('PDF parsing failed:', error instanceof Error ? error.message : error);
  return new DocumentError('This PDF is damaged or unsupported. Try exporting it as a new PDF.');
}

async function openPdf(bytes: Uint8Array): Promise<EngineDocument> {
  if (!Buffer.from(bytes.subarray(0, 1024)).includes(Buffer.from('%PDF-'))) {
    throw new DocumentError('This file is not a PDF. Please upload a valid PDF document.');
  }
  let doc: EngineDocument;
  try {
    doc = await engine.open({ kind: 'bytes', bytes: Uint8Array.from(bytes) });
  } catch (error) {
    if (
      EngineError.is(error, EngineErrorCode.DocOpenFailed) ||
      EngineError.is(error, EngineErrorCode.MalformedPdf)
    ) {
      throw invalidPdfError(error);
    }
    throw error;
  }

  if (doc.security.passwordPrompt.state === 'required') {
    await doc.close();
    throw new DocumentError('Password-protected PDFs are not supported. Upload an unlocked copy.');
  }

  let pageCount: number;
  try {
    pageCount = (await doc.pages.list()).pageCount;
  } catch (error) {
    await doc.close();
    if (EngineError.is(error, EngineErrorCode.DocPasswordRequired)) {
      throw new DocumentError(
        'Password-protected PDFs are not supported. Upload an unlocked copy.',
      );
    }
    if (
      EngineError.is(error, EngineErrorCode.DocOpenFailed) ||
      EngineError.is(error, EngineErrorCode.MalformedPdf)
    ) {
      throw invalidPdfError(error);
    }
    throw error;
  }
  if (pageCount === 0 || pageCount > MAX_PAGES) {
    await doc.close();
    throw new DocumentError(`Please use a PDF containing 1 to ${MAX_PAGES} pages.`);
  }
  return doc;
}

function inverseTransform(transform: readonly number[]): Matrix {
  const a = transform[0]!;
  const b = transform[1]!;
  const c = transform[2]!;
  const d = transform[3]!;
  const e = transform[4]!;
  const f = transform[5]!;
  const determinant = a * d - b * c;
  if (!Number.isFinite(determinant) || determinant === 0) {
    throw new DocumentError('This PDF has an unsupported page transform.');
  }
  return [
    d / determinant,
    -b / determinant,
    -c / determinant,
    a / determinant,
    (c * f - d * e) / determinant,
    (b * e - a * f) / determinant,
  ];
}

function displayPoint(point: QuadPoint, page: ListedPage, transform: readonly number[]): QuadPoint {
  const pdfX = page.pdfCropBox.left + point.x;
  const pdfY = page.pdfCropBox.top - point.y;
  return {
    x: transform[0]! * pdfX + transform[2]! * pdfY + transform[4]!,
    y: transform[1]! * pdfX + transform[3]! * pdfY + transform[5]!,
  };
}

function pdfPoint(point: QuadPoint, transform: readonly number[]): QuadPoint {
  return {
    x: transform[0]! * point.x + transform[2]! * point.y + transform[4]!,
    y: transform[1]! * point.x + transform[3]! * point.y + transform[5]!,
  };
}

function textFromOperator(value: unknown): string {
  if (Array.isArray(value)) return value.map(textFromOperator).join('');
  if (typeof value !== 'object' || value === null) return '';
  const unicode = Reflect.get(value, 'unicode');
  return typeof unicode === 'string' ? unicode : '';
}

function rgbHex(red: number, green: number, blue: number): string {
  return (
    '#' +
    [red, green, blue]
      .map((channel) =>
        Math.round(Math.max(0, Math.min(1, channel)) * 255)
          .toString(16)
          .padStart(2, '0'),
      )
      .join('')
  );
}

function pdfJsFontName(
  commonObjects: {
    has(name: string): boolean;
    get(name: string): unknown;
  },
  name: string,
): string {
  if (!commonObjects.has(name)) return 'Helvetica';
  const value = commonObjects.get(name);
  if (typeof value !== 'object' || value === null) return 'Helvetica';
  const font = value as { loadedName?: unknown; bold?: unknown; italic?: unknown };
  const family = typeof font.loadedName === 'string' ? font.loadedName : 'Helvetica';
  return `${family}${font.bold === true ? ' Bold' : ''}${font.italic === true ? ' Italic' : ''}`;
}

async function textStyles(
  pdfPage: PDFPageProxy,
  viewportTransform: readonly number[],
): Promise<PdfTextStyle[]> {
  const content = await pdfPage.getTextContent();
  const operators = await pdfPage.getOperatorList();
  const shown: Array<{ text: string; fontName: string; font: string; color: string }> = [];
  let fontName = '';
  let color = '#000000';
  for (let index = 0; index < operators.fnArray.length; index++) {
    const operation = operators.fnArray[index];
    const args: unknown[] = operators.argsArray[index] ?? [];
    if (operation === OPS.setFillRGBColor && typeof args[0] === 'string') {
      color = args[0];
    } else if (operation === OPS.setFillGray && typeof args[0] === 'number') {
      color = rgbHex(args[0], args[0], args[0]);
    } else if (
      operation === OPS.setFillCMYKColor &&
      args.slice(0, 4).every((value) => typeof value === 'number')
    ) {
      const [cyan, magenta, yellow, black] = args as [number, number, number, number];
      color = rgbHex(
        1 - Math.min(1, cyan + black),
        1 - Math.min(1, magenta + black),
        1 - Math.min(1, yellow + black),
      );
    } else if (
      operation === OPS.setFont &&
      typeof args[0] === 'string' &&
      typeof args[1] === 'number'
    ) {
      fontName = args[0];
    } else if (operation === OPS.showText || operation === OPS.showSpacedText) {
      const text = textFromOperator(args[0]);
      if (text && fontName) {
        shown.push({ text, fontName, font: pdfJsFontName(pdfPage.commonObjs, fontName), color });
      }
    }
  }

  const styles: PdfTextStyle[] = [];
  let shownIndex = 0;
  for (const item of content.items) {
    if (!('str' in item) || !item.str.trim() || !item.fontName || !item.transform) {
      continue;
    }
    let styleIndex = shown.findIndex(
      (entry, index) =>
        index >= shownIndex &&
        entry.fontName === item.fontName &&
        (entry.text.includes(item.str!) || item.str!.includes(entry.text)),
    );
    if (styleIndex < 0) {
      styleIndex = shown.findIndex(
        (entry) =>
          entry.fontName === item.fontName &&
          (entry.text.includes(item.str!) || item.str!.includes(entry.text)),
      );
    }
    const style = styleIndex < 0 ? undefined : shown[styleIndex];
    if (styleIndex >= shownIndex) shownIndex = styleIndex + 1;
    styles.push({
      text: item.str,
      font: style?.font ?? 'Helvetica',
      color: style?.color ?? '#000000',
      point: pdfPoint({ x: item.transform[4]!, y: item.transform[5]! }, viewportTransform),
    });
  }
  return styles;
}

function displayRect(quads: TextQuad[], page: ListedPage, transform: readonly number[]): Rect {
  const points = quads.flatMap((quad) =>
    [quad.upperLeft, quad.upperRight, quad.lowerLeft, quad.lowerRight].map((point) =>
      displayPoint(point, page, transform),
    ),
  );
  if (!points.length) return [0, 0, 0, 0];
  return [
    Math.min(...points.map((point) => point.x)),
    Math.min(...points.map((point) => point.y)),
    Math.max(...points.map((point) => point.x)),
    Math.max(...points.map((point) => point.y)),
  ];
}

async function inspectDocumentPage(
  doc: EngineDocument,
  sourcePage: ListedPage,
  pdfPage: Parameters<typeof textStyles>[0],
  viewport: { width: number; height: number; transform: readonly number[] },
): Promise<SourceLine[]> {
  if (viewport.width > 20000 || viewport.height > 20000) {
    throw new DocumentError('This PDF has an unusually large page size and cannot be edited.');
  }
  const page = doc.page(sourcePage.ref);
  const layout = await page.text.layout();
  const styles = await textStyles(pdfPage, viewport.transform);
  const ranges = new Map<string, { start: number; count: number }>();
  for (const run of layout.runs) {
    if (!run.glyphs.length) continue;
    const range = layout.lineAt(run.start);
    if (range) ranges.set(`${range.start}:${range.count}`, range);
  }
  const lines: SourceLine[] = [];
  for (const range of [...ranges.values()].sort((left, right) => left.start - right.start)) {
    const value = await page.text.slice(range);
    if (!value.trim()) continue;
    const segments = layout.segments(range);
    const quads = segments.map((segment) => segment.quad);
    const rect = displayRect(quads, sourcePage, viewport.transform);
    const run = layout.runs.find(
      (item) =>
        item.start < range.start + range.count &&
        item.start + item.glyphs.length > range.start &&
        item.fontSize,
    );
    const fontSize = run?.fontSize ?? 12;
    const style =
      styles.find(
        (item) =>
          (value.includes(item.text) || item.text.includes(value)) &&
          item.point.x >= rect[0] - fontSize &&
          item.point.x <= rect[2] + fontSize &&
          item.point.y >= rect[1] - fontSize &&
          item.point.y <= rect[3] + fontSize,
      ) ?? styles.find((item) => value.includes(item.text) || item.text.includes(value));
    const editable =
      segments.length > 0 &&
      segments.every((segment) => {
        if (segment.advance < 0) return false;
        const upperLeft = displayPoint(segment.quad.upperLeft, sourcePage, viewport.transform);
        const upperRight = displayPoint(segment.quad.upperRight, sourcePage, viewport.transform);
        return Math.abs(upperLeft.y - upperRight.y) < 0.01 && upperRight.x > upperLeft.x;
      });
    lines.push({
      id: lines.length,
      text: value,
      rect,
      fontSize,
      font: style?.font ?? 'Helvetica',
      color: style?.color ?? '#000000',
      editable,
      origin: [rect[0], rect[1] + fontSize],
      quads,
    });
    if (lines.length > 10000) throw new DocumentError('This PDF is too complex to edit.');
  }
  return lines;
}

async function inspectDocument(doc: EngineDocument, bytes: Uint8Array): Promise<InspectedDocument> {
  const { pages: sourcePages } = await doc.pages.list();
  const task = getDocument({
    data: Uint8Array.from(bytes),
    useSystemFonts: true,
  });
  let pdf;
  try {
    pdf = await task.promise;
  } catch (error) {
    await task.destroy();
    throw invalidPdfError(error);
  }
  try {
    const pages: DocumentInfo['pages'] = [];
    const lines: SourceLine[][] = [];
    const transforms: Matrix[] = [];
    for (let index = 0; index < sourcePages.length; index++) {
      const pdfPage = await pdf.getPage(index + 1);
      try {
        const viewport = pdfPage.getViewport({ scale: 1 });
        const sourceLines = await inspectDocumentPage(doc, sourcePages[index]!, pdfPage, viewport);
        pages.push({
          width: viewport.width,
          height: viewport.height,
          lines: sourceLines.map(({ origin: _origin, quads: _quads, ...line }) => line),
        });
        lines.push(sourceLines);
        transforms.push(inverseTransform(viewport.transform));
      } finally {
        await pdfPage.cleanup();
      }
    }
    return { info: { pages }, lines, transforms };
  } finally {
    await task.destroy();
  }
}

export async function inspectPdf(bytes: Uint8Array): Promise<DocumentInfo> {
  const doc = await openPdf(bytes);
  try {
    return (await inspectDocument(doc, bytes)).info;
  } finally {
    await doc.close();
  }
}

function standardFont(name: string): StandardFonts {
  const bold = /bold|black|heavy/i.test(name);
  const italic = /italic|oblique/i.test(name);
  if (/times|serif|georgia|cambria/i.test(name)) {
    return bold
      ? italic
        ? StandardFonts.TimesRomanBoldItalic
        : StandardFonts.TimesRomanBold
      : italic
        ? StandardFonts.TimesRomanItalic
        : StandardFonts.TimesRoman;
  }
  if (/courier|mono|consolas/i.test(name)) {
    return bold ? StandardFonts.CourierBold : StandardFonts.Courier;
  }
  return bold
    ? italic
      ? StandardFonts.HelveticaBoldOblique
      : StandardFonts.HelveticaBold
    : italic
      ? StandardFonts.HelveticaOblique
      : StandardFonts.Helvetica;
}

function pdfColor(hex: string) {
  return rgb(
    parseInt(hex.slice(1, 3), 16) / 255,
    parseInt(hex.slice(3, 5), 16) / 255,
    parseInt(hex.slice(5, 7), 16) / 255,
  );
}

function assertInside([x, y]: Point, bounds: Rect) {
  if (x < bounds[0] || y < bounds[1] || x > bounds[2] || y > bounds[3]) {
    throw new DocumentError('Place the edit inside the page.');
  }
}

export async function editPdf(bytes: Uint8Array, input: EditAction): Promise<Uint8Array> {
  const action = actionSchema.parse(input);
  const source = await openPdf(bytes);
  let transform: Matrix;
  let bounds: Rect;
  let line: SourceLine | undefined;
  let workingBytes = bytes;
  try {
    const inspected = await inspectDocument(source, bytes);
    const count = inspected.info.pages.length;
    if (action.page >= count || (action.type === 'movePage' && action.to >= count)) {
      throw new DocumentError('That page no longer exists.');
    }
    if (action.type === 'deletePage' && count === 1) {
      throw new DocumentError('Keep at least one page in your document.');
    }
    bounds = [
      0,
      0,
      inspected.info.pages[action.page]!.width,
      inspected.info.pages[action.page]!.height,
    ];
    transform = inspected.transforms[action.page]!;
    if (action.type === 'replaceText') {
      line = inspected.lines[action.page]!.find((item) => item.id === action.lineId);
      if (!line?.editable) {
        throw new DocumentError(
          'This text cannot be edited. Scanned or rotated text can still be annotated.',
        );
      }
      const page = source.page((await source.pages.list()).pages[action.page]!.ref);
      const { annotation } = await page.annotations.create({
        subtype: 'redact',
        quadPoints: line.quads,
      });
      await source.redaction.apply({ annotations: [annotation.ref] });
      workingBytes = new Uint8Array(await source.download({ mode: 'rewrite' }));
    }
  } finally {
    await source.close();
  }
  const doc = await PDFDocument.load(workingBytes);
  const page = doc.getPage(action.page);
  if (action.type === 'rotate') {
    page.setRotation(degrees((page.getRotation().angle + 90) % 360));
  } else if (action.type === 'deletePage') {
    doc.removePage(action.page);
  } else if (action.type === 'movePage') {
    doc.removePage(action.page);
    doc.insertPage(action.to, page);
  } else {
    page.pushOperators(pushGraphicsState(), concatTransformationMatrix(...transform));
    if (action.type === 'replaceText' || action.type === 'addText') {
      const font = await doc.embedFont(standardFont(line?.font ?? 'Helvetica'));
      let size = action.type === 'addText' ? action.fontSize : line!.fontSize;
      let width: number;
      try {
        width = font.widthOfTextAtSize(action.text, size);
      } catch {
        throw new DocumentError(
          'This font supports Latin text only. Please use Latin characters for text edits.',
        );
      }
      const origin: Point =
        action.type === 'addText' ? [action.point[0], action.point[1] + size] : line!.origin;
      if (action.type === 'replaceText' && width > line!.rect[2] - line!.rect[0]) {
        size *= (line!.rect[2] - line!.rect[0]) / width;
        if (size < 5)
          throw new DocumentError('The replacement is too long for this line. Please shorten it.');
      }
      if (action.type === 'addText') {
        assertInside(action.point, bounds);
        assertInside([origin[0] + width, origin[1] + size * 0.25], bounds);
      }
      page.pushOperators(concatTransformationMatrix(1, 0, 0, -1, 0, 0));
      if (action.text) {
        page.drawText(action.text, {
          x: origin[0],
          y: -origin[1],
          size,
          font,
          color: pdfColor(action.type === 'addText' ? action.color : line!.color),
        });
      }
    } else if (action.type === 'highlight') {
      const [x0, y0, x1, y1] = action.rect;
      assertInside([x0, y0], bounds);
      assertInside([x1, y1], bounds);
      page.drawRectangle({
        x: x0,
        y: y0,
        width: x1 - x0,
        height: y1 - y0,
        color: rgb(1, 0.81, 0.1),
        opacity: 0.35,
        blendMode: BlendMode.Multiply,
      });
    } else if (action.type === 'ink') {
      action.points.forEach((item) => assertInside(item, bounds));
      for (let index = 1; index < action.points.length; index++) {
        const start = action.points[index - 1]!;
        const end = action.points[index]!;
        page.drawLine({
          start: { x: start[0], y: start[1] },
          end: { x: end[0], y: end[1] },
          thickness: 1.7,
          color: pdfColor(action.color),
        });
      }
    }
    page.pushOperators(popGraphicsState());
  }
  doc.setModificationDate(new Date());
  return doc.save();
}

export async function closePdfEngine(): Promise<void> {
  await engine.destroy();
}

export async function samplePdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const regular = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const navy = rgb(0.12, 0.17, 0.28);
  const blue = rgb(0.2, 0.36, 0.96);
  const first = doc.addPage([595, 842]);
  first.drawRectangle({ x: 0, y: 700, width: 595, height: 142, color: rgb(0.94, 0.96, 1) });
  first.drawText('PAPERWORK / A FRESH START', { x: 50, y: 784, size: 10, font: bold, color: blue });
  first.drawText('Make room for', { x: 50, y: 744, size: 30, font: bold, color: navy });
  first.drawText('your next big idea.', { x: 50, y: 706, size: 30, font: bold, color: navy });
  first.drawText('PROJECT OVERVIEW', { x: 50, y: 652, size: 10, font: bold, color: blue });
  const lines = [
    'A good document is the beginning of something great.',
    'Use this sample to make yourself at home.',
    '',
    'Click Edit text, then select a line to make it your own.',
    'Highlight an important detail or add a quick note.',
    'Draw your signature and make it official.',
  ];
  lines.forEach((value, index) =>
    first.drawText(value, {
      x: 50,
      y: 620 - index * 26,
      size: 13,
      font: regular,
      color: navy,
    }),
  );
  first.drawLine({
    start: { x: 50, y: 400 },
    end: { x: 545, y: 400 },
    thickness: 1,
    color: rgb(0.85, 0.88, 0.93),
  });
  first.drawText('Prepared for', { x: 50, y: 365, size: 10, font: regular, color: navy });
  first.drawText('Your next chapter', { x: 50, y: 342, size: 15, font: bold, color: navy });
  first.drawText('Your signature', { x: 50, y: 220, size: 10, font: regular, color: navy });
  first.drawLine({
    start: { x: 50, y: 155 },
    end: { x: 300, y: 155 },
    thickness: 1,
    color: rgb(0.6, 0.65, 0.75),
  });
  first.drawText('Made with a little less paperwork.', {
    x: 50,
    y: 50,
    size: 9,
    font: regular,
    color: navy,
  });
  const second = doc.addPage([595, 842]);
  second.drawText('A little space to think.', { x: 50, y: 752, size: 28, font: bold, color: navy });
  second.drawText('Add a note, sketch an idea, or start something new.', {
    x: 50,
    y: 716,
    size: 13,
    font: regular,
    color: navy,
  });
  for (let y = 650; y > 100; y -= 40) {
    second.drawLine({
      start: { x: 50, y },
      end: { x: 545, y },
      thickness: 0.5,
      color: rgb(0.9, 0.92, 0.95),
    });
  }
  doc.setTitle('A fresh start');
  return doc.save();
}
