/**
 * 3D LUTs (.cube) used as media input transforms. Each chosen LUT gets a file in the app's LUT
 * folder named by its content hash (<sha1>.cube), so FFmpeg can be pointed at a plain file name (it
 * runs with that folder as its working directory) and nothing in a filter graph needs escaping.
 *
 * A LUT picked with "Choose .cube…" is copied there. A LUT picked from a LUT folder (the person's
 * own library, e.g. bought LUTs) is not copied: the app's file is a symbolic link to the original,
 * and the original is hashed again whenever it is used, so a changed or missing file is reported
 * instead of silently giving another look. Cutroom's own built-in step (cr-….cube, see
 * shared/cameraLog.ts) is written there too, from its maths.
 */
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { inputPreStep } from '../../shared/exportPlan';
import type { LutRef, MediaRef } from '../../shared/model';
import { preStepCube, preStepFile } from '../../shared/cameraLog';

let lutDir: string | null = null;
export function setLutDir(dir: string) {
  lutDir = dir;
}
export function getLutDir(): string {
  return lutDir ?? path.join(process.cwd(), '.cutroom-luts');
}

/** Checks a .cube file well enough to give a clear message (FFmpeg does the real parsing). */
export function checkCube(text: string): string | null {
  const m = /^\s*LUT_3D_SIZE\s+(\d+)/m.exec(text);
  if (!m) return /^\s*LUT_1D_SIZE/m.test(text) ? 'This is a 1D LUT; a 3D LUT (.cube with LUT_3D_SIZE) is needed.' : 'Not a .cube 3D LUT (no LUT_3D_SIZE line).';
  const n = Number(m[1]);
  if (n < 2 || n > 129) return `Unsupported LUT size ${n}.`;
  const rows = text.split(/\r?\n/).filter((l) => /^\s*[-+]?(\d|\.\d)/.test(l) && l.trim().split(/\s+/).length === 3).length;
  if (rows < n * n * n) return `The LUT has ${rows} entries; ${n * n * n} expected.`;
  return null;
}

function hashed(source: string): string {
  const data = readFileSync(source);
  const problem = checkCube(data.toString('utf8'));
  if (problem) throw new Error(problem);
  return `${createHash('sha1').update(data).digest('hex')}.cube`;
}

/** Check a .cube and copy it into the app's LUT folder. */
export function importLut(source: string): LutRef {
  const file = hashed(source);
  mkdirSync(getLutDir(), { recursive: true });
  const dest = path.join(getLutDir(), file);
  if (!existsSync(dest)) copyFileSync(source, dest);
  return { file, name: path.basename(source), source };
}

/** Check a .cube and use it in place: the app's file is a link to it (falls back to a copy where links can't be made). */
export function linkLut(source: string): LutRef {
  const abs = path.resolve(source);
  const file = hashed(abs);
  mkdirSync(getLutDir(), { recursive: true });
  const dest = path.join(getLutDir(), file);
  let isLink = false;
  try {
    isLink = lstatSync(dest).isSymbolicLink();
    if (isLink && readlinkSync(dest) !== abs) {
      unlinkSync(dest); // same content found elsewhere: point at the file chosen now
      isLink = false;
    }
  } catch {}
  if (!isLink && !existsSync(dest)) {
    try {
      symlinkSync(abs, dest);
    } catch {
      copyFileSync(abs, dest);
      return { file, name: path.basename(abs), source: abs };
    }
  }
  return { file, name: path.basename(abs), source: abs, ...(lstatSync(dest).isSymbolicLink() ? { linked: true } : {}) };
}

/** Make sure the app's file exists and still holds this LUT (copied or linked again from the original if needed). */
export function ensureLut(lut: LutRef): string | null {
  const dest = path.join(getLutDir(), lut.file);
  const changed = `The LUT “${lut.name}” has changed since it was chosen; choose it again.`;
  try {
    if (lut.linked) {
      if (!existsSync(lut.source)) return `The LUT “${lut.name}” is missing (${lut.source}). Is its folder or drive connected?`;
      const again = linkLut(lut.source);
      return again.file === lut.file ? null : changed;
    }
    if (existsSync(dest)) return null;
    if (existsSync(lut.source)) {
      const again = importLut(lut.source);
      return again.file === lut.file ? null : changed;
    }
  } catch (e) {
    return (e as Error).message;
  }
  return `The LUT “${lut.name}” is missing (${lut.source}).`;
}

/** Everything a media file's input transform reads from the LUT folder: its LUTs, and the built-in step written if needed. */
export function ensureInputLuts(m: Pick<MediaRef, 'info' | 'input' | 'name'>): string | null {
  for (const l of [m.input?.lut, m.input?.look]) {
    if (!l) continue;
    const problem = ensureLut(l);
    if (problem) return problem;
  }
  const pre = inputPreStep(m as MediaRef);
  if (pre) {
    const dest = path.join(getLutDir(), preStepFile(pre));
    if (!existsSync(dest)) {
      mkdirSync(getLutDir(), { recursive: true });
      const tmp = `${dest}.${process.pid}.tmp`;
      writeFileSync(tmp, preStepCube(pre));
      renameSync(tmp, dest);
    }
  }
  return null;
}

/** .cube files in a folder and its subfolders (a few levels deep), for the LUT picker. */
export function listLutFolder(dir: string, maxDepth = 4): { path: string; name: string; group: string }[] {
  const out: { path: string; name: string; group: string }[] = [];
  const walk = (d: string, depth: number) => {
    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory() && depth < maxDepth) walk(p, depth + 1);
      else if (e.isFile() && /\.cube$/i.test(e.name)) out.push({ path: p, name: e.name.replace(/\.cube$/i, ''), group: path.relative(dir, d) });
    }
  };
  walk(dir, 0);
  return out.sort((a, b) => a.group.localeCompare(b.group) || a.name.localeCompare(b.name, undefined, { numeric: true }));
}
