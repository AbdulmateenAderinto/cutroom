/**
 * S-Log3 footage through the real FFmpeg: camera XML detection, the built-in S-Log3 → F-Log2 step
 * and per-clip gains, two LUTs in order, and LUTs used in place from a LUT folder (linked).
 *
 * Sources are like the Sony A7R VI's: 10-bit 4:2:2 HEVC, flagged full range, untagged, one flat
 * colour given directly as full-range Y'CbCr codes (S-Log3 code values as RGB).
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { runExport } from '../../src/main/export/exportRunner';
import { makeFreezeFrame, makeReversed } from '../../src/main/media/derived';
import { ffmpegPath } from '../../src/main/media/ffbin';
import { ensureLut, getLutDir, linkLut, listLutFolder, setLutDir } from '../../src/main/media/luts';
import { probeMedia } from '../../src/main/media/probe';
import { type PreStep, type Vec3, applyPreStep, linearToSlog3 } from '../../src/shared/cameraLog';
import type { ExportSettings } from '../../src/shared/exportPlan';
import { type MediaRef, createProject } from '../../src/shared/model';
import { addClip, addMedia } from '../../src/shared/ops';
import { FIXTURE_DIR, OUTPUT_DIR, ensureDirs, mediaRefFor } from '../helpers/fixtures';

const W = 1280;
const H = 720;
const R30 = { num: 30, den: 1 };
const work = mkdtempSync(path.join(os.tmpdir(), 'cutroom-slog3-'));
setLutDir(path.join(work, 'luts'));

/** A full-range 10-bit 4:2:2 HEVC clip of one RGB colour (0..1, BT.709 weights, as the camera writes S-Log3). */
function flatClip(name: string, rgb: Vec3): string {
  const file = path.join(FIXTURE_DIR, name);
  if (existsSync(file)) return file;
  const [r, g, b] = rgb;
  const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const cb = (b - y) / 1.8556;
  const cr = (r - y) / 1.5748;
  execFileSync(ffmpegPath(), ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `color=c=gray:s=${W}x${H}:r=30:d=1,format=yuv422p10le`,
    '-vf', `geq=lum=${(y * 1023).toFixed(2)}:cb=${(512 + cb * 1023).toFixed(2)}:cr=${(512 + cr * 1023).toFixed(2)},setparams=range=pc`,
    '-c:v', 'libx265', '-x265-params', 'lossless=1:log-level=error', '-pix_fmt', 'yuv422p10le', '-color_range', 'pc', file]);
  return file;
}

/** Mean RGB (0..1) of the first frame of an export, from its limited-range BT.709 10-bit codes. */
function rgb(file: string): number[] {
  const raw = execFileSync(ffmpegPath(), ['-hide_banner', '-loglevel', 'error', '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'yuv422p10le', '-'], { maxBuffer: 1 << 26 });
  const px = new Uint16Array(raw.buffer, raw.byteOffset, raw.length / 2);
  const n = W * H;
  const mean = (a: number, b: number) => { let t = 0; for (let k = a; k < b; k++) t += px[k]; return t / (b - a); };
  const y = (mean(0, n) - 64) / 876;
  const cb = (mean(n, n + n / 2) - 512) / 896;
  const cr = (mean(n + n / 2, 2 * n) - 512) / 896;
  const r = y + 1.5748 * cr;
  const b = y + 1.8556 * cb;
  return [r, (y - 0.2126 * r - 0.0722 * b) / 0.7152, b];
}

async function exportOf(m: MediaRef, name: string): Promise<number[]> {
  let p = addMedia({ ...createProject('slog3'), canvas: { width: W, height: H, preset: 'custom' }, frameRate: R30 }, [m]);
  p = addClip(p, m.id)!.project;
  const s: ExportSettings = { outputPath: path.join(OUTPUT_DIR, name), width: W, height: H, frameRate: R30, canvasMapping: 'fit', videoBitrateMbps: 20, x264Preset: 'veryfast', audioBitrateKbps: 192, codec: 'prores' };
  const r = await runExport(p, s);
  expect(r.status, JSON.stringify(r).slice(0, 800)).toBe('done');
  return rgb(s.outputPath);
}

/** A 2-point .cube: out = in·k + c on every channel. */
function affineCube(file: string, k: number, c: number) {
  const rows: string[] = [];
  for (let b = 0; b < 2; b++) for (let g = 0; g < 2; g++) for (let r = 0; r < 2; r++) rows.push([r, g, b].map((v) => (v * k + c).toFixed(6)).join(' '));
  writeFileSync(file, `LUT_3D_SIZE 2\n${rows.join('\n')}\n`);
}

const GREY = linearToSlog3(0.18); // 420/1023
const SKIN: Vec3 = [0.52, 0.44, 0.39];
let greyClip: MediaRef;
let skinClip: MediaRef;

beforeAll(async () => {
  ensureDirs();
  greyClip = await mediaRefFor(flatClip('slog3-grey.mp4', [GREY, GREY, GREY]));
  skinClip = await mediaRefFor(flatClip('slog3-skin.mp4', SKIN));
});

describe('S-Log3 clips', () => {
  it('recognises S-Log3 from the camera XML beside the clip (and only reads it)', async () => {
    const card = path.join(work, 'CLIP');
    mkdirSync(card, { recursive: true });
    copyFileSync(greyClip.path, path.join(card, 'C0274.MP4'));
    copyFileSync(greyClip.path, path.join(card, 'C0183.MP4'));
    const xml = (g: string, p: string) => `<?xml version="1.0" encoding="UTF-8"?>\n<NonRealTimeMeta xmlns="urn:schemas-professionalDisc:nonRealTimeMeta:ver.2.20">\n<Device manufacturer="Sony" modelName="ILCE-7RM6"/>\n<AcquisitionRecord><Group name="CameraUnitMetadataSet"><Item name="CaptureGammaEquation" value="${g}"/><Item name="CaptureColorPrimaries" value="${p}"/></Group></AcquisitionRecord>\n</NonRealTimeMeta>\n`;
    writeFileSync(path.join(card, 'C0274M01.XML'), xml('s-log3-cine', 's-gamut3-cine'));
    writeFileSync(path.join(card, 'C0183M01.XML'), xml('rec709', 'rec709'));
    const a = await probeMedia(path.join(card, 'C0274.MP4'));
    const b = await probeMedia(path.join(card, 'C0183.MP4'));
    expect(a.ok && a.info.camera).toEqual({ gamma: 's-log3-cine', primaries: 's-gamut3-cine', camera: 'ILCE-7RM6' });
    expect(b.ok && b.info.camera?.gamma).toBe('rec709');
    expect(greyClip.info.camera).toBeUndefined(); // no XML beside it
    expect(greyClip.info.colorRange).toBe('pc');
  });

  it('S-Log3 → F-Log2: mid grey lands at F-Log2 mid grey (0.391)', async () => {
    const out = await exportOf({ ...greyClip, input: { log: 's-log3', toFLog2: true } }, 'slog3-flog2-grey.mov');
    out.forEach((v) => expect(Math.abs(v - 0.391), `${out}`).toBeLessThan(0.006));
  });

  it('S-Log3 → F-Log2 with per-clip gains: a coloured patch matches the exact maths', async () => {
    const gains: Vec3 = [1.2, 1, 0.8];
    const want = applyPreStep({ log: 's-log3', toFLog2: true, gains }, SKIN);
    const out = await exportOf({ ...skinClip, input: { log: 's-log3', toFLog2: true, gains } }, 'slog3-flog2-skin.mov');
    out.forEach((v, i) => expect(Math.abs(v - want[i]), `${out} vs ${want}`).toBeLessThan(0.006));
  });

  it('gains alone keep S-Log3 (for a camera LUT after them): one stop = 2×', async () => {
    const want = applyPreStep({ log: 's-log3', gains: [2, 2, 2] }, [GREY, GREY, GREY]);
    expect(want[0] * 1023).toBeCloseTo(420 + 261.5 * Math.log10((0.36 + 0.01) / 0.19), 1);
    const out = await exportOf({ ...greyClip, input: { log: 's-log3', gains: [2, 2, 2] } }, 'slog3-gains.mov');
    out.forEach((v) => expect(Math.abs(v - want[0]), `${out}`).toBeLessThan(0.006));
  });

  it('a freeze frame has the conversion baked in; a reversed copy keeps the log values for it', async () => {
    const input: MediaRef['input'] = { log: 's-log3', toFLog2: true, gains: [1.2, 1, 0.8] };
    const want = applyPreStep(input as PreStep, SKIN);
    const still = await makeFreezeFrame(path.join(work, 'derived'), skinClip.path, skinClip.info, 0, input);
    const raw = execFileSync(ffmpegPath(), ['-loglevel', 'error', '-i', still, '-vf', 'crop=1:1,format=rgb24', '-f', 'rawvideo', '-']);
    want.forEach((v, i) => expect(Math.abs(raw[i] / 255 - v), `${[...raw]}`).toBeLessThan(0.008));
    const rev = await mediaRefFor(await makeReversed(path.join(work, 'derived'), skinClip.path, skinClip.info, 0, skinClip.info.duration));
    const out = await exportOf({ ...rev, input }, 'slog3-reversed.mov');
    out.forEach((v, i) => expect(Math.abs(v - want[i]), `${out} vs ${want}`).toBeLessThan(0.012)); // the copy is 8-bit
  });

  it('LUTs from a LUT folder are linked, not copied, and run in order: LUT, then look', async () => {
    const lib = path.join(work, 'My LUTs', 'Pack A');
    mkdirSync(lib, { recursive: true });
    affineCube(path.join(lib, 'half.cube'), 0.5, 0); // out = in / 2
    affineCube(path.join(lib, 'lift.cube'), 1, 0.2); // out = in + 0.2
    writeFileSync(path.join(work, 'My LUTs', 'notes.txt'), 'not a LUT');
    const list = listLutFolder(path.join(work, 'My LUTs'));
    expect(list.map((l) => `${l.group}/${l.name}`)).toEqual(['Pack A/half', 'Pack A/lift']);

    const lut = linkLut(list[0].path);
    const look = linkLut(list[1].path);
    expect(lut.linked && look.linked).toBe(true);
    expect(lstatSync(path.join(getLutDir(), lut.file)).isSymbolicLink()).toBe(true);
    // Grey S-Log3 (0.41) → half (0.205) → lift (0.405); the other order would give 0.305.
    const out = await exportOf({ ...greyClip, input: { log: 's-log3', lut, look } }, 'slog3-two-luts.mov');
    out.forEach((v) => expect(Math.abs(v - (GREY / 2 + 0.2)), `${out}`).toBeLessThan(0.006));

    // A changed or missing original is reported, never silently replaced.
    expect(ensureLut(lut)).toBeNull();
    affineCube(list[0].path, 0.4, 0);
    expect(ensureLut(lut)).toMatch(/has changed/);
    rmSync(list[0].path);
    expect(ensureLut(lut)).toMatch(/missing/);
  });
});
