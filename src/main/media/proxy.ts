/**
 * Preview copies for files the preview (Chromium) can't play. Made once with FFmpeg in the
 * background and cached in the app's data folder; the export always reads the original.
 *
 *   remux     picture copied as-is into MP4, sound converted to AAC (fast)
 *   transcode H.264 copy, at most 1920×1080, every frame kept at its original time
 *   audio     AAC copy of a sound file
 *   image     PNG copy of a still image (HEIC: the JPEG made by heic.ts)
 *   low       (proxy mode) a transcode at most 960×540, for smooth playback of large footage
 *
 * Colours: the transcode reads the source with the same matrix/range the export uses and writes
 * BT.709, so preview and export agree.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { inputLutFiles, inputRecipe, inputTransformChain, isKeyed, sourceColorSteps } from '../../shared/exportPlan';
import type { MediaInfo, MediaInput, MediaRef } from '../../shared/model';
import { ticksToSeconds } from '../../shared/time';
import { hardwareDecodeArgs } from '../export/encoders';
import { ffmpegPath } from './ffbin';
import { getConvertDir, heicToJpeg, isHeic } from './heic';
import { ensureInputLuts, getLutDir } from './luts';

const VERSION = 1; // bump to invalidate cached copies after changing the recipes below

export function proxyPath(dir: string, file: string, mode: NonNullable<MediaInfo['preview']>, recipe = ''): string {
  // Keyed copies keep their transparency: VP9 with alpha in WebM (Chromium plays it).
  const keyed = recipe.includes('key:');
  const st = statSync(file);
  const key = createHash('sha1').update(`${path.resolve(file)}|${st.size}|${st.mtimeMs}|${mode}|v${VERSION}${recipe ? `|${recipe}` : ''}`).digest('hex');
  const ext = mode === 'image' ? 'png' : mode === 'audio' ? 'm4a' : keyed ? 'webm' : 'mp4';
  return path.join(dir, `${key}.${ext}`);
}

/** Proxy mode copies fit in this box (either orientation). */
export const LOW_BOX = { long: 960, short: 540 };

/** Fit within 1920×1080 (960×540 for proxy mode; either orientation), even sizes, square pixels. */
export function proxySize(info: MediaInfo, low = false): { w: number; h: number } {
  const long = Math.max(info.displayWidth, info.displayHeight);
  const short = Math.min(info.displayWidth, info.displayHeight);
  const box = low ? LOW_BOX : { long: 1920, short: 1080 };
  const k = Math.min(1, box.long / long, box.short / short);
  const even = (v: number) => Math.max(2, 2 * Math.round(v / 2));
  return { w: even(info.displayWidth * k), h: even(info.displayHeight * k) };
}

/**
 * FFmpeg arguments for a preview copy. `hwDecode`: input options for hardware decoding (see
 * hardwareDecodeArgs), used only where the picture is decoded (transcoded copies).
 */
export function proxyArgs(file: string, info: MediaInfo, mode: NonNullable<MediaInfo['preview']>, out: string, input?: MediaInput, low = false, hwDecode: string[] = []): string[] {
  const head = ['-hide_banner', '-nostdin', '-y', '-loglevel', 'error', '-progress', 'pipe:1', '-nostats', ...(mode === 'transcode' ? hwDecode : []), '-i', file];
  const sound = ['-c:a', 'aac', '-b:a', '192k', '-ac', '2'];
  if (mode === 'audio') return [...head, '-vn', '-map', '0:a:0', ...sound, '-f', 'mp4', out];
  if (mode === 'image') return [...head, '-frames:v', '1', '-f', 'image2', '-c:v', 'png', out];
  const maps = ['-map', '0:v:0', ...(info.hasAudio ? ['-map', '0:a:0'] : [])];
  if (mode === 'remux') {
    return [...head, ...maps, '-c:v', 'copy', ...(info.hasAudio ? sound : []), '-movflags', '+faststart', '-f', 'mp4', out];
  }
  const { w, h } = proxySize(info, low);
  // Same colour interpretation as the export (and the preview of the original would use).
  const platform = process.platform === 'darwin' ? 'mac' : 'other';
  // Shrunk before the LUTs, except for a colour key (its edges are cut at full size, as in the export).
  const keyed = isKeyed({ info, input } as MediaRef);
  const xform = inputTransformChain({ info, input } as MediaRef, platform, keyed ? undefined : { w, h });
  const c = sourceColorSteps(info, platform);
  const inM = c.matrix === 'bt601' ? ':in_color_matrix=bt601' : ':in_color_matrix=bt709';
  // With an input transform (tone mapping, LUT, key) the export's own chain makes RGB(A) first.
  if (keyed) {
    return [
      ...head, ...maps, '-vf', `${xform}scale=w=${w}:h=${h}:flags=bicubic:out_color_matrix=bt709:out_range=tv,format=yuva420p,setsar=1`,
      '-fps_mode', 'passthrough', '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-auto-alt-ref', '0', '-deadline', 'realtime', '-cpu-used', '8',
      '-row-mt', '1', '-crf', '18', '-b:v', '0', '-g', '15',
      '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709',
      ...(info.hasAudio ? ['-c:a', 'libopus', '-b:a', '160k', '-ac', '2'] : []), '-f', 'webm', out,
    ];
  }
  const vf = xform
    ? `${xform}scale=w=${w}:h=${h}:flags=bicubic:out_color_matrix=bt709:out_range=tv,format=yuv420p,setsar=1`
    : `${c.tagSource}${c.toBt709}scale=w=${w}:h=${h}:flags=bicubic${inM}:in_range=${c.range}:out_color_matrix=bt709:out_range=tv,format=yuv420p,setsar=1`;
  return [
    ...head, ...maps, '-vf', vf,
    // Every frame at its original time (VFR included), frequent keyframes for quick seeking.
    '-fps_mode', 'passthrough', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-g', '15', '-bf', '0',
    '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709',
    ...(info.hasAudio ? sound : []), '-movflags', '+faststart', '-f', 'mp4', out,
  ];
}

/**
 * Copies being made or waiting. Only a few are made at a time: one 4K 10-bit clip through LUTs
 * needs about 1 GB of memory and all processor cores, and setting up a whole camera card asks for
 * dozens at once. When a file's look changes, its earlier copy is no longer needed and is stopped.
 */
export const MAX_COPIES = 2;
interface Job {
  promise: Promise<string>;
  slot: string; // file and size: a newer copy of the same one replaces this
  cancelled: boolean;
  start: (() => void) | null; // set while waiting for its turn
  child: ChildProcess | null;
  cancel: () => void;
}
const jobs = new Map<string, Job>();
const waiting: Job[] = [];
let active = 0;
let partialSeq = 0;

function turn(job: Job): Promise<void> {
  if (active < MAX_COPIES) {
    active++;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    job.start = resolve;
    waiting.push(job);
  });
}
function done() {
  const next = waiting.shift();
  if (next) {
    const start = next.start!;
    next.start = null;
    start(); // takes over this place
  } else active--;
}

/**
 * Make (or reuse) the preview copy. Remuxing falls back to transcoding if the copy can't be made.
 * A file with an input transform (tone mapping, LUT) always gets a transcoded copy with it applied.
 * `low`: the smaller proxy-mode copy (always transcoded; video only).
 */
export function makeProxy(dir: string, file: string, info: MediaInfo, onProgress?: (fraction: number) => void, input?: MediaInput, low = false): Promise<string> {
  if (low && (info.kind ?? 'video') !== 'video') return Promise.reject(new Error('Proxy copies are made for video only.'));
  const recipe = inputRecipe({ info, input } as MediaRef) + (low ? '|low' : '');
  const mode = recipe ? 'transcode' : info.preview;
  if (!mode || mode === 'native') return Promise.resolve(file);
  if (mode === 'image' && isHeic(file)) return heicToJpeg(getConvertDir() ?? path.join(dir, '..', 'converted'), file);
  if (input) {
    const problem = ensureInputLuts({ info, input, name: path.basename(file) });
    if (problem) return Promise.reject(new Error(problem));
  }
  const out = proxyPath(dir, file, mode, recipe);
  if (existsSync(out)) return Promise.resolve(out);
  const same = jobs.get(out);
  if (same) return same.promise;
  const slot = `${path.resolve(file)}|${low}`;
  for (const [key, j] of jobs) {
    if (j.slot !== slot) continue;
    jobs.delete(key);
    j.cancel();
  }
  const job: Job = { promise: Promise.resolve(out), slot, cancelled: false, start: null, child: null, cancel: () => {} };
  const stopped = new Promise<never>((_, reject) => {
    job.cancel = () => {
      job.cancelled = true;
      const i = waiting.indexOf(job);
      if (i >= 0) waiting.splice(i, 1);
      job.child?.kill('SIGKILL');
      reject(new Error('Replaced by a newer preview copy.'));
    };
  });
  const work = async () => {
    await turn(job);
    try {
      const hw = await hardwareDecodeArgs();
      // Hardware decoding first; if that copy fails, the same copy decoded in software.
      const make = (m: NonNullable<MediaInfo['preview']>, o: string, inp?: MediaInput, lo = false) =>
        run(job, dir, file, info, m, o, onProgress, inp, lo, hw).catch((e) => (hw.length && m !== 'remux' && !job.cancelled ? run(job, dir, file, info, m, o, onProgress, inp, lo) : Promise.reject(e)));
      return await make(mode, out, input, low).catch((e) => {
        if (mode !== 'remux' || job.cancelled) throw e;
        return make('transcode', proxyPath(dir, file, 'transcode'));
      });
    } finally {
      done();
    }
  };
  job.promise = Promise.race([work(), stopped]).finally(() => {
    if (jobs.get(out) === job) jobs.delete(out);
  });
  jobs.set(out, job);
  return job.promise;
}

function run(job: Job, dir: string, file: string, info: MediaInfo, mode: NonNullable<MediaInfo['preview']>, out: string, onProgress?: (f: number) => void, input?: MediaInput, low = false, hwDecode: string[] = []): Promise<string> {
  if (job.cancelled) return Promise.reject(new Error('Replaced by a newer preview copy.'));
  if (existsSync(out)) return Promise.resolve(out);
  mkdirSync(dir, { recursive: true });
  const partial = `${out}.${++partialSeq}.partial${path.extname(out)}`;
  const total = ticksToSeconds(info.duration);
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpegPath(), proxyArgs(file, info, mode, partial, input, low, hwDecode), { stdio: ['ignore', 'pipe', 'pipe'], cwd: inputLutFiles({ info, input } as MediaRef).length ? getLutDir() : undefined });
    job.child = p;
    let err = '';
    p.stderr.on('data', (d) => {
      err = (err + d.toString()).slice(-10000);
    });
    p.stdout.on('data', (d) => {
      const m = /out_time_us=(\d+)/.exec(d.toString());
      if (m && total > 0 && info.kind !== 'image') onProgress?.(Math.min(0.99, Number(m[1]) / 1e6 / total));
    });
    p.on('error', reject);
    p.on('close', (code) => {
      job.child = null;
      if (code === 0 && existsSync(partial)) {
        renameSync(partial, out);
        onProgress?.(1);
        resolve(out);
      } else {
        rmSync(partial, { force: true });
        reject(new Error(err.trim().split('\n').pop() || `FFmpeg exited with ${code}`));
      }
    });
  });
}
