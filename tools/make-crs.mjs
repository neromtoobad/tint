// Writes web/public/crs/bn254-16384.dat: the part of Aztec's public BN254 setup that Tint's
// circuits need, so a browser doesn't download about 20 MB before its first proof.
// Layout: the 128-byte G2 point, then 16,384 unpacked G1 points of 64 bytes.
//   node tools/make-crs.mjs <g2.dat> <g1_compressed.dat>   (from https://crs.aztec-labs.com)
// bb.js checks the compressed 4 MB block against its built-in hash while unpacking it.
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const bb = createRequire(new URL('../sdk/package.json', import.meta.url)).resolve('@aztec-foundation/bb.js');
const { Barretenberg, BackendType } = await import(pathToFileURL(bb));
const [g2Path, g1Path] = process.argv.slice(2);
const g2 = new Uint8Array(readFileSync(g2Path));
const g1 = new Uint8Array(readFileSync(g1Path)).slice(0, 4194304);
const api = await Barretenberg.new({ backend: BackendType.Wasm, skipSrsInit: true });
const { pointsBuf } = await api.srsInitSrs({ pointsBuf: g1, numPoints: g1.length / 32, g2Point: g2 });
await api.destroy();
if (g2.length !== 128 || pointsBuf.length !== (g1.length / 32) * 64) throw new Error('Unexpected sizes');
const dir = new URL('../web/public/crs/', import.meta.url);
mkdirSync(dir, { recursive: true });
writeFileSync(new URL('bn254-16384.dat', dir), Buffer.concat([g2, pointsBuf.slice(0, 16384 * 64)]));
console.log('wrote web/public/crs/bn254-16384.dat');
