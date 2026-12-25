/**
 * Picking LUTs from the person's LUT folder (e.g. bought LUT packs). The folder is remembered on
 * this Mac; its .cube files are listed by subfolder and used where they are (linked, not copied).
 */
import { useEffect, useState } from 'react';
import type { LutRef } from '../../shared/model';
import * as A from '../state/actions';

export type FolderLut = { path: string; name: string; group: string };

const cache = new Map<string, FolderLut[]>();

/** The LUT folder and its .cube files ([] until listed). */
export function useLutFolder(): { folder: string | null; luts: FolderLut[]; choose: () => Promise<void>; refresh: () => void } {
  const [folder, setFolder] = useState<string | null>(() => A.lutFolder());
  const [luts, setLuts] = useState<FolderLut[]>(() => (folder ? cache.get(folder) ?? [] : []));
  const load = (dir: string | null, fresh = false) => {
    if (!dir) return setLuts([]);
    if (!fresh && cache.has(dir)) return setLuts(cache.get(dir)!);
    void window.cutroom.listLutFolder(dir).then((l) => {
      cache.set(dir, l);
      setLuts(l);
    });
  };
  useEffect(() => load(folder), [folder]);
  return {
    folder,
    luts,
    choose: async () => {
      const dir = await A.chooseLutFolder();
      if (dir) {
        cache.delete(dir);
        setFolder(dir);
        load(dir, true);
      }
    },
    refresh: () => load(folder, true),
  };
}

/** A select of the folder's LUTs, grouped by subfolder. value = path. */
export function FolderLutSelect({ luts, value, onChange, label, placeholder = 'From your LUT folder…' }: {
  luts: FolderLut[];
  value: string;
  onChange: (path: string) => void;
  label: string;
  placeholder?: string;
}) {
  const groups = [...new Set(luts.map((l) => l.group))];
  return (
    <select className="input" aria-label={label} value={value} onChange={(e) => e.target.value && onChange(e.target.value)}>
      <option value="">{placeholder}</option>
      {groups.map((g) => (
        <optgroup key={g} label={g || '(top folder)'}>
          {luts.filter((l) => l.group === g).map((l) => <option key={l.path} value={l.path}>{l.name}</option>)}
        </optgroup>
      ))}
    </select>
  );
}

/** One LUT slot of a media file: what is set, pick from the folder, choose a file, remove. */
export function LutSlotRow({ mediaId, slot, lut, label }: { mediaId: string; slot: A.LutSlot; lut: LutRef | undefined; label: string }) {
  const lib = useLutFolder();
  return (
    <div className="lut-slot">
      <div className="row gap center wrap">
        <span className="field-label">{label}</span>
        {lut ? (
          <span className="mono small" title={`${lut.source}${lut.linked ? '\n(used in place from your LUT folder, not copied)' : ''}`}>{lut.name}{lut.linked ? ' ↗' : ''}</span>
        ) : (
          <span className="muted small">none</span>
        )}
        {lut && <button className="btn tiny ghost" onClick={() => A.setMediaInput(mediaId, { [slot]: undefined })}>Remove</button>}
      </div>
      <div className="row gap center wrap">
        {lib.folder ? (
          <FolderLutSelect luts={lib.luts} value={lut?.linked ? lut.source : ''} label={`${label} from LUT folder`} onChange={(p) => void A.useFolderLut(mediaId, slot, p)} />
        ) : (
          <button className="btn tiny" onClick={() => void lib.choose()} title="Pick LUTs straight from a folder, e.g. your LUT packs (they aren't copied)">Choose LUT folder…</button>
        )}
        <button className="btn tiny" onClick={() => void A.chooseLut(mediaId, slot)} title="Any .cube file (a copy is kept by Cutroom)">Choose .cube…</button>
      </div>
    </div>
  );
}
