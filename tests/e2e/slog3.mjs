/**
 * UI test for S-Log3 footage in the real app: clips recognised from the camera's XML, a LUT folder
 * used in place, both set-up routes applied to all S-Log3 clips in one undo step, per-clip gains
 * from a file, and the preview matching the export.
 * The LUTs are made here (simple formulas), not anyone's product.
 *
 * Run: npm run test:e2e   (Linux without a display: xvfb-run -a npm run test:e2e)
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, lstatSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { assert, ff, fixture, launch, makeSteps, outputDir } from './harness.mjs';

const out = outputDir('slog3');
const userData = path.join(out, 'userdata');
// Four flat patches of S-Log3-like code values, 10-bit, flagged full range (H.264 so Linux can play the original too).
const patches = ['0x856f63', '0x69696a', '0x5a6f85', '0x99918a'];
const quad = patches.map((c, i) => `color=c=${c}:s=320x180:r=30:d=3[p${i}]`).join(';') + ';[p0][p1]hstack[t];[p2][p3]hstack[b];[t][b]vstack,scale=out_color_matrix=bt709:out_range=pc,format=yuv422p10le';
const src = fixture('slog3-quad.mp4', (f) => ff(['-f', 'lavfi', '-i', quad, '-c:v', 'libx264', '-qp', '0', '-pix_fmt', 'yuv422p10le', '-color_range', 'pc', '-colorspace', 'bt709', f]));

// A "camera card": two S-Log3 clips and a standard one, each with its XML.
const card = path.join(out, 'CLIP');
mkdirSync(card);
const xml = (g, p) => `<?xml version="1.0" encoding="UTF-8"?><NonRealTimeMeta xmlns="urn:schemas-professionalDisc:nonRealTimeMeta:ver.2.20"><Device manufacturer="Sony" modelName="ILCE-7RM6"/><AcquisitionRecord><Group name="CameraUnitMetadataSet"><Item name="CaptureGammaEquation" value="${g}"/><Item name="CaptureColorPrimaries" value="${p}"/></Group></AcquisitionRecord></NonRealTimeMeta>`;
for (const [n, log] of [['C0001', true], ['C0002', true], ['C0003', false]]) {
  copyFileSync(src, path.join(card, `${n}.MP4`));
  writeFileSync(path.join(card, `${n}M01.XML`), log ? xml('s-log3-cine', 's-gamut3-cine') : xml('rec709', 'rec709'));
}
const clips = ['C0001', 'C0002', 'C0003'].map((n) => path.join(card, `${n}.MP4`));
const cardBefore = readdirSync(card).sort().join();

// A LUT folder with subfolders and spaces in the names, like a bought pack.
const lutDir = path.join(out, "My LUT's");
mkdirSync(path.join(lutDir, 'Film pack', '33x'), { recursive: true });
const cube = (file, f) => {
  const rows = [];
  for (let b = 0; b < 9; b++) for (let g = 0; g < 9; g++) for (let r = 0; r < 9; r++) rows.push([r, g, b].map((v) => Math.min(1, Math.max(0, f(v / 8))).toFixed(6)).join(' '));
  writeFileSync(file, `LUT_3D_SIZE 9\n${rows.join('\n')}\n`);
};
const film = path.join(lutDir, 'Film pack', '33x', 'Test_Flog2_33x.cube');
const camera = path.join(lutDir, 'camera to 709.cube');
const look = path.join(lutDir, 'my look.cube');
cube(film, (v) => (v - 0.1) * 1.4);
cube(camera, (v) => (v - 0.1) * 1.5);
cube(look, (v) => v * 0.9);
const gainsFile = path.join(out, 'wb.txt');
writeFileSync(gainsFile, 'C0001: R 1.2000 G 1.0000 B 0.8000\n');

const { step, finish } = makeSteps();
console.log('Cutroom S-Log3 UI test');
const h = await launch({ userData });
const { page } = h;
const media = async () => (await h.state()).media;
const ready = () => page.waitForFunction(() => {
  const s = window.__cutroom.store.get();
  return s.project.media.filter((m) => m.input?.lut).every((m) => {
    const p = s.proxies[m.id];
    if (p?.status === 'failed') throw new Error(p.error);
    return p?.status === 'ready' && p.source.includes(m.input.lut.file) && (!m.input.look || p.source.includes(m.input.look.file));
  });
}, null, { timeout: 60000 });
const quadrants = (args) => {
  const raw = execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...args, '-frames:v', '1', '-vf', 'scale=32:18:flags=area,format=rgb24', '-f', 'rawvideo', '-']);
  return [[8, 4], [24, 4], [8, 13], [24, 13]].map(([x, y]) => [0, 1, 2].map((k) => raw[(y * 32 + x) * 3 + k]));
};
async function previewVsExport(name) {
  await page.keyboard.press('Escape');
  await h.seekFrame(30);
  await h.previewReady();
  await page.waitForTimeout(300);
  const png = path.join(out, `preview-${name}.png`);
  await page.locator('.stage').screenshot({ path: png });
  const file = path.join(out, `${name}.mp4`);
  await h.exportTo(file, { fps: 30 });
  const a = quadrants(['-i', png]);
  const b = quadrants(['-ss', '0.995', '-i', file]);
  const err = Math.max(...a.flatMap((rgb, i) => rgb.map((v, k) => Math.abs(v - b[i][k]))));
  console.log(`      ${name}: preview ${JSON.stringify(a)} export ${JSON.stringify(b)} (max diff ${err})`);
  assert(err <= 8, `${name}: preview and export colours differ by up to ${err}`);
  return b;
}

await step('import: S-Log3 clips are recognised from the camera XML, the standard clip is not', async () => {
  await h.stubOpen(clips);
  await page.click('button:has-text("Import…")');
  await page.waitForFunction(() => window.__cutroom.store.get().project.media.length === 3);
  const m = await media();
  assert(m[0].input?.log === 's-log3' && m[1].input?.log === 's-log3' && !m[2].input, JSON.stringify(m.map((x) => x.input ?? null)));
  assert(await page.locator('.log-bar:has-text("2 S-Log3 clips")').isVisible(), 'count not shown');
  await page.click('.media-item >> nth=0 >> button:has-text("Add to timeline")');
});

await step('F-Log2 route: LUT folder, gains file, applied to both S-Log3 clips in one undo step', async () => {
  await page.click('.log-bar button');
  const dlg = page.locator('.modal[aria-label="S-Log3 clips"]');
  await h.stubOpen([lutDir]);
  await dlg.locator('button:has-text("Choose…")').first().click();
  await dlg.locator('select[aria-label="F-Log2 LUT"] option:has-text("Test_Flog2_33x")').waitFor({ state: 'attached' });
  await dlg.locator('select[aria-label="F-Log2 LUT"]').selectOption(film);
  await h.stubOpen([gainsFile]);
  await dlg.locator('button:has-text("Load from file…")').click();
  await dlg.locator('text=1 of these clips listed').waitFor();
  await page.screenshot({ path: path.join(out, 'dialog-flog2.png') });
  await dlg.locator('button:has-text("Apply to 2 clips")').click();
  await page.waitForFunction(() => window.__cutroom.store.get().dialog === null);
  let m = await media();
  assert(m[0].input.toFLog2 && m[1].input.toFLog2 && m[0].input.lut.linked && !m[2].input, JSON.stringify(m.map((x) => x.input ?? null)));
  assert(JSON.stringify(m[0].input.gains) === '[1.2,1,0.8]' && !m[1].input.gains, 'gains per clip');
  await page.keyboard.press('Escape');
  await page.click('button:has-text("Undo")');
  m = await media();
  assert(!m[0].input.lut && !m[1].input.lut && m[0].input.log === 's-log3', 'one undo should revert both clips');
  await page.click('button:has-text("Redo")');
  assert((await media())[1].input.lut, 'redo');
});

await step('the LUT is used in place (a link, not a copy); nothing was written to the card', async () => {
  await ready();
  const { file } = (await media())[0].input.lut;
  assert(lstatSync(path.join(userData, 'luts', file)).isSymbolicLink(), 'LUT was copied');
  assert(readdirSync(card).sort().join() === cardBefore, 'the card folder changed');
});

await step('F-Log2 route: preview matches the export', async () => {
  await previewVsExport('flog2');
  await page.click('.media-item >> nth=0');
  await page.screenshot({ path: path.join(out, 'inspector.png') });
});

await step('camera LUT then look, with the look alone on standard clips; preview matches the export', async () => {
  await page.click('.log-bar button');
  const dlg = page.locator('.modal[aria-label="S-Log3 clips"]');
  await dlg.locator('button:has-text("Camera LUT, then a look")').click();
  await dlg.locator('select[aria-label="Camera LUT"]').selectOption(camera);
  await dlg.locator('select[aria-label="Look LUT"]').selectOption(look);
  await dlg.locator('label:has-text("Also give") input').check();
  await page.screenshot({ path: path.join(out, 'dialog-cine.png') });
  await dlg.locator('button:has-text("Apply to 3 clips")').click();
  await page.waitForFunction(() => window.__cutroom.store.get().dialog === null);
  const m = await media();
  assert(!m[0].input.toFLog2 && m[0].input.lut.name === 'camera to 709.cube' && m[0].input.look.name === 'my look.cube', JSON.stringify(m[0].input));
  assert(m[2].input.lut.name === 'my look.cube' && !m[2].input.look, JSON.stringify(m[2].input));
  await ready();
  await previewVsExport('cine');
});

await h.close();
process.exit(finish());
