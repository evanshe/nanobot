/** Private decoder worker, launched only by the bounded raster owner. */
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { endianness } from 'node:os';
import sharp from 'sharp';
const maxPixels = 32_000_000, maxUpload = 6 * 1024 * 1024, maxStored = 128 * 1024 * 1024;
function requireStatic(bytes: Buffer, mime: string): void {
  if (mime === 'image/png') {
    if (!bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) throw new Error();
    let offset = 8, chunks = 0, ended = false;
    while (offset + 12 <= bytes.length) { if (++chunks > 4096) throw new Error(); const size = bytes.readUInt32BE(offset), end = offset + 12 + size; if (end > bytes.length) throw new Error(); const type = bytes.subarray(offset + 4, offset + 8).toString('ascii'); if (['acTL', 'fcTL', 'fdAT'].includes(type)) throw new Error(); if (type === 'IEND') { ended = true; break; } offset = end; }
    if (!ended) throw new Error();
  } else if (mime === 'image/jpeg') {
    if (bytes[0] !== 255 || bytes[1] !== 216) throw new Error(); let offset = 2;
    while (offset < bytes.length) { if (bytes[offset++] !== 255) throw new Error(); while (bytes[offset] === 255) offset++; const marker = bytes[offset++]; if (marker === 218 || marker === 217) break; if (marker === 1 || marker >= 208 && marker <= 215) continue; if (offset + 2 > bytes.length) throw new Error(); const size = bytes.readUInt16BE(offset); if (size < 2 || offset + size > bytes.length) throw new Error(); if (marker === 226 && bytes.subarray(offset + 2, offset + 6).equals(Buffer.from('MPF\0'))) throw new Error(); offset += size; }
  } else if (mime === 'image/webp') { if (bytes.subarray(0, 4).toString() !== 'RIFF' || bytes.subarray(8, 12).toString() !== 'WEBP') throw new Error(); let offset = 12, chunks = 0; while (offset + 8 <= bytes.length) { if (++chunks > 4096) throw new Error(); const type = bytes.subarray(offset, offset + 4).toString('ascii'), size = bytes.readUInt32LE(offset + 4), end = offset + 8 + size; if (end > bytes.length || ['ANIM', 'ANMF'].includes(type) || type === 'VP8X' && size >= 1 && (bytes[offset + 8] & 2) !== 0) throw new Error(); offset = end + size % 2; } }
  else throw new Error();
}
async function main(): Promise<void> {
  const [directory, mime, kind] = process.argv.slice(2); if (!directory || !mime || !['upload', 'stored'].includes(kind)) throw new Error();
  const file = await open(join(directory, 'input'), 'r'); let bytes: Buffer;
  try { const info = await file.stat(), maximum = kind === 'stored' ? maxStored : maxUpload; if (!info.isFile() || info.size < 1 || info.size > maximum || kind === 'stored' && mime !== 'image/png') throw new Error(); bytes = await file.readFile(); if (bytes.length !== info.size) throw new Error(); } finally { await file.close(); }
  requireStatic(bytes, mime);
  const image = sharp(bytes, { failOn: 'warning', limitInputPixels: maxPixels, limitInputChannels: 4, unlimited: false, sequentialRead: true, ignoreIcc: true, pages: 1 }).timeout({ seconds: 10 });
  const metadata = await image.metadata(), format = ({ 'image/png': 'png', 'image/jpeg': 'jpeg', 'image/webp': 'webp' } as Record<string, string>)[mime];
  if (metadata.format !== format || !metadata.width || !metadata.height || metadata.width * metadata.height > maxPixels || (metadata.pages ?? 1) !== 1) throw new Error();
  image.autoOrient();
  let result;
  if (metadata.space === 'cmyk' || metadata.space === 'grey16' && metadata.channels === 1) {
    const cmyk = metadata.space === 'cmyk', raw = await image.pipelineColourspace(cmyk ? 'cmyk' : 'grey16').toColourspace(cmyk ? 'cmyk' : 'grey16').raw({ depth: cmyk ? 'uchar' : 'ushort' }).toBuffer({ resolveWithObject: true }), pixels = raw.info.width * raw.info.height, channels = cmyk ? 4 : 1;
    if (pixels > maxPixels || raw.info.channels !== channels || raw.data.length !== pixels * (cmyk ? 4 : 2)) throw new Error();
    const rgb = Buffer.alloc(pixels * 3);
    for (let index = 0; index < pixels; index++) {
      if (cmyk) { const offset = index * 4, black = 255 - raw.data[offset + 3]; for (let channel = 0; channel < 3; channel++) rgb[index * 3 + channel] = Math.floor(((255 - raw.data[offset + channel]) * black + 127) / 255); }
      else { const value = Math.min(255, endianness() === 'LE' ? raw.data.readUInt16LE(index * 2) : raw.data.readUInt16BE(index * 2)); rgb.fill(value, index * 3, index * 3 + 3); }
    }
    result = await sharp(rgb, { raw: { width: raw.info.width, height: raw.info.height, channels: 3 }, limitInputPixels: maxPixels }).timeout({ seconds: 10 }).png().toBuffer({ resolveWithObject: true });
  } else result = await image.toColourspace('srgb').png().toBuffer({ resolveWithObject: true });
  if (result.info.width * result.info.height > maxPixels || ![3, 4].includes(result.info.channels) || result.data.length > maxStored) throw new Error();
  const output = await open(join(directory, 'output.png'), 'wx', 0o600); try { await output.writeFile(result.data); } finally { await output.close(); }
  process.stdout.write(JSON.stringify({ width: result.info.width, height: result.info.height, channels: result.info.channels, bytes: result.data.length }) + '\n');
}
void main().catch(error => { const code: unknown = error && typeof error === 'object' && 'code' in error ? error.code : undefined; process.stderr.write(typeof code === 'string' && ['ENOSPC', 'EIO', 'EMFILE', 'ENFILE', 'EROFS', 'EACCES', 'ENOMEM', 'ENOENT'].includes(code) ? 'Raster decoder unavailable\n' : 'Invalid raster image\n'); process.exitCode = 1; });
