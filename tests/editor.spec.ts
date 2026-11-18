import { test, expect } from '@playwright/test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { closePdfEngine, inspectPdf } from '../src/server/documents.ts';
import { findLibreOffice } from '../src/server/converter.ts';

test.afterAll(async () => {
  await closePdfEngine();
});

test('upload, replace real text, annotate, organize, undo, and download', async ({
  page,
  request,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'A little less paperwork.' })).toBeVisible();
  const sample = await request.get('/api/sample');
  await page.getByLabel('Upload a document').setInputFiles({
    name: 'test-document.pdf',
    mimeType: 'application/pdf',
    buffer: await sample.body(),
  });
  await expect(page.getByRole('heading', { name: 'test-document.pdf' })).toBeVisible();
  await page.getByRole('button', { name: 'Edit: Make room for', exact: true }).click();
  await page.getByLabel('Replacement text').fill('My new project');
  await page.getByRole('button', { name: 'Apply text' }).click();
  await expect(
    page.getByRole('button', { name: 'Edit: My new project', exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Edit: Make room for', exact: true })).toHaveCount(
    0,
  );

  await page.getByRole('button', { name: 'Add text', exact: true }).click();
  await page.getByTestId('pdf-page').click({ position: { x: 90, y: 370 } });
  await page.getByLabel('Your text', { exact: true }).fill('Browser verified');
  await page.getByRole('button', { name: 'Apply text' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Change applied' })).toBeVisible();

  await page.getByRole('button', { name: 'Highlight', exact: true }).click();
  let box = (await page.getByTestId('pdf-page').boundingBox())!;
  await page.mouse.move(box.x + 55, box.y + 240);
  await page.mouse.down();
  await page.mouse.move(box.x + 250, box.y + 260, { steps: 8 });
  await page.mouse.up();
  await expect(page.getByRole('status').filter({ hasText: 'Change applied' })).toBeVisible();

  await page.getByRole('button', { name: 'Sign', exact: true }).click();
  box = (await page.getByTestId('pdf-page').boundingBox())!;
  await page.mouse.move(box.x + 90, box.y + 500);
  await page.mouse.down();
  await page.mouse.move(box.x + 110, box.y + 480, { steps: 5 });
  await page.mouse.move(box.x + 145, box.y + 510, { steps: 5 });
  await page.mouse.up();
  await expect(page.getByRole('status').filter({ hasText: 'Change applied' })).toBeVisible();

  await page.getByRole('button', { name: 'Move page later' }).click();
  await expect(page.getByRole('button', { name: 'Go to page 2' })).toHaveAttribute(
    'aria-current',
    'page',
  );
  await page.getByRole('button', { name: 'Rotate clockwise' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Change applied' })).toBeVisible();
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Last change undone' })).toBeVisible();

  const downloadEvent = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download PDF', exact: true }).click();
  const download = await downloadEvent;
  expect(download.suggestedFilename()).toBe('test-document-edited.pdf');
  const output = await readFile((await download.path())!);
  const info = await inspectPdf(output);
  expect(info.pages).toHaveLength(2);
  const text = info.pages.flatMap((page) => page.lines.map((line) => line.text)).join('\n');
  expect(text).toContain('My new project');
  expect(text).toContain('Browser verified');
  expect(text).not.toContain('Make room for');
  expect(info.pages[1]!.width).toBe(595);
  expect(errors).toEqual([]);
});

test('invalid uploads are explained and the sample remains usable', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('Upload a document').setInputFiles({
    name: 'broken.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from('not a PDF'),
  });
  await expect(page.getByRole('alert')).toContainText('not a PDF');
  await page.getByRole('button', { name: 'Try a sample' }).click();
  await expect(page.getByRole('heading', { name: 'A fresh start.pdf' })).toBeVisible();
  await page.getByRole('button', { name: 'Go to page 2' }).click();
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Delete page' }).click();
  await expect(page.getByRole('button', { name: 'Delete page' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Go to page 2' })).toHaveCount(0);
});

test('mobile workspace fits and editing controls stay reachable', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Choose a file' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.getByRole('button', { name: 'Try a sample' }).click();
  await expect(page.getByRole('button', { name: 'Download PDF', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Edit: Make room for', exact: true }).click();
  await page.getByLabel('Replacement text').fill('Mobile update');
  await page.getByRole('button', { name: 'Apply text' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Change applied' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test('Word upload converts in the browser workflow and downloads as a PDF', async ({ page }) => {
  test.setTimeout(150000);
  const libreOffice = await findLibreOffice();
  test.skip(!libreOffice, 'Install LibreOffice to verify the Word conversion browser workflow.');
  const directory = await mkdtemp(path.join(tmpdir(), 'paperwork-browser-'));
  try {
    const input = path.join(directory, 'browser-word.txt');
    await writeFile(input, 'Word browser workflow verified\nReady to share.\n');
    await promisify(execFile)(
      libreOffice!,
      [
        `-env:UserInstallation=${pathToFileURL(path.join(directory, 'profile')).href}`,
        '--headless',
        '--convert-to',
        'docx:Office Open XML Text',
        '--outdir',
        directory,
        input,
      ],
      { timeout: 60000, windowsHide: true },
    );
    await page.goto('/');
    await page.getByRole('tab', { name: 'Word to PDF' }).click();
    await page.getByLabel('Upload a document').setInputFiles({
      name: 'browser-word.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      buffer: await readFile(path.join(directory, 'browser-word.docx')),
    });
    await expect(page.getByRole('heading', { name: 'browser-word.pdf' })).toBeVisible({
      timeout: 90000,
    });
    await expect(
      page.getByRole('button', { name: 'Edit: Word browser workflow verified', exact: true }),
    ).toBeVisible();
    const downloadEvent = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download PDF', exact: true }).click();
    const download = await downloadEvent;
    expect(download.suggestedFilename()).toBe('browser-word-edited.pdf');
    const info = await inspectPdf(await readFile((await download.path())!));
    expect(
      info.pages[0]!.lines.some((line) => line.text === 'Word browser workflow verified'),
    ).toBe(true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
