/**
 * Camera log footage: recognising it, and the built-in conversions that come before a LUT.
 *
 * Sony cameras (e.g. the A7R VI) don't tag S-Log3 in the video file itself: the picture profile is
 * only in the sidecar NonRealTimeMeta XML beside each clip (C0274.MP4 → C0274M01.XML):
 *   <Item name="CaptureGammaEquation" value="s-log3-cine"/>
 *   <Item name="CaptureColorPrimaries" value="s-gamut3-cine"/>
 *
 * The built-in step (inputPreStep) works on the clip's RGB as decoded (S-Log3 code values / 1023,
 * the clip being full range; or Rec.709 for standard clips) and can:
 *  - apply gains in linear light (per-clip white balance and exposure), and
 *  - re-encode S-Log3 / S-Gamut3.Cine as F-Log2 / F-Gamut, the input Fujifilm LUTs expect (e.g.
 *    the Phantom LUTs): S-Log3 → linear, S-Gamut3.Cine → F-Gamut (BT.2020 primaries, D65) by the
 *    3×3 matrix derived from the published primaries, then the F-Log2 curve.
 * It follows the published Sony and Fujifilm formulas; the one addition is that colours at or beyond
 * the edge of F-Gamut are eased inside it (compressGamut). It is written as a 65-point 3D LUT
 * (preStepCube) so preview copies and the export run it through the same FFmpeg lut3d as any other
 * LUT. Nothing here is taken from Sony's or Fujifilm's LUT files.
 */

export type LogEncoding = 's-log3';
export type Vec3 = [number, number, number];

/** What the camera's sidecar XML says about a clip ('' where it says nothing). */
export interface CameraProfile {
  gamma: string; // CaptureGammaEquation, e.g. "s-log3-cine", "rec709"
  primaries: string; // CaptureColorPrimaries, e.g. "s-gamut3-cine", "rec709"
  camera?: string; // Device modelName, e.g. "ILCE-7RM6"
}

const attr = (xml: string, item: string): string => {
  const m = new RegExp(`<Item\\s+name="${item}"\\s+value="([^"]*)"`, 'i').exec(xml);
  return m ? m[1].trim().toLowerCase() : '';
};

/** Reads a Sony NonRealTimeMeta XML; null when it isn't one or names no picture profile. */
export function parseSonyXml(xml: string): CameraProfile | null {
  if (!/<NonRealTimeMeta[\s>]/.test(xml)) return null;
  const gamma = attr(xml, 'CaptureGammaEquation');
  const primaries = attr(xml, 'CaptureColorPrimaries');
  if (!gamma && !primaries) return null;
  const model = /<Device\b[^>]*\bmodelName="([^"]*)"/.exec(xml)?.[1];
  return { gamma, primaries, ...(model ? { camera: model } : {}) };
}

/** Sidecar XML names for a clip: C0274.MP4 → C0274M01.XML (any Mnn, either case). */
export function sidecarPattern(videoFileName: string): RegExp | null {
  const base = videoFileName.replace(/\.[^.]+$/, '');
  if (!base || base === videoFileName) return null;
  return new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}M\\d\\d\\.xml$`, 'i');
}

/** The clip's log encoding according to its camera profile. Only S-Gamut3.Cine: plain S-Gamut3 would need another matrix. */
export function profileLog(p: CameraProfile | undefined): LogEncoding | undefined {
  return p && /^s-?log3/.test(p.gamma) && /cine/.test(p.primaries) ? 's-log3' : undefined;
}
export function profileLabel(p: CameraProfile | undefined): string {
  if (!p) return '';
  if (profileLog(p)) return 'S-Log3 / S-Gamut3.Cine';
  if (/^s-?log3/.test(p.gamma)) return `S-Log3 / ${p.primaries || 'unknown gamut'}, not converted`;
  return p.gamma === 'rec709' ? 'Rec.709' : p.gamma || p.primaries;
}

// --- Transfer curves -----------------------------------------------------------------------

/** Sony S-Log3 (code value / 1023) → scene linear (0.18 = mid grey). */
export function slog3ToLinear(v: number): number {
  const cv = v * 1023;
  return cv >= 171.2102946929 ? Math.pow(10, (cv - 420) / 261.5) * 0.19 - 0.01 : ((cv - 95) * 0.01125) / (171.2102946929 - 95);
}
export function linearToSlog3(x: number): number {
  return (x >= 0.01125 ? 420 + Math.log10((x + 0.01) / 0.19) * 261.5 : (x * (171.2102946929 - 95)) / 0.01125 + 95) / 1023;
}

/** Fujifilm F-Log2 (data sheet v1.0): scene linear → code value / 1023 (0.18 → 0.391). */
const FL2 = { a: 5.555556, b: 0.064829, c: 0.245281, d: 0.384316, e: 8.799461, f: 0.092864, cut1: 0.000889 };
export function linearToFlog2(x: number): number {
  return x >= FL2.cut1 ? FL2.c * Math.log10(FL2.a * x + FL2.b) + FL2.d : FL2.e * x + FL2.f;
}
export function flog2ToLinear(v: number): number {
  const cut2 = FL2.e * FL2.cut1 + FL2.f;
  return v >= cut2 ? (Math.pow(10, (v - FL2.d) / FL2.c) - FL2.b) / FL2.a : (v - FL2.f) / FL2.e;
}

/**
 * Standard clips ↔ linear light, for gains: display light at gamma 2.4 (BT.1886), since their
 * picture is already finished for a display.
 */
export function rec709ToLinear(v: number): number {
  return Math.pow(Math.max(0, v), 2.4);
}
export function linearToRec709(x: number): number {
  return Math.pow(Math.max(0, x), 1 / 2.4);
}

// --- Gamut ---------------------------------------------------------------------------------

type M3 = number[][];
const mul = (a: M3, b: M3): M3 => a.map((row) => [0, 1, 2].map((j) => row[0] * b[0][j] + row[1] * b[1][j] + row[2] * b[2][j]));
function inv(m: M3): M3 {
  const [[a, b, c], [d, e, f], [g, h, i]] = m;
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [
    [A / det, -(b * i - c * h) / det, (b * f - c * e) / det],
    [B / det, (a * i - c * g) / det, -(a * f - c * d) / det],
    [C / det, -(a * h - b * g) / det, (a * e - b * d) / det],
  ];
}
/** RGB → XYZ for primaries (x,y of R, G, B) and a white point. */
function rgbToXyz(p: [number, number][], w: [number, number]): M3 {
  const col = ([x, y]: [number, number]) => [x / y, 1, (1 - x - y) / y];
  const P = [0, 1, 2].map((r) => p.map((xy) => col(xy)[r]));
  const W = col(w);
  const S = mul(inv(P), [[W[0]], [W[1]], [W[2]]].map((r) => [r[0], 0, 0])).map((r) => r[0]);
  return P.map((row) => row.map((v, j) => v * S[j]));
}
const D65: [number, number] = [0.3127, 0.329];
export const S_GAMUT3_CINE: [number, number][] = [[0.766, 0.275], [0.225, 0.8], [0.089, -0.087]];
export const F_GAMUT: [number, number][] = [[0.708, 0.292], [0.17, 0.797], [0.131, 0.046]]; // = BT.2020
/** Linear S-Gamut3.Cine → linear F-Gamut (rows sum to 1: white stays white). */
export const SG3C_TO_FGAMUT: M3 = mul(inv(rgbToXyz(F_GAMUT, D65)), rgbToXyz(S_GAMUT3_CINE, D65));

// --- The built-in step before the LUTs -----------------------------------------------------

export interface PreStep {
  log?: LogEncoding; // how the clip is encoded (absent = Rec.709)
  toFLog2?: boolean; // re-encode S-Log3 / S-Gamut3.Cine as F-Log2 / F-Gamut (only with log)
  gains?: Vec3; // linear-light gains (white balance and exposure)
}

export const GAIN_LIMITS: [number, number] = [0.1, 8];
const unity = (g: Vec3 | undefined) => !g || g.every((v) => v === 1);

/** Gains cleaned up: three finite numbers in range, rounded to 4 decimals; undefined = none. */
export function legalGains(g: unknown): Vec3 | undefined {
  if (!Array.isArray(g) || g.length !== 3 || !g.every((v) => typeof v === 'number' && Number.isFinite(v))) return undefined;
  const out = g.map((v) => Math.round(Math.min(GAIN_LIMITS[1], Math.max(GAIN_LIMITS[0], v)) * 1e4) / 1e4) as Vec3;
  return unity(out) ? undefined : out;
}

/** The step, or null when there is nothing to do. */
export function preStep(s: PreStep): PreStep | null {
  const gains = legalGains(s.gains);
  const toFLog2 = !!s.toFLog2 && s.log === 's-log3';
  if (!toFLog2 && !gains) return null;
  return { ...(s.log ? { log: s.log } : {}), ...(toFLog2 ? { toFLog2 } : {}), ...(gains ? { gains } : {}) };
}

/** Version of the maths: part of the file name, so a change never reuses an old file. */
const PRE_VERSION = 1;
export const PRE_SIZE = 65;
export const PRE_FILE_RE = /^cr-(slog3|rec709)(-flog2)?(-g\d+\.\d{4}-\d+\.\d{4}-\d+\.\d{4})?-v\d+\.cube$/;

/** File name of the step's LUT in the app's LUT folder (only [a-z0-9.-], safe in a filter graph). */
export function preStepFile(s: PreStep): string {
  const g = s.gains ? `-g${s.gains.map((v) => v.toFixed(4)).join('-')}` : '';
  return `cr-${s.log === 's-log3' ? 'slog3' : 'rec709'}${s.toFLog2 ? '-flog2' : ''}${g}-v${PRE_VERSION}.cube`;
}

/** The step applied to one RGB value (0..1 code values), exactly. */
export function applyPreStep(s: PreStep, rgb: Vec3): Vec3 {
  const log = s.log === 's-log3';
  const g = s.gains ?? [1, 1, 1];
  let lin = rgb.map((v, i) => (log ? slog3ToLinear(v) : rec709ToLinear(v)) * g[i]) as Vec3;
  if (log && s.toFLog2) {
    const m = SG3C_TO_FGAMUT;
    lin = compressGamut([0, 1, 2].map((r) => m[r][0] * lin[0] + m[r][1] * lin[1] + m[r][2] * lin[2]) as Vec3);
    return lin.map((x) => clamp01(linearToFlog2(x))) as Vec3;
  }
  return lin.map((x) => clamp01(log ? linearToSlog3(x) : linearToRec709(x))) as Vec3;
}
const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

/**
 * S-Gamut3.Cine reaches a little beyond F-Gamut (BT.2020), most of all in deep blue: such colours
 * come out of the matrix with a negative channel. Rather than clip them (a sharp bend that a 3D
 * LUT can't follow, and flat patches in saturated lights), they are eased into F-Gamut the way the
 * ACES reference gamut compression does: by each channel's distance from the largest one, as a
 * ratio, so the result is the same at every brightness. Colours less than 80 % of the way to the
 * gamut edge are unchanged; beyond that the distance is eased so it approaches the edge but never
 * crosses it (the farthest S-Gamut3.Cine colour, its blue primary at 1.19, lands at 0.95).
 */
const GC = { threshold: 0.8, power: 1.2 };
const GC_SCALE = 1 - GC.threshold;
export function compressGamut(rgb: Vec3): Vec3 {
  const ach = Math.max(rgb[0], rgb[1], rgb[2]);
  if (ach <= 0) return [0, 0, 0];
  return rgb.map((x) => {
    const d = (ach - x) / ach;
    if (d <= GC.threshold) return x;
    const t = (d - GC.threshold) / GC_SCALE;
    const dc = GC.threshold + GC_SCALE * t / Math.pow(1 + Math.pow(t, GC.power), 1 / GC.power);
    return ach - dc * ach;
  }) as Vec3;
}

/** The step as a .cube 3D LUT (red changing fastest, as the format requires). */
export function preStepCube(s: PreStep, size = PRE_SIZE): string {
  const lines = [`TITLE "Cutroom ${preStepFile(s).replace(/\.cube$/, '')}"`, `LUT_3D_SIZE ${size}`, 'DOMAIN_MIN 0 0 0', 'DOMAIN_MAX 1 1 1'];
  const n = size - 1;
  for (let b = 0; b < size; b++)
    for (let g = 0; g < size; g++)
      for (let r = 0; r < size; r++) {
        const o = applyPreStep(s, [r / n, g / n, b / n]);
        lines.push(`${o[0].toFixed(6)} ${o[1].toFixed(6)} ${o[2].toFixed(6)}`);
      }
  return lines.join('\n') + '\n';
}

/**
 * Per-clip gains from a text file, one clip per line, e.g. "C0258: R 0.6241 G 0.7070 B 0.7611"
 * or "C0255: clip WB/exposure gains R0.880 G1.000 B0.846". Keys are the clip names (upper case).
 */
export function parseGainsFile(text: string): Record<string, Vec3> {
  const out: Record<string, Vec3> = {};
  for (const line of text.split(/\r?\n/)) {
    const name = /^\s*([A-Za-z0-9_-]+)/.exec(line)?.[1];
    const r = /\bR\s*([0-9]*\.?[0-9]+)/.exec(line);
    const g = /\bG\s*([0-9]*\.?[0-9]+)/.exec(line);
    const b = /\bB\s*([0-9]*\.?[0-9]+)/.exec(line);
    if (name && r && g && b) out[name.toUpperCase()] = [Number(r[1]), Number(g[1]), Number(b[1])];
  }
  return out;
}
