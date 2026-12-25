import { describe, expect, it } from 'vitest';
import {
  PRE_FILE_RE, SG3C_TO_FGAMUT, applyPreStep, compressGamut, flog2ToLinear, legalGains, linearToFlog2, linearToRec709, linearToSlog3,
  parseGainsFile, parseSonyXml, preStep, preStepCube, preStepFile, profileLabel, profileLog, rec709ToLinear, sidecarPattern, slog3ToLinear,
} from '../../src/shared/cameraLog';
import { inputLutFiles, inputRecipe, inputTransformChain } from '../../src/shared/exportPlan';
import { type MediaRef, createProject } from '../../src/shared/model';
import { addMedia, setMediaInput } from '../../src/shared/ops';
import { parseProject, serializeProject } from '../../src/shared/serialize';

const XML = (gamma: string, prim: string) => `<?xml version="1.0" encoding="UTF-8"?>
<NonRealTimeMeta xmlns="urn:schemas-professionalDisc:nonRealTimeMeta:ver.2.20">
	<Device manufacturer="Sony" modelName="ILCE-7RM6" serialNo="4294967295"/>
	<AcquisitionRecord>
		<Group name="CameraUnitMetadataSet">
			<Item name="CaptureGammaEquation" value="${gamma}"/>
			<Item name="CaptureColorPrimaries" value="${prim}"/>
			<Item name="CodingEquations" value="rec709"/>
		</Group>
	</AcquisitionRecord>
</NonRealTimeMeta>`;

describe('camera XML', () => {
  it('reads the picture profile from a Sony sidecar', () => {
    const p = parseSonyXml(XML('s-log3-cine', 's-gamut3-cine'))!;
    expect(p).toEqual({ gamma: 's-log3-cine', primaries: 's-gamut3-cine', camera: 'ILCE-7RM6' });
    expect(profileLog(p)).toBe('s-log3');
    expect(profileLabel(p)).toBe('S-Log3 / S-Gamut3.Cine');
    const std = parseSonyXml(XML('rec709', 'rec709'))!;
    expect(profileLog(std)).toBeUndefined();
    expect(profileLabel(std)).toBe('Rec.709');
    expect(profileLog(parseSonyXml(XML('s-log3', 's-gamut3'))!)).toBeUndefined(); // another gamut: not converted as Cine
    expect(parseSonyXml('<foo/>')).toBeNull();
  });
  it('matches the sidecar name of a clip', () => {
    const re = sidecarPattern('C0274.MP4')!;
    expect(re.test('C0274M01.XML')).toBe(true);
    expect(re.test('c0274m02.xml')).toBe(true);
    expect(re.test('C0275M01.XML')).toBe(false);
    expect(re.test('C0274.XML')).toBe(false);
    expect(sidecarPattern('noext')).toBeNull();
  });
});

describe('transfer curves and gamut', () => {
  it('S-Log3 and F-Log2 match their published values', () => {
    expect(linearToSlog3(0.18) * 1023).toBeCloseTo(420, 3);
    expect(linearToSlog3(0) * 1023).toBeCloseTo(95, 3);
    expect(linearToSlog3(0.9) * 1023).toBeCloseTo(598, 0);
    expect(linearToFlog2(0.18)).toBeCloseTo(0.391, 3);
    for (const x of [0, 0.0005, 0.01, 0.18, 1, 10]) {
      expect(slog3ToLinear(linearToSlog3(x))).toBeCloseTo(x, 6);
      expect(flog2ToLinear(linearToFlog2(x))).toBeCloseTo(x, 6);
      expect(rec709ToLinear(linearToRec709(Math.min(1, x)))).toBeCloseTo(Math.min(1, x), 6);
    }
  });
  it('S-Gamut3.Cine → F-Gamut keeps white and is the known matrix', () => {
    for (const row of SG3C_TO_FGAMUT) expect(row[0] + row[1] + row[2]).toBeCloseTo(1, 6);
    // Reference: Sony's published S-Gamut3.Cine → XYZ matrix, then XYZ → ITU-R BT.2020 (both D65).
    const ref = [[0.96004642, 0.11953301, -0.07957937], [-0.05223949, 1.26430568, -0.21206621], [-0.0288405, -0.05952097, 1.08836143]];
    ref.forEach((row, i) => row.forEach((v, j) => expect(SG3C_TO_FGAMUT[i][j]).toBeCloseTo(v, 5)));
  });
  it('colours beyond F-Gamut are eased in, not clipped; others are unchanged', () => {
    expect(compressGamut([0.5, 0.3, 0.2])).toEqual([0.5, 0.3, 0.2]); // well inside: unchanged
    const blue = SG3C_TO_FGAMUT.map((row) => row[2]) as [number, number, number]; // S-Gamut3.Cine blue primary
    expect(Math.min(...blue)).toBeLessThan(0);
    const c = compressGamut(blue);
    expect(Math.min(...c)).toBeGreaterThan(0);
    expect(c[2]).toBeCloseTo(blue[2], 9); // the largest channel is kept
    // Same at every brightness.
    const c4 = compressGamut(blue.map((v) => v * 4) as [number, number, number]);
    c4.forEach((v, i) => expect(v).toBeCloseTo(c[i] * 4, 9));
  });
  it('S-Log3 mid grey becomes F-Log2 mid grey, and greys stay grey', () => {
    const grey = linearToSlog3(0.18);
    const out = applyPreStep({ log: 's-log3', toFLog2: true }, [grey, grey, grey]);
    for (const v of out) expect(v).toBeCloseTo(0.391, 3);
  });
  it('gains work in linear light: 2× = one stop, and white balance is per channel', () => {
    const grey = linearToSlog3(0.18);
    const out = applyPreStep({ log: 's-log3', gains: [2, 1, 0.5] }, [grey, grey, grey]);
    expect(slog3ToLinear(out[0])).toBeCloseTo(0.36, 4);
    expect(slog3ToLinear(out[1])).toBeCloseTo(0.18, 4);
    expect(slog3ToLinear(out[2])).toBeCloseTo(0.09, 4);
    const std = applyPreStep({ gains: [1, 1, 1] }, [0.5, 0.25, 0.75]);
    const std2 = applyPreStep({ gains: [2, 1, 1] }, [0.5, 0.25, 0.75]);
    expect(std2[0]).toBeCloseTo(0.5 * 2 ** (1 / 2.4), 6); // standard clips: gamma 2.4 light
    std.forEach((v, i) => expect(v).toBeCloseTo([0.5, 0.25, 0.75][i], 6));
  });
});

describe('built-in step as a LUT', () => {
  it('is only made when there is something to do', () => {
    expect(preStep({})).toBeNull();
    expect(preStep({ log: 's-log3' })).toBeNull();
    expect(preStep({ toFLog2: true })).toBeNull(); // F-Log2 needs S-Log3
    expect(preStep({ gains: [1, 1, 1] })).toBeNull();
    expect(legalGains([1, 1.00001, 1])).toBeUndefined();
    expect(legalGains([0.6241, 0.707, 0.7611])).toEqual([0.6241, 0.707, 0.7611]);
  });
  it('has a safe, recognisable file name that changes with the settings', () => {
    const a = preStepFile({ log: 's-log3', toFLog2: true });
    const b = preStepFile({ log: 's-log3', toFLog2: true, gains: [0.6241, 0.707, 0.7611] });
    const c = preStepFile({ gains: [1.2, 1, 0.9] });
    expect(a).toBe('cr-slog3-flog2-v1.cube');
    expect(b).toBe('cr-slog3-flog2-g0.6241-0.7070-0.7611-v1.cube');
    expect(c).toBe('cr-rec709-g1.2000-1.0000-0.9000-v1.cube');
    for (const f of [a, b, c]) expect(PRE_FILE_RE.test(f)).toBe(true);
  });
  it('the 65-point LUT follows the exact maths closely under tetrahedral interpolation', () => {
    const s = { log: 's-log3' as const, toFLog2: true, gains: [0.9, 1, 1.1] as [number, number, number] };
    const N = 65;
    const text = preStepCube(s, N);
    const rows = text.split('\n').filter((l) => /^[0-9]/.test(l)).map((l) => l.split(' ').map(Number));
    expect(rows.length).toBe(N ** 3);
    const at = (r: number, g: number, b: number) => rows[r + g * N + b * N * N];
    // Tetrahedral interpolation (as FFmpeg's lut3d interp=tetrahedral).
    const tetra = (rgb: number[]) => {
      const p = rgb.map((v) => v * (N - 1));
      const i = p.map((v) => Math.min(N - 2, Math.floor(v)));
      const [fr, fg, fb] = p.map((v, k) => v - i[k]);
      const c = (dr: number, dg: number, db: number) => at(i[0] + dr, i[1] + dg, i[2] + db);
      const c000 = c(0, 0, 0), c111 = c(1, 1, 1);
      const mix = (w: number[][], f: number[]) => [0, 1, 2].map((k) => w.reduce((s2, cc, j) => s2 + cc[k] * f[j], 0));
      if (fr > fg) {
        if (fg > fb) return mix([c000, c(1, 0, 0), c(1, 1, 0), c111], [1 - fr, fr - fg, fg - fb, fb]);
        if (fr > fb) return mix([c000, c(1, 0, 0), c(1, 0, 1), c111], [1 - fr, fr - fb, fb - fg, fg]);
        return mix([c000, c(0, 0, 1), c(1, 0, 1), c111], [1 - fb, fb - fr, fr - fg, fg]);
      }
      if (fb > fg) return mix([c000, c(0, 0, 1), c(0, 1, 1), c111], [1 - fb, fb - fg, fg - fr, fr]);
      if (fb > fr) return mix([c000, c(0, 1, 0), c(0, 1, 1), c111], [1 - fg, fg - fb, fb - fr, fr]);
      return mix([c000, c(0, 1, 0), c(1, 1, 0), c111], [1 - fg, fg - fr, fr - fb, fb]);
    };
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const worst = (spread: number, lo = 0.09) => {
      let w = 0;
      for (let k = 0; k < 4000; k++) {
        // S-Log3 code values the camera records (about 0.09..0.9), up to `spread` apart between channels.
        const y = lo + rnd() * (0.89 - lo);
        const rgb = [0, 1, 2].map(() => Math.min(0.92, Math.max(0.09, y + (rnd() - 0.5) * 2 * spread)));
        const exact = applyPreStep(s, rgb as [number, number, number]);
        const got = tetra(rgb);
        w = Math.max(w, ...exact.map((v, j) => Math.abs(v - got[j])));
      }
      return w * 1023; // in 10-bit code values
    };
    // In 10-bit code values (measured: 1.5, 3.4 and 5.4). Everyday colours (channels within ±0.1 of
    // each other in S-Log3: skin, walls, foliage, sky) above the deep shadows:
    expect(worst(0.1, 0.2)).toBeLessThan(2);
    // The same down to S-Log3 black, where the curves bend most:
    expect(worst(0.1)).toBeLessThan(4);
    // Extreme colours (channels up to ±0.4 apart, beyond what S-Gamut3.Cine holds):
    expect(worst(0.4)).toBeLessThan(7);
    // Strongly saturated colours: still close. The few that leave F-Gamut are held at its black,
    // where the bend is sharpest (a bright red light with mid-grey green and blue, say).
  });
});

describe('input transform with log, gains and two LUTs', () => {
  const lut = { file: 'a'.repeat(40) + '.cube', name: 'Vision_Flog2_65x.cube', source: '/LUTs/Vision_Flog2_65x.cube', linked: true };
  const look = { file: 'b'.repeat(40) + '.cube', name: 'my_look_v6_rec709.cube', source: '/LUTs/my_look_v6_rec709.cube', linked: true };
  const media = (input: MediaRef['input']): MediaRef => ({
    id: 'm1', name: 'C0274.MP4', path: '/card/C0274.MP4', warnings: [],
    info: { kind: 'video', container: 'mov', fileSize: 1, duration: 1000, videoCodec: 'hevc', width: 3840, height: 2160, displayWidth: 3840, displayHeight: 2160, rotation: 0,
      frameRate: { num: 60000, den: 1001 }, avgFrameRate: { num: 60000, den: 1001 }, isVFR: false, pixFmt: 'yuv422p10le', colorTransfer: '', isHDR: false, colorMatrix: 'bt709', colorRange: 'pc',
      camera: { gamma: 's-log3-cine', primaries: 's-gamut3-cine' }, hasAudio: true, audioCodec: 'pcm_s16be', audioSampleRate: 48000, audioChannels: 2 },
    input,
  });
  it('Phantom route: F-Log2 conversion, then the LUT, in that order', () => {
    const m = media({ log: 's-log3', toFLog2: true, lut });
    const chain = inputTransformChain(m, 'mac');
    expect(chain).toContain('in_range=pc');
    const pre = chain.indexOf('lut3d=file=cr-slog3-flog2-v1.cube');
    const l = chain.indexOf(`lut3d=file=${lut.file}`);
    expect(pre).toBeGreaterThan(0);
    expect(l).toBeGreaterThan(pre);
    expect(inputLutFiles(m)).toEqual(['cr-slog3-flog2-v1.cube', lut.file]);
  });
  it('v6 route: gains, camera LUT, then the look', () => {
    const m = media({ log: 's-log3', gains: [1.6888, 1.7818, 1.8276], lut, look });
    const chain = inputTransformChain(m, 'mac');
    const order = ['cr-slog3-g1.6888-1.7818-1.8276-v1.cube', lut.file, look.file].map((f) => chain.indexOf(`lut3d=file=${f}`));
    expect(order.every((i, k) => i > 0 && (k === 0 || i > order[k - 1]))).toBe(true);
    expect(inputRecipe(m)).toBe(`pre:cr-slog3-g1.6888-1.7818-1.8276-v1.cube|lut:${lut.file}|look:${look.file}`);
  });
  it('marking a clip S-Log3 alone changes nothing in the picture', () => {
    expect(inputTransformChain(media({ log: 's-log3' }), 'mac')).toBe('');
    expect(inputRecipe(media({ log: 's-log3' }))).toBe('');
  });
  it('setMediaInput cleans up, and projects keep the settings', () => {
    let p = addMedia(createProject('t'), [media(undefined)]);
    p = setMediaInput(p, 'm1', { toFLog2: true }); // no log: dropped
    expect(p.media[0].input).toBeUndefined();
    p = setMediaInput(p, 'm1', { log: 's-log3', toFLog2: true, gains: [1, 1, 1], lut, look });
    expect(p.media[0].input).toEqual({ log: 's-log3', toFLog2: true, lut, look });
    p = setMediaInput(p, 'm1', { gains: [0.9, 1, 1.1] });
    const back = parseProject(serializeProject(p));
    expect(back.media[0].input).toEqual({ log: 's-log3', toFLog2: true, gains: [0.9, 1, 1.1], lut, look });
    p = setMediaInput(p, 'm1', { log: undefined });
    expect(p.media[0].input?.toFLog2).toBeUndefined(); // F-Log2 conversion goes with the S-Log3 mark
  });
});

describe('gains file', () => {
  it('reads both formats of per-clip gains', () => {
    const g = parseGainsFile('C0255: clip WB/exposure gains R0.880 G1.000 B0.846 \nC0258: R 0.6241 G 0.7070 B 0.7611\nC0274 (matched to Astra): R 1.6888 G 1.7818 B 1.8276\nnonsense\n');
    expect(g).toEqual({ C0255: [0.88, 1, 0.846], C0258: [0.6241, 0.707, 0.7611], C0274: [1.6888, 1.7818, 1.8276] });
  });
});
