import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, isAbsolute, join } from 'node:path';
import { canonicalStoragePath, matchesOpenedStoragePath } from '../session/location.ts';
import { openedStoragePath } from '../session/files.ts';
import { GatewayReadError } from './reads.ts';

const roots = new Set(['index.html', 'manifest.json', 'asset-manifest.json', 'sw.js', 'notification.wav', 'favicon.ico', 'robots.txt']);
const mime: Readonly<Record<string, string>> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.wasm': 'application/wasm', '.wav': 'audio/wav' };
const supported = (name: string) => roots.has(name) || /^(assets|brand|fonts)\//u.test(name);
type Asset = { path: string; sha256: string; size: number };

/** Executable assets are pinned to the local installation, never fetched from a gateway. */
export class GatewayLocalClientAssets {
  readonly #directory: string;
  readonly #assets: ReadonlyMap<string, Asset>;
  readonly #identity: string;
  readonly #allowHardlinks: boolean;
  private constructor(directory: string, assets: Map<string, Asset>, identity: string, allowHardlinks: boolean) { this.#directory = directory; this.#assets = assets; this.#identity = identity; this.#allowHardlinks = allowHardlinks; }
  static async open(directory: string, expected: Readonly<Record<string, string>>, allowHardlinks = false): Promise<GatewayLocalClientAssets> {
    if (!isAbsolute(directory) || await canonicalStoragePath(directory) !== directory) throw new GatewayReadError(403, 'installed_asset_scope_invalid');
    const info = await lstat(directory, { bigint: true }); if (!info.isDirectory()) throw new GatewayReadError(403, 'installed_asset_scope_invalid');
    const assets = new Map<string, Asset>();
    async function visit(path: string, prefix = ''): Promise<void> {
      for (const entry of await readdir(path, { withFileTypes: true })) {
        const name = prefix + entry.name, file = join(path, entry.name);
        if (entry.isDirectory()) await visit(file, name + '/');
        else if (entry.isFile()) {
          if (!supported(name)) continue;
          const hash = expected[name]; if (!/^[0-9a-f]{64}$/.test(hash ?? '')) throw new GatewayReadError(403, 'installed_asset_manifest_incomplete');
          const bytes = await assetBytes(file, allowHardlinks); if (createHash('sha256').update(bytes).digest('hex') !== hash) throw new GatewayReadError(403, 'installed_asset_identity_changed');
          assets.set('/' + name, { path: file, sha256: hash, size: bytes.length });
          if (assets.size > 10000) throw new GatewayReadError(413, 'installed_asset_capacity');
        } else throw new GatewayReadError(403, 'installed_asset_alias_denied');
      }
    }
    await visit(directory);
    if (Object.keys(expected).some(name => supported(name) && !assets.has('/' + name))) throw new GatewayReadError(403, 'installed_asset_manifest_incomplete');
    const index = assets.get('/index.html');
    if (!index) throw new GatewayReadError(503, 'installed_webui_unavailable');
    if (allowHardlinks) {
      const html = (await assetBytes(index.path, allowHardlinks)).toString('utf8');
      const sources = [...html.matchAll(/<script\b[^>]*>/giu)].filter(([tag]) => /\btype=["']module["']/iu.test(tag))
        .flatMap(([tag]) => tag.match(/\bsrc=["']([^"']+)["']/iu)?.[1] ?? []);
      const build = assets.get('/asset-manifest.json');
      if (!build || !sources.length || sources.some(source => !source.startsWith('/assets/') || !assets.has(source))) {
        throw new GatewayReadError(503, 'installed_webui_entrypoints_unavailable');
      }
      const manifest: unknown = JSON.parse((await assetBytes(build.path, allowHardlinks)).toString('utf8'));
      if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new GatewayReadError(503, 'installed_webui_entrypoints_unavailable');
      const files = manifest as Record<string, { file?: unknown; css?: string[]; assets?: string[]; imports?: string[]; dynamicImports?: string[] }>;
      for (const item of Object.values(files)) {
        if (!item || typeof item !== 'object' || typeof item.file !== 'string' ||
            [item.file, ...item.css ?? [], ...item.assets ?? []].some(name => !assets.has('/' + name)) ||
            [...item.imports ?? [], ...item.dynamicImports ?? []].some(name => !Object.hasOwn(files, name))) {
          throw new GatewayReadError(503, 'installed_webui_entrypoints_unavailable');
        }
      }
    }
    return new GatewayLocalClientAssets(directory, assets, `${info.dev}:${info.ino}`, allowHardlinks);
  }
  async serve(request: IncomingMessage, response: ServerResponse, pathname: string): Promise<boolean> {
    const asset = this.#assets.get(pathname === '/' ? '/index.html' : pathname); if (!asset) return false;
    if (request.method !== 'GET' && request.method !== 'HEAD') throw new GatewayReadError(405, 'Method not allowed');
    const info = await lstat(this.#directory, { bigint: true }); if (`${info.dev}:${info.ino}` !== this.#identity || await canonicalStoragePath(asset.path) !== asset.path) throw new GatewayReadError(403, 'installed_asset_identity_changed');
    const bytes = await assetBytes(asset.path, this.#allowHardlinks); if (bytes.length !== asset.size || createHash('sha256').update(bytes).digest('hex') !== asset.sha256) throw new GatewayReadError(403, 'installed_asset_identity_changed');
    response.writeHead(200, { 'Content-Type': mime[extname(asset.path)] ?? 'application/octet-stream', 'Content-Length': bytes.length, 'Cache-Control': /^\/assets\/[^/]+-[A-Za-z0-9_-]{8,}\.(js|css|woff2?|ttf|svg|png|webp|ico)$/.test(pathname) ? 'private, max-age=31536000, immutable' : 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Nanobot-UI': 'local' });
    response.end(request.method === 'HEAD' ? undefined : bytes); return true;
  }
}
async function assetBytes(path: string, allowHardlinks: boolean): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat(); if ((process.platform !== 'linux' && !matchesOpenedStoragePath(path, await openedStoragePath(file.fd))) || !info.isFile() || !allowHardlinks && info.nlink !== 1 || info.size > 64 * 1024 * 1024) throw new GatewayReadError(403, 'installed_asset_alias_denied');
    return await file.readFile();
  } finally { await file.close(); }
}
