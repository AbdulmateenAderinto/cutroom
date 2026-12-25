/**
 * The camera's sidecar XML beside a clip (Sony: C0274.MP4 → C0274M01.XML), read for the picture
 * profile: Sony doesn't tag S-Log3 in the video file itself. The file is only read.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { type CameraProfile, parseSonyXml, sidecarPattern } from '../../shared/cameraLog';

export function readCameraProfile(videoFile: string): CameraProfile | null {
  const re = sidecarPattern(path.basename(videoFile));
  if (!re) return null;
  let names: string[];
  try {
    names = readdirSync(path.dirname(videoFile)).filter((n) => re.test(n)).sort();
  } catch {
    return null;
  }
  for (const n of names) {
    const p = path.join(path.dirname(videoFile), n);
    try {
      if (statSync(p).size > 4 * 1024 * 1024) continue;
      const profile = parseSonyXml(readFileSync(p, 'utf8'));
      if (profile) return profile;
    } catch {}
  }
  return null;
}
