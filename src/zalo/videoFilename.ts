import { open } from 'node:fs/promises';
import { parse } from 'node:path';

// Eager downloads use .bin for opaque CDN URLs. Telegraf otherwise exposes
// that temporary suffix to the recipient, even when sending via sendVideo.
export async function videoFilename(localPath: string): Promise<string> {
  const { name, base, ext } = parse(localPath);
  if (/^\.(mp4|mov|webm|mkv|m4v|avi|3gp)$/i.test(ext)) return base;
  const file = await open(localPath, 'r');
  try {
    const header = Buffer.alloc(12);
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    if (bytesRead !== 12 || header.toString('ascii', 4, 8) !== 'ftyp') return base;
    const brand = header.toString('ascii', 8, 12);
    if (brand === 'qt  ') return name + '.mov';
    if (/^3gp/i.test(brand)) return name + '.3gp';
    if (/^(isom|iso[2-9]|mp4[12]|avc1|M4V |dash|MSNV)$/i.test(brand)) return name + '.mp4';
    return base;
  } finally {
    await file.close();
  }
}
