import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

/**
 * Light cinematic finishing for generated selfies, via ImageMagick `convert`.
 * Never throws: on any problem the original buffer is returned unchanged.
 * External ImageMagick execution requires an explicit DSS_POST=1.
 */

const MAX_OUT_BYTES = 7 * 1024 * 1024; // keep under the 8 MB outbound limit
const TIMEOUT_MS = 20000;

// Gentle: unsharp for fine detail, small S-curve contrast + saturation, faint grain + vignette.
const ARGS = [
  '-unsharp', '0x1.0+0.6+0.02',
  '-sigmoidal-contrast', '2.2,50%',
  '-modulate', '100,106,100',
  '(', '+clone', '-fill', 'gray50', '-colorize', '100', '-attenuate', '0.12', '+noise', 'Gaussian',
  '-colorspace', 'Gray', ')',
  '-compose', 'overlay', '-define', 'compose:args=12', '-composite',
  '-quality', '95',
];

function run(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: TIMEOUT_MS }, (err) => (err ? reject(err) : resolve()));
  });
}

export async function cinematicPostProcess(buffer) {
  if (process.env.DSS_POST !== '1') return buffer;
  if (!Buffer.isBuffer(buffer) || buffer.length < 4096) return buffer;
  const id = crypto.randomBytes(6).toString('hex');
  const inP = path.join(os.tmpdir(), `dss-in-${id}.png`);
  const outP = path.join(os.tmpdir(), `dss-out-${id}.png`);
  try {
    fs.writeFileSync(inP,buffer,{flag:'wx',mode:0o600});
    await run('convert', [inP, ...ARGS, outP]);
    const out = fs.readFileSync(outP);
    if (out.length < 4096 || out.length > MAX_OUT_BYTES) return buffer;
    // PNG magic check
    if (!(out[0] === 0x89 && out[1] === 0x50 && out[2] === 0x4e && out[3] === 0x47)) return buffer;
    return out;
  } catch {
    return buffer;
  } finally {
    for (const p of [inP, outP]) {
      try { fs.unlinkSync(p); } catch {}
    }
  }
}
