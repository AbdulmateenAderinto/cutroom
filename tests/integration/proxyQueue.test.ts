/** Preview copies of many clips: a few at a time, and a changed look stops the copy it replaces. */
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeAll, expect, it } from 'vitest';
import { ffmpegPath } from '../../src/main/media/ffbin';
import { setLutDir } from '../../src/main/media/luts';
import { probeMedia } from '../../src/main/media/probe';
import { MAX_COPIES, makeProxy } from '../../src/main/media/proxy';
import type { MediaInfo, MediaInput } from '../../src/shared/model';

const work = mkdtempSync(path.join(os.tmpdir(), 'cutroom-queue-'));
setLutDir(path.join(work, 'luts'));
const files: string[] = [];
let info: MediaInfo;
const input = (g: number): MediaInput => ({ log: 's-log3', toFLog2: true, gains: [g, 1, 1] });

beforeAll(async () => {
  const src = path.join(work, 'src.mp4');
  execFileSync(ffmpegPath(), ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=30:d=2', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', src]);
  for (let i = 0; i < 5; i++) {
    const f = path.join(work, `c${i}.mp4`);
    copyFileSync(src, f);
    files.push(f);
  }
  const r = await probeMedia(src);
  if (!r.ok) throw new Error(r.error);
  info = r.info;
});

it('makes only a few copies at a time, and all of them in the end', async () => {
  const dir = path.join(work, 'a');
  mkdirSync(dir);
  let most = 0;
  const watch = setInterval(() => (most = Math.max(most, readdirSync(dir).filter((f) => f.includes('.partial')).length)), 5);
  const out = await Promise.all(files.map((f) => makeProxy(dir, f, info, undefined, input(1.1))));
  clearInterval(watch);
  expect(new Set(out).size).toBe(5);
  expect(out.every((f) => existsSync(f))).toBe(true);
  expect(most).toBeGreaterThan(0);
  expect(most).toBeLessThanOrEqual(MAX_COPIES);
});

it('a newer look replaces the copies being made and waiting; going back to the first look works', async () => {
  const dir = path.join(work, 'b');
  mkdirSync(dir);
  const first = files.map((f) => makeProxy(dir, f, info, undefined, input(1.1)).then(() => 'made', (e) => (e as Error).message));
  await new Promise((r) => setTimeout(r, 200));
  const second = files.map((f) => makeProxy(dir, f, info, undefined, input(1.2)).then(() => 'made', (e) => (e as Error).message));
  const third = files.map((f) => makeProxy(dir, f, info, undefined, input(1.1)));
  expect((await Promise.all(first)).every((s) => /Replaced/.test(s))).toBe(true);
  expect((await Promise.all(second)).every((s) => /Replaced/.test(s))).toBe(true);
  expect((await Promise.all(third)).every((f) => existsSync(f))).toBe(true);
  await new Promise((r) => setTimeout(r, 200));
  expect(readdirSync(dir).length).toBe(5); // nothing half-made left behind
});
