import { open, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { extname, join } from 'node:path';
import type { InboundMessage } from '../bus/index.ts';
const imageExtensions = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.tif', '.tiff', '.avif', '.ico']);
/** Match Python's lazy attachment references: only image bytes enter vision context. */
export async function referenceNonImageAttachments(message: InboundMessage, authorizeRead?: (path: string) => Promise<void>): Promise<void> {
  if (!message.isUserInput || !message.media.length) return;
  const images: string[] = [], references: string[] = [];
  for (let path of message.media) {
    await authorizeRead?.(path);
    let image = false;
    try {
      const expanded = path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;
      if ((await stat(expanded)).isFile()) {
        path = await realpath(expanded);
        const file = await open(path, 'r');
        try {
          const bytes = Buffer.alloc(16), { bytesRead } = await file.read(bytes, 0, bytes.length, 0), head = bytes.subarray(0, bytesRead);
          image = head.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) || head.subarray(0, 3).equals(Buffer.from([255, 216, 255])) || ['GIF87a', 'GIF89a'].includes(head.subarray(0, 6).toString()) || head.subarray(0, 4).toString() === 'RIFF' && head.subarray(8, 12).toString() === 'WEBP';
        } finally { await file.close(); }
      }
    } catch (error) { if (!(error instanceof Error && 'code' in error)) throw error; }
    if (image || imageExtensions.has(extname(path).toLowerCase())) images.push(path); else references.push(`[Attachment: ${path}]`);
  }
  if (references.length) message.content = (message.content ? message.content + '\n\n' : '') + references.join('\n');
  message.media = images;
}
