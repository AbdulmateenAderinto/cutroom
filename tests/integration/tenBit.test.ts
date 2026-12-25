/**
 * 10-bit exports: a 10-bit 4:2:2 source (like Sony XAVC HS) keeps its precision through the LUT,
 * the colour sliders and the compositing, and comes out as real 10-bit ProRes or HEVC Main 10.
 *
 * The source is a smooth grey ramp with 128 10-bit levels (32 at 8 bits); a steep LUT (as an
 * S-Log3 → Rec.709 conversion is) stretches it over most of the range. Rounded to 8 bits before the
 * LUT, only ~32 bands would be left, which is the banding this guards against.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { runExport } from '../../src/main/export/exportRunner';
import { ffmpegPath } from '../../src/main/media/ffbin';
import { importLut, setLutDir } from '../../src/main/media/luts';
import { type ExportSettings, exportBitDepth, hasHighBitDepthVideo } from '../../src/shared/exportPlan';
import { BUILTIN_PRESETS, resolvePreset } from '../../src/shared/exportPresets';
import { type MediaRef, type Project, createProject } from '../../src/shared/model';
import { secondsToTicks } from '../../src/shared/time';
import { addClip, addMedia, setColor, setKeyframe, setTransition } from '../../src/shared/ops';
import { FIXTURE_DIR, OUTPUT_DIR, ensureDirs, ffprobe, mediaRefFor } from '../helpers/fixtures';

const W = 512;
const H = 64;
const R30 = { num: 30, den: 1 };
const work = mkdtempSync(path.join(os.tmpdir(), 'cutroom-10bit-'));
setLutDir(path.join(work, 'luts'));
let RAMP: MediaRef;
let lut: NonNullable<MediaRef['input']>['lut'];

beforeAll(async () => {
  ensureDirs();
  const file = path.join(FIXTURE_DIR, 'ramp-10bit-422.mov');
  if (!existsSync(file)) {
    // Y = 400 + x/4 (128 levels, ~0.38–0.53 of the range), no colour; 10-bit 4:2:2 ProRes HQ.
    execFileSync(ffmpegPath(), ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i',
      `color=c=gray:s=${W}x${H}:r=30:d=2,format=yuv422p10le,geq=lum=400+X/4:cb=512:cr=512,setparams=colorspace=bt709:range=tv`,
      '-c:v', 'prores_ks', '-profile:v', '3', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', file]);
  }
  RAMP = await mediaRefFor(file);
  // Steep contrast LUT: out = (in − 0.38) × 6.5, clamped (the same curve on each channel).
  const N = 33;
  const f = (v: number) => Math.min(1, Math.max(0, (v - 0.38) * 6.5)).toFixed(6);
  const rows: string[] = [];
  for (let b = 0; b < N; b++) for (let g = 0; g < N; g++) for (let r = 0; r < N; r++) rows.push(`${f(r / (N - 1))} ${f(g / (N - 1))} ${f(b / (N - 1))}`);
  const cube = path.join(work, 'steep.cube');
  writeFileSync(cube, `LUT_3D_SIZE ${N}\n${rows.join('\n')}\n`);
  lut = importLut(cube);
});

function project(withLut = true): Project {
  const m: MediaRef = withLut ? { ...RAMP, input: { lut } } : RAMP;
  const p = addMedia({ ...createProject('10bit'), canvas: { width: W, height: H, preset: 'custom' }, frameRate: R30 }, [m]);
  return addClip(p, m.id)!.project;
}
const settings = (name: string, over: Partial<ExportSettings>): ExportSettings => ({
  outputPath: path.join(OUTPUT_DIR, name), width: W, height: H, frameRate: R30, canvasMapping: 'fit',
  videoBitrateMbps: 20, x264Preset: 'veryfast', audioBitrateKbps: 192, ...over,
});

/** Distinct luma values along the middle row of frame `at` (read as 10-bit). */
function levels(file: string, at = 0.5): number {
  const raw = execFileSync(ffmpegPath(), ['-hide_banner', '-loglevel', 'error', '-ss', String(at), '-i', file, '-frames:v', '1',
    '-vf', `crop=${W}:1:0:${H / 2},format=gray10le`, '-f', 'rawvideo', '-']);
  const row = new Uint16Array(raw.buffer, raw.byteOffset, W);
  return new Set(row).size;
}

describe('10-bit export', () => {
  it('knows which settings and sources are 10-bit', () => {
    expect(hasHighBitDepthVideo(project())).toBe(true);
    expect(exportBitDepth({ codec: 'prores' })).toBe(10);
    expect(exportBitDepth({ codec: 'hevc', bitDepth: 10 })).toBe(10);
    expect(exportBitDepth({ codec: 'hevc' })).toBe(8);
    expect(exportBitDepth({ codec: 'h264', bitDepth: 10 })).toBe(8);
    const p = BUILTIN_PRESETS.find((x) => x.id === 'apple-hevc10-4k')!;
    expect(resolvePreset(p, 1920, 1080, R30, 20).bitDepth).toBe(10);
  });

  it('ProRes: 10-bit 4:2:2 all the way through the LUT and colour sliders', async () => {
    const p0 = project();
    const s = settings('tenbit-prores.mov', { codec: 'prores' });
    const r = await runExport(setColor(p0, p0.sequence.items[0].id, { contrast: 1.05, saturation: 1.1 }), s);
    expect(r.status, JSON.stringify(r).slice(0, 800)).toBe('done');
    const v = ffprobe(s.outputPath).streams.find((x: any) => x.codec_type === 'video');
    expect(v.pix_fmt).toBe('yuv422p10le');
    expect(levels(s.outputPath)).toBeGreaterThan(100);
  });

  it('HEVC Main 10: 10-bit 4:2:0, tagged hvc1 and BT.709', async () => {
    const s = settings('tenbit-hevc.mov', { codec: 'hevc', bitDepth: 10, rateControl: 'crf', crf: 12 });
    const r = await runExport(project(), s);
    expect(r.status, JSON.stringify(r).slice(0, 800)).toBe('done');
    const v = ffprobe(s.outputPath).streams.find((x: any) => x.codec_type === 'video');
    expect([v.codec_name, v.codec_tag_string, v.profile, v.pix_fmt, v.color_space]).toEqual(['hevc', 'hvc1', 'Main 10', 'yuv420p10le', 'bt709']);
    expect(levels(s.outputPath)).toBeGreaterThan(100);
  });

  it('8-bit H.264 still gets the LUT at full precision (more than the 32 bands an 8-bit input gives)', async () => {
    const s = settings('tenbit-to-h264.mp4', { codec: 'h264', rateControl: 'crf', crf: 12 });
    const r = await runExport(project(), s);
    expect(r.status).toBe('done');
    expect(ffprobe(s.outputPath).streams[0].pix_fmt).toBe('yuv420p');
    expect(levels(s.outputPath)).toBeGreaterThan(60);
  });

  it('animation, rotation and a crossfade keep 10 bits', async () => {
    let p = project();
    p = addClip(p, p.media[0].id)!.project;
    const [a, b] = p.sequence.items;
    p = setTransition(p, a.id, 'crossfade', secondsToTicks(0.5));
    p = setKeyframe(p, b.id, 'rotation', 0, 0);
    p = setKeyframe(p, b.id, 'opacity', 0, 1);
    const s = settings('tenbit-animated.mov', { codec: 'prores' });
    const r = await runExport(p, s);
    expect(r.status, JSON.stringify(r).slice(0, 800)).toBe('done');
    expect(ffprobe(s.outputPath).streams.find((x: any) => x.codec_type === 'video').pix_fmt).toBe('yuv422p10le');
    expect(levels(s.outputPath, 0.3)).toBeGreaterThan(100); // first clip, before the crossfade
    expect(levels(s.outputPath, 3.5)).toBeGreaterThan(100); // second clip, animated path
  });
});

describe('full-range 10-bit sources (Sony S-Log3 clips are flagged full range)', () => {
  let FULL: MediaRef;
  let ident: NonNullable<MediaRef['input']>['lut'];
  beforeAll(async () => {
    const file = path.join(FIXTURE_DIR, 'full-range-10bit-422.mp4');
    if (!existsSync(file)) {
      // RGB 192, 96, 64 as full-range BT.709 10-bit 4:2:2, untagged matrix (HD size, so BT.709), range flagged pc (like the Sony files).
      // Y'CbCr written directly (full-range codes, computed from RGB with BT.709 weights): FFmpeg's
      // own RGB → full-range conversion can silently produce limited-range codes.
      execFileSync(ffmpegPath(), ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=gray:s=1280x720:r=30:d=1,format=yuv422p10le',
        '-vf', 'geq=lum=458.5:cb=403.3:cr=710,setparams=range=pc',
        '-c:v', 'libx265', '-x265-params', 'lossless=1:log-level=error', '-pix_fmt', 'yuv422p10le', '-color_range', 'pc', file]);
    }
    FULL = await mediaRefFor(file);
    const rows: string[] = [];
    for (let b = 0; b < 2; b++) for (let g = 0; g < 2; g++) for (let r = 0; r < 2; r++) rows.push(`${r} ${g} ${b}`);
    const cube = path.join(work, 'identity.cube');
    writeFileSync(cube, `LUT_3D_SIZE 2\n${rows.join('\n')}\n`);
    ident = importLut(cube);
  });

  /**
   * Mean RGB (0–255) of the first frame, computed here from the raw limited-range BT.709 codes:
   * FFmpeg's own 10-bit → RGB readback is off by a level or two, which would hide a real error.
   */
  function rgb(file: string): number[] {
    const raw = execFileSync(ffmpegPath(), ['-hide_banner', '-loglevel', 'error', '-i', file, '-frames:v', '1',
      '-f', 'rawvideo', '-pix_fmt', 'yuv422p10le', '-'], { maxBuffer: 1 << 26 });
    const px = new Uint16Array(raw.buffer, raw.byteOffset, raw.length / 2);
    const n = 1280 * 720;
    const mean = (a: number, b: number) => { let t = 0; for (let k = a; k < b; k++) t += px[k]; return t / (b - a); };
    const y = (mean(0, n) - 64) / 876;
    const cb = (mean(n, n + n / 2) - 512) / 896;
    const cr = (mean(n + n / 2, 2 * n) - 512) / 896;
    const r = y + 1.5748 * cr;
    const b = y + 1.8556 * cb;
    const g = (y - 0.2126 * r - 0.0722 * b) / 0.7152;
    return [r, g, b].map((v) => v * 255);
  }

  for (const [name, codec, how] of [
    ['plain, 8-bit H.264', 'h264', 'plain'], ['plain, ProRes', 'prores', 'plain'],
    ['colour sliders, ProRes', 'prores', 'sliders'], ['LUT, ProRes', 'prores', 'lut'], ['LUT, H.264', 'h264', 'lut'],
  ] as const) {
    it(`keeps its colours (full-range chroma converted, not over-saturated): ${name}`, async () => {
      expect(FULL.info.colorRange).toBe('pc');
      const m: MediaRef = how === 'lut' ? { ...FULL, input: { lut: ident } } : FULL;
      let p = addMedia({ ...createProject('full'), canvas: { width: 1280, height: 720, preset: 'custom' }, frameRate: R30 }, [m]);
      p = addClip(p, m.id)!.project;
      // A slider move that changes nothing visible sends the clip through the RGB path.
      if (how === 'sliders') p = setColor(p, p.sequence.items[0].id, { lightness: 0.001 });
      const s = { ...settings(`full-range-${codec}-${how}.${codec === 'prores' ? 'mov' : 'mp4'}`, { codec, rateControl: 'crf', crf: 12 }), width: 1280, height: 720 };
      const r = await runExport(p, s);
      expect(r.status, JSON.stringify(r).slice(0, 800)).toBe('done');
      rgb(s.outputPath).forEach((v, i) => expect(Math.abs(v - [192, 96, 64][i]), `channel ${i}: ${v}`).toBeLessThanOrEqual(1.5));
    });
  }
});
