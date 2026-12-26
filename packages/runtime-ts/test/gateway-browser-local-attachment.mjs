/** Paste, remove and send a local file through the shipped composer, then reload its real history. */
import assert from 'node:assert/strict';
export async function acceptLocalAttachment({ call, until, inbound, outbound, path, origin }) {
  const evaluate = async expression => (await call('Runtime.evaluate', { expression, returnByValue: true })).result.value;
  const result = await pasteLocalAttachment({ call, until, inbound, outbound, path, origin });
  await until(() => evaluate(`!!document.querySelector('button[aria-label="Remove attachment"][aria-description="synthetic-local-note.md"]')`)); assert.equal(await evaluate(`document.querySelector('.thread-composer-form textarea').value`), ''); await call('Runtime.evaluate', { expression: `document.querySelector('button[aria-label="Remove attachment"][aria-description="synthetic-local-note.md"]').click()` }); await until(() => evaluate(`!document.querySelector('button[aria-description="synthetic-local-note.md"]')`));
  await pasteLocalAttachment({ call, until, inbound, outbound, path, origin });
  await until(() => evaluate(`!!document.querySelector('button[aria-label="Remove attachment"][aria-description="synthetic-local-note.md"]')`));
  for (const type of ['keyDown', 'keyUp']) await call('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await until(() => outbound.some(frame => frame.type === 'message' && frame.content === '' && frame.media?.some(item => item.path === path))); const message = outbound.find(frame => frame.type === 'message' && frame.content === '' && frame.media?.some(item => item.path === path)); assert.equal(message.content, '');
  await until(() => inbound.some(frame => frame.event === 'turn_end' && frame.turn_id === message.turn_id)); const accepted = inbound.find(frame => frame.event === 'message_accepted' && frame.turn_id === message.turn_id); assert.equal(accepted.media_urls[0].name, 'synthetic-local-note.md'); assert.equal(accepted.media_urls[0].kind, 'file'); assert.ok(accepted.media_urls[0].url.startsWith('/api/media/local/'));
  await until(() => evaluate(`!document.querySelector('button[aria-label="Remove attachment"]') && !!document.querySelector('[data-file-attachment] a[download="synthetic-local-note.md"]')`));
  const ready = inbound.filter(frame => frame.event === 'ready').length; await call('Page.reload', { ignoreCache: true }); await until(() => inbound.filter(frame => frame.event === 'ready').length > ready); await until(() => evaluate(`!!document.querySelector('[data-file-attachment] a[download="synthetic-local-note.md"]')`));
  const downloaded = await call('Runtime.evaluate', { expression: `fetch(document.querySelector('[data-file-attachment] a[download="synthetic-local-note.md"]').href).then(response => response.text())`, awaitPromise: true, returnByValue: true }); assert.equal(downloaded.result.value, 'synthetic local metadata only');
  assert.equal(outbound.filter(frame => frame.type === 'message' && frame.content === '' && frame.media?.some(item => item.path === path)).length, 1);
  return { name: result.result.name, kind: result.result.kind, mime: result.result.mime, sent: true, reloaded: true, turn_id: message.turn_id };
}

export async function pasteLocalAttachment({ call, until, inbound, outbound, path, origin, expectUrl = true }) {
  const evaluate = async expression => (await call('Runtime.evaluate', { expression, returnByValue: true })).result.value;
  const initial = outbound.filter(frame => frame.type === 'webui_request' && frame.action === 'attachment.inspect' && frame.payload?.path === path).length;
  assert.equal(await evaluate(`document.querySelectorAll('.thread-composer-form textarea').length`), 1);
  await call('Browser.grantPermissions', { origin, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
  await call('Page.bringToFront'); await call('Runtime.evaluate', { expression: `document.querySelector('[aria-label="Message input"]').focus()` }); const written = await call('Runtime.evaluate', { expression: `navigator.clipboard.writeText(${JSON.stringify(path)})`, awaitPromise: true }); assert.equal(written.exceptionDetails, undefined); const clipboard = await call('Runtime.evaluate', { expression: 'navigator.clipboard.readText()', awaitPromise: true, returnByValue: true }); assert.equal(clipboard.result.value, path);
  await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Control', code: 'ControlLeft', modifiers: 2, windowsVirtualKeyCode: 17 }); for (const type of ['keyDown', 'keyUp']) await call('Input.dispatchKeyEvent', { type, key: 'v', code: 'KeyV', modifiers: 2, windowsVirtualKeyCode: 86 }); await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Control', code: 'ControlLeft', modifiers: 0, windowsVirtualKeyCode: 17 });
  await until(() => outbound.filter(frame => frame.type === 'webui_request' && frame.action === 'attachment.inspect' && frame.payload?.path === path).length > initial); const input = outbound.filter(frame => frame.type === 'webui_request' && frame.action === 'attachment.inspect' && frame.payload?.path === path).at(-1); await until(() => inbound.some(frame => frame.event === 'webui_response' && frame.request_id === input.request_id)); const result = inbound.find(frame => frame.event === 'webui_response' && frame.request_id === input.request_id); assert.equal(result.ok, true); assert.equal(result.result.name, 'synthetic-local-note.md'); assert.equal(result.result.kind, 'file'); assert.equal(result.result.mime, 'text/markdown'); if (expectUrl) assert.ok(result.result.url.startsWith('/api/media/local/')); else assert.equal(result.result.url, '');
  await until(() => evaluate(`!!document.querySelector('button[aria-label="Remove attachment"][aria-description="synthetic-local-note.md"]')`));
  await call('Runtime.evaluate', { expression: `document.querySelector('[aria-label="Message input"]').focus()` });
  return result;
}
