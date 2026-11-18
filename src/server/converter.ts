import { execFile } from 'node:child_process';
import { access, mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { DocumentError, inspectPdf } from './documents.ts';
import { MAX_FILE_BYTES } from '../shared.ts';

const exec = promisify(execFile);
const root = path.resolve(import.meta.dirname, '..', '..');

export async function findLibreOffice(): Promise<string | null> {
  const candidates = [
    process.env.LIBREOFFICE_PATH,
    path.join(root, '.tools', 'LibreOffice', 'program', 'soffice.exe'),
    'C:\\Program Files\\LibreOffice\\program\\soffice.exe',
    'C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe',
    '/usr/bin/libreoffice',
    '/usr/bin/soffice',
    '/Applications/LibreOffice.app/Contents/MacOS/soffice',
  ].filter((value): value is string => Boolean(value));
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !('code' in error) ||
        !['ENOENT', 'EACCES'].includes(String(error.code))
      )
        throw error;
    }
  }
  return null;
}

export async function convertWord(bytes: Uint8Array, extension: string): Promise<Uint8Array> {
  const isDoc =
    extension === '.doc' &&
    Buffer.from(bytes.subarray(0, 8)).equals(Buffer.from('d0cf11e0a1b11ae1', 'hex'));
  const isDocx =
    extension === '.docx' &&
    Buffer.from(bytes.subarray(0, 4)).equals(Buffer.from('504b0304', 'hex'));
  if (!isDoc && !isDocx)
    throw new DocumentError('The file content does not match a .doc or .docx document.');
  const executable = await findLibreOffice();
  if (!executable)
    throw new DocumentError(
      'Word conversion needs LibreOffice on this server. See the setup instructions.',
      503,
    );
  const directory = await mkdtemp(path.join(tmpdir(), 'paperwork-'));
  try {
    const profile = path.join(directory, 'profile');
    await mkdir(path.join(profile, 'user'), { recursive: true });
    await writeFile(
      path.join(profile, 'user', 'registrymodifications.xcu'),
      `<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry">
<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop></item>
<item oor:path="/org.openoffice.Office.Writer/Content/Update"><prop oor:name="Link" oor:op="fuse"><value>2</value></prop></item>
</oor:items>`,
    );
    const input = path.join(directory, `document${extension}`);
    await writeFile(input, bytes);
    try {
      await exec(
        executable,
        [
          `-env:UserInstallation=${pathToFileURL(profile).href}`,
          '--headless',
          '--nologo',
          '--nodefault',
          '--norestore',
          '--convert-to',
          'pdf:writer_pdf_Export',
          '--outdir',
          directory,
          input,
        ],
        { timeout: 60000, maxBuffer: 1024 * 1024, windowsHide: true },
      );
    } catch (error) {
      console.error('LibreOffice conversion failed:', error);
      throw new DocumentError(
        'Conversion failed or exceeded 60 seconds. Check that the document is not damaged or password-protected.',
        422,
      );
    }
    const output = path.join(directory, 'document.pdf');
    let size: number;
    try {
      size = (await stat(output)).size;
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
      throw new DocumentError(
        'LibreOffice could not convert this document. Try saving a new copy in Word.',
        422,
      );
    }
    if (size > MAX_FILE_BYTES)
      throw new DocumentError('The converted PDF exceeds the 25 MB limit.', 413);
    const converted = await readFile(output);
    await inspectPdf(converted);
    return converted;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
