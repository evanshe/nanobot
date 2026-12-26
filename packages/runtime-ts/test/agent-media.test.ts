import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtemp, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InboundMessage } from '@nanobot/runtime';
import { referenceNonImageAttachments } from '../src/agent/media.ts';
test('lazy non-image references compare with the actual Python document owner without extracting bodies', async () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url)), directory = await mkdtemp(join(tmpdir(), 'nanobot-media-reference-'));
  try {
    const paths = ['document.pdf', 'letter.docx', 'clip.mp4', 'notes.md', 'magic.bin', 'extension.png', 'missing.pdf'].map(name => join(directory, name));
    for (const path of paths.slice(0, 6)) await writeFile(path, path.endsWith('magic.bin') ? Buffer.from([137,80,78,71,13,10,26,10]) : 'synthetic uninterpreted bytes');
    const alias = join(directory, 'alias.pdf'); await symlink(paths[0], alias); paths.push(alias);
    for (const content of ['', 'inspect later']) {
      const message = new InboundMessage({ channel: 'websocket', chatId: 'synthetic', senderId: 'synthetic', content, media: paths });
      await referenceNonImageAttachments(message);
      const oracle = spawnSync(join(root, '.venv/bin/python'), ['-c', 'import json,sys\nfrom nanobot.utils.document import reference_non_image_attachments\nprint(json.dumps(reference_non_image_attachments(**json.load(sys.stdin))))'], { cwd: root, input: JSON.stringify({ content, media: paths }), encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: directory, PYTHONPATH: root } });
      assert.equal(oracle.status, 0, oracle.stderr); assert.deepEqual([message.content, message.media], JSON.parse(oracle.stdout));
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});
