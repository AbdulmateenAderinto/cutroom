/**
 * S-Log3 clips: one step that sets up every S-Log3 file in the project (recognised from the
 * camera's XML files) with the same conversion, either
 *  - F-Log2: Cutroom's S-Log3 → F-Log2 / F-Gamut conversion, then a LUT made for Fujifilm
 *    F-Log2 (e.g. the Phantom LUTs), or
 *  - Cine+709: a camera LUT (e.g. S-Log3 → Cine+709), then a look,
 * with optional per-clip gains (white balance and exposure) from a text file.
 */
import { useEffect, useState } from 'react';
import type { Vec3 } from '../../shared/cameraLog';
import * as A from '../state/actions';
import { store, toast, useStore } from '../state/store';
import { FolderLutSelect, useLutFolder } from './LutPicker';
import { Segmented } from './controls';

export function LogClipsDialog() {
  const media = useStore((s) => s.project.media);
  const [checked, setChecked] = useState(false);
  useEffect(() => {
    void A.detectCameraProfiles().finally(() => setChecked(true));
  }, []);
  const video = media.filter((m) => (m.info.kind ?? 'video') === 'video');
  const logClips = video.filter((m) => m.input?.log === 's-log3');
  const stdClips = video.filter((m) => !m.input?.log && !m.info.isHDR);
  const lib = useLutFolder();
  const [route, setRoute] = useState<'flog2' | 'cine'>('flog2');
  const [lut, setLut] = useState('');
  const [look, setLook] = useState('');
  const [rec709Too, setRec709Too] = useState(false);
  const [gains, setGains] = useState<{ name: string; gains: Record<string, Vec3> } | null>(null);
  const [busy, setBusy] = useState(false);
  const close = () => store.set({ dialog: null });
  const pickFile = async (set: (p: string) => void) => {
    const r = await window.cutroom.pickLut(); // checks the file; the chosen one is linked or copied when applied
    if (r?.ok) set(r.lut.source);
    else if (r) toast(`Could not use that LUT: ${r.error}`, 'error');
  };
  const inFolder = (p: string) => !!lib.folder && lib.luts.some((l) => l.path === p);
  const name = (p: string) => p.split(/[\\/]/).pop() ?? p;
  const matched = gains ? [...logClips, ...(rec709Too ? stdClips : [])].filter((m) => gains.gains[m.name.replace(/\.[^.]+$/, '').toUpperCase()]).length : 0;
  const flog2Mismatch = route === 'flog2' && lut && !/f-?log ?2/i.test(name(lut));

  const apply = async () => {
    setBusy(true);
    try {
      const r = await A.setupLogClips({
        route,
        lut,
        look: route === 'cine' ? look || undefined : undefined,
        rec709Too: route === 'cine' && rec709Too,
        gains: gains?.gains,
        // LUTs from the LUT folder are used in place; other files are copied.
        linked: [lut, look].filter(inFolder),
      });
      if (r) {
        toast(`Set up ${r.log} S-Log3 clip${r.log === 1 ? '' : 's'}${r.rec709 ? ` and ${r.rec709} standard clip${r.rec709 === 1 ? '' : 's'}` : ''}${gains ? ` (${r.gains} with their own gains)` : ''}. Preview copies are being made in the background; exports use the new look right away.`);
        close();
      }
    } finally {
      setBusy(false);
    }
  };

  const lutField = (value: string, set: (p: string) => void, label: string) => (
    <div className="row gap center wrap">
      {lib.folder && <FolderLutSelect luts={lib.luts} value={inFolder(value) ? value : ''} label={label} onChange={set} />}
      <button className="btn tiny" onClick={() => void pickFile(set)}>Choose .cube…</button>
      {value && <span className="mono small" title={value}>{name(value)}</span>}
    </div>
  );

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="modal" role="dialog" aria-label="S-Log3 clips">
        <header className="modal-head">
          <h2>S-Log3 clips</h2>
          <button className="btn ghost tiny" onClick={close} aria-label="Close">✕</button>
        </header>
        <div className="modal-body">
          <p>
            {logClips.length} S-Log3 clip{logClips.length === 1 ? '' : 's'} and {stdClips.length} standard clip{stdClips.length === 1 ? '' : 's'} in this project
            {checked ? '' : ' (reading camera XML files…)'}.
          </p>
          <p className="muted small">S-Log3 is recognised from the camera's .XML file beside each clip (Sony doesn't tag it in the video). A clip without one can be marked by hand: select it → Picture → S-Log3.</p>

          <div className="row gap center wrap">
            <span className="field-label">LUT folder</span>
            {lib.folder ? <span className="mono small" title={lib.folder}>{name(lib.folder)} ({lib.luts.length} LUTs)</span> : <span className="muted small">none</span>}
            <button className="btn tiny" onClick={() => void lib.choose()}>{lib.folder ? 'Change…' : 'Choose…'}</button>
          </div>
          <p className="muted small">LUTs from this folder are used where they are, not copied. Cutroom remembers the folder on this Mac.</p>

          <Segmented
            value={route}
            onChange={setRoute}
            options={[
              { value: 'flog2', label: 'Fujifilm F-Log2 LUT (e.g. Phantom)' },
              { value: 'cine', label: 'Camera LUT, then a look' },
            ]}
          />
          {route === 'flog2' ? (
            <>
              <p className="muted small">Cutroom converts S-Log3 / S-Gamut3.Cine to F-Log2 / F-Gamut with the published maths (mid grey lands where F-Log2 LUTs expect it), then applies this LUT. Use one made for F-Log2 in, Rec.709 out.</p>
              {lutField(lut, setLut, 'F-Log2 LUT')}
              {flog2Mismatch && <p className="banner warn small">This LUT's name doesn't mention F-Log2: check that it expects F-Log2 input.</p>}
              <p className="muted small">Standard (Rec.709) clips are left as they are: F-Log2 LUTs need log footage, so on those clips they would only give an approximate look.</p>
            </>
          ) : (
            <>
              <p className="muted small">First the camera LUT (S-Log3 in, Rec.709 out, e.g. your neutral Cine+709), then the look (Rec.709 in and out, e.g. my_look_v6).</p>
              <span className="field-label">Camera LUT</span>
              {lutField(lut, setLut, 'Camera LUT')}
              <span className="field-label">Look (optional)</span>
              {lutField(look, setLook, 'Look LUT')}
              {look && (
                <label className="check">
                  <input type="checkbox" checked={rec709Too} onChange={(e) => setRec709Too(e.target.checked)} />
                  Also give the {stdClips.length} standard clips the look (on its own, no camera LUT)
                </label>
              )}
            </>
          )}

          <div className="row gap center wrap">
            <span className="field-label">Per-clip gains</span>
            {gains ? <span className="small">{gains.name}: {matched} of these clips listed</span> : <span className="muted small">none (each clip keeps its own)</span>}
            <button className="btn tiny" onClick={() => void A.pickGainsFile().then((g) => g && setGains(g))}>Load from file…</button>
            {gains && <button className="btn tiny ghost" onClick={() => setGains(null)}>Clear</button>}
          </div>
          <p className="muted small">White balance and exposure per clip, in linear light before the LUTs, from lines like “C0258: R 0.6241 G 0.7070 B 0.7611”. Change them later per clip under Picture → Gains.</p>
        </div>
        <footer className="modal-actions">
          <button className="btn" onClick={close}>Cancel</button>
          <button className="btn primary" disabled={busy || !lut || !logClips.length} onClick={() => void apply()}>
            Apply to {logClips.length + (route === 'cine' && rec709Too && look ? stdClips.length : 0)} clips
          </button>
        </footer>
      </div>
    </div>
  );
}
