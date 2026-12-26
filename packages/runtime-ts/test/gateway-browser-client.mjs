import { acceptSessionControls } from './gateway-browser-session-controls.mjs';
import { acceptLocalAttachment, pasteLocalAttachment } from './gateway-browser-local-attachment.mjs';
import { acceptNewCommand } from './gateway-browser-new.mjs';
/** Explicit local Chromium/Vite application acceptance; no external services. */
import assert from 'node:assert/strict';
import { acceptDreamCapability } from './gateway-browser-dream.mjs';
import { acceptHelpCommand } from './gateway-browser-help.mjs';
import { acceptQuotedSelection } from './gateway-browser-quote.mjs';
import { acceptBoundCustomProvider } from './gateway-browser-bound-custom.mjs';
import { acceptProviderSettings } from './gateway-browser-settings.mjs';
import { acceptAppearanceSettings } from './gateway-browser-appearance.mjs';
import { acceptTemporaryModel } from './gateway-browser-temporary-model.mjs';
import { acceptSessionReferences } from './gateway-browser-session-mentions.mjs';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
let input = ''; for await (const bytes of process.stdin) input += bytes; const args = JSON.parse(input);
const root = fileURLToPath(new URL('../../../', import.meta.url));
process.env.NANOBOT_API_URL = args.gateway;
process.chdir(join(root, 'webui'));
const { createServer } = await import(pathToFileURL(join(root, 'webui/node_modules/vite/dist/node/index.js')).href);
const server = await createServer({ configFile: join(root, 'webui/vite.config.ts'), mode: 'test', server: { port: 0, strictPort: false } });
let chromium, socket, diagnose, sessionControls, localAttachment, sessionReferences, boundCustom, quotedSelection, helpCommand, newCommand, dreamGate;
try {
  await server.listen(); const local = server.resolvedUrls.local[0];
  chromium = spawn('/usr/bin/chromium', ['--headless', '--no-sandbox', '--disable-dev-shm-usage', '--no-first-run', '--disable-background-networking', '--remote-debugging-port=0', `--user-data-dir=${args.browserRoot}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] }); let errors = ''; chromium.stderr.on('data', bytes => { errors += bytes; });
  const until = async check => { const deadline = Date.now() + 30000; while (true) { const result = await check(); if (result) return result; if (Date.now() > deadline) throw new Error('browser acceptance timed out: ' + errors.slice(-1000)); await new Promise(resolve => setTimeout(resolve, 20)); } };
  const port = await until(async () => { try { return (await readFile(join(args.browserRoot, 'DevToolsActivePort'), 'utf8')).split('\n')[0]; } catch { return null; } });
  const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); socket = new WebSocket(pages.find(page => page.type === 'page').webSocketDebuggerUrl); await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  let serial = 0; const pending = new Map(), assets = [], outbound = [], inbound = [], requests = [], external = [], externalResponses = [], continued = []; let declaredIconUrls = new Set();
  const allowedResource = endpoint => [new URL(local).origin, new URL(args.gateway).origin].includes(new URL(endpoint).origin) || /^data:image\/(?:png|jpeg|gif|webp);base64,/.test(endpoint);
  socket.onmessage = message => { const value = JSON.parse(message.data); if (value.id) { const item = pending.get(value.id); if (item) { pending.delete(value.id); value.error ? item.reject(new Error(JSON.stringify(value.error))) : item.resolve(value.result); } }
    if (value.method === 'Fetch.requestPaused') { const endpoint = value.params.request.url; const allowed = allowedResource(endpoint); if (!allowed) external.push({ url: endpoint, type: value.params.resourceType }); else continued.push(endpoint); void call(allowed ? 'Fetch.continueRequest' : 'Fetch.failRequest', { requestId: value.params.requestId, ...(allowed ? {} : { errorReason: 'BlockedByClient' }) }).catch(() => {}); }
    if (value.method === 'Network.responseReceived' && /^https?:/.test(value.params.response.url) && !allowedResource(value.params.response.url)) externalResponses.push(value.params.response.url);
    if (value.method === 'Network.requestWillBeSent') { requests.push(value.params.request.url); if (['Script', 'Stylesheet'].includes(value.params.type)) assets.push(value.params.request.url); }
    for (const [method, target] of [['Network.webSocketFrameSent', outbound], ['Network.webSocketFrameReceived', inbound]]) if (value.method === method) { try { target.push(JSON.parse(value.params.response.payloadData)); } catch {} }
  };
  const call = (method, params = {}) => new Promise((resolve, reject) => { const id = ++serial, timer = setTimeout(() => { pending.delete(id); reject(new Error('CDP request timed out: ' + method)); }, 5000); pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } }); socket.send(JSON.stringify({ id, method, params })); });
  diagnose = async () => ({ page: (await call('Runtime.evaluate', { expression: "document.body.innerText", returnByValue: true })).result.value, actions: outbound.map(frame => ({ type: frame.type, action: frame.action })), events: inbound.map(frame => ({ event: frame.event, detail: frame.detail, ok: frame.ok, error: frame.error, created: frame.result?.created_provider, customLabels: frame.result?.providers?.filter(row => row.is_custom).map(row => row.label) })) });
  await call('Network.enable'); await call('Page.enable');
  await call('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
  await call('Page.navigate', { url: local + '#/?bootstrapSecret=synthetic' });
  await until(() => inbound.some(frame => frame.event === 'ready'));
  const ready = inbound.find(frame => frame.event === 'ready'); assert.equal(ready.event, 'ready');
  // The test-only internal bridge does not alter the public capability contract.
  await call('Runtime.evaluate', { expression: `window.__stage5ClientLoaded = !!document.getElementById('root')?.children.length` });
  const state = await call('Runtime.evaluate', { expression: 'window.__stage5ClientLoaded', returnByValue: true }); assert.equal(state.result.value, true);
  if (args.providers || args.dreamSettings) {
    const names = JSON.parse(await readFile(join(root, 'packages/runtime-ts/src/gateway/settings-catalog.json'), 'utf8')).providers.map(spec => spec.name);
    const icons = await call('Runtime.evaluate', { expression: `import('/src/lib/provider-brand.ts').then(module => ${JSON.stringify(names)}.flatMap(name => module.providerBrand(name)?.logoUrls ?? []))`, awaitPromise: true, returnByValue: true }); assert.ok(Array.isArray(icons.result.value)); declaredIconUrls = new Set(icons.result.value);
  }
  if (args.dreamSettings) { dreamGate = await acceptDreamCapability({ call, until, inbound, outbound, supported: args.dreamSupported }); } else if (args.providers) { const { selectSessionModel } = await acceptProviderSettings({ call, until, inbound, outbound, providerBase: args.providerBase }); await acceptAppearanceSettings({ call, until, inbound, outbound, backgroundPath: args.backgroundPath }); await acceptTemporaryModel({ call, until, inbound, outbound, selectSessionModel }); sessionReferences = await acceptSessionReferences({ call, until, inbound, outbound, selectSessionModel }); boundCustom = await acceptBoundCustomProvider({ call, until, inbound, outbound, selectSessionModel, providerBase: args.boundProviderBase }); quotedSelection = await acceptQuotedSelection({ call, until, inbound, outbound }); helpCommand = await acceptHelpCommand({ call, until, inbound, outbound }); } else {
  const previewFiles = async () => {
    await until(async () => (await call('Runtime.evaluate', { expression: `!!document.querySelector('[data-testid="inline-file-path"][aria-label="synthetic-preview.ts"][role="button"]')`, returnByValue: true })).result.value);
    await call('Runtime.evaluate', { expression: `document.querySelector('[data-testid="inline-file-path"][aria-label="synthetic-preview.ts"][role="button"]').click()` });
    await until(async () => (await call('Runtime.evaluate', { expression: `document.querySelector('[data-testid="file-preview-panel"]')?.innerText.includes('SYNTHETIC_RENDERED_PREVIEW')`, returnByValue: true })).result.value);
    await until(async () => (await call('Runtime.evaluate', { expression: `!!document.querySelector('[data-testid="inline-file-path"][aria-label="synthetic-preview.png"][role="button"]')`, returnByValue: true })).result.value);
    await call('Runtime.evaluate', { expression: `document.querySelector('[data-testid="inline-file-path"][aria-label="synthetic-preview.png"][role="button"]').click()` });
    await until(async () => (await call('Runtime.evaluate', { expression: `document.querySelector('[data-testid="file-preview-panel"] img')?.naturalWidth === 1`, returnByValue: true })).result.value);
  };
  await until(async () => (await call('Runtime.evaluate', { expression: `!!document.querySelector('[aria-label=\"Message input\"]')`, returnByValue: true })).result.value);
  if (args.temporary) { await until(async () => (await call('Runtime.evaluate', { expression: `!!document.querySelector('[data-testid="temporary-chat-icon"]')?.closest('button')`, returnByValue: true })).result.value); await call('Runtime.evaluate', { expression: `document.querySelector('[data-testid="temporary-chat-icon"]').closest('button').click()` }); }
  await call('Runtime.evaluate', { expression: `document.querySelector('[aria-label=\"Message input\"]').focus()` });
  if (args.temporary) await pasteLocalAttachment({ call, until, inbound, outbound, path: args.localAttachmentPath, origin: new URL(local).origin, expectUrl: false });
  await call('Input.insertText', { text: 'synthetic browser input' });
  await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await until(() => outbound.some(frame => frame.type === (args.temporary ? 'new_temporary_chat' : 'new_chat')));
  if (args.temporary) {
    await until(async () => (await call('Runtime.evaluate', { expression: `document.getElementById('root')?.innerText.includes('synthetic browser ans')`, returnByValue: true })).result.value); console.log(JSON.stringify({ stage5Phase: 'temporary-tail' }));
    await until(() => inbound.some(frame => frame.event === 'turn_end')); await until(async () => (await call('Runtime.evaluate', { expression: `document.getElementById('root')?.innerText.includes('synthetic browser answer')`, returnByValue: true })).result.value);
    assert.equal(inbound.filter(frame => frame.event === 'model_request').length, 2); assert.equal(inbound.filter(frame => frame.event === 'stream_end').length, 1); assert.equal(inbound.filter(frame => frame.event === 'user_message').length, 0); const temporaryId = inbound.find(frame => frame.event === 'attached' && frame.temporary)?.chat_id; assert.ok(temporaryId);
    const privateMedia = inbound.find(frame => frame.event === 'message_accepted' && frame.media_urls?.length)?.media_urls; assert.equal(privateMedia?.length, 1); assert.equal(privateMedia[0].name, 'synthetic-local-note.md');
    await until(async () => (await call('Runtime.evaluate', { expression: `!!document.querySelector('[data-file-attachment] a[download="synthetic-local-note.md"]')`, returnByValue: true })).result.value);
    if (args.preview) await previewFiles();
    const readyCount = inbound.filter(frame => frame.event === 'ready').length; await call('Page.reload', { ignoreCache: true }); await until(() => inbound.filter(frame => frame.event === 'ready').length > readyCount); await until(async () => (await call('Runtime.evaluate', { expression: `!!document.querySelector('[aria-label="Message input"]')`, returnByValue: true })).result.value);
    const privateState = await call('Runtime.evaluate', { expression: `JSON.stringify({ page: document.getElementById('root')?.innerText, storage: {...localStorage} })`, returnByValue: true }); assert.doesNotMatch(privateState.result.value, /synthetic browser (input|answer)|SYNTHETIC_RENDERED_PREVIEW/); assert.equal(outbound.some(frame => frame.type === 'attach' && frame.chat_id === temporaryId), false); const retiredMedia = await call('Runtime.evaluate', { expression: `fetch(${JSON.stringify(privateMedia[0].url)}).then(response => response.status)`, awaitPromise: true, returnByValue: true }); assert.equal(retiredMedia.result.value, 403); assert.doesNotMatch(privateState.result.value, /synthetic-local-note/);
  } else if (args.internal) {
    await until(async () => (await call('Runtime.evaluate', { expression: `document.getElementById('root')?.innerText.includes('synthetic browser ans')`, returnByValue: true })).result.value);
    assert.deepEqual(inbound.filter(frame => frame.event === 'retry_status').map(frame => frame.state), ['cleared', 'waiting']); assert.ok(inbound.some(frame => frame.event === 'goal_status' && frame.status === 'running' && frame.started_at > 0));
    await pasteLocalAttachment({ call, until, inbound, outbound, path: args.localAttachmentPath, origin: new URL(local).origin });
    await call('Runtime.evaluate', { expression: `document.querySelector('[aria-label="Message input"]').focus()` }); await call('Input.insertText', { text: 'synthetic browser followup input' }); for (const type of ['keyDown', 'keyUp']) await call('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }); await until(async () => (await call('Runtime.evaluate', { expression: `[...document.querySelectorAll('button')].some(node => node.textContent?.trim() === 'Send now' && !node.disabled)`, returnByValue: true })).result.value); await call('Runtime.evaluate', { expression: `[...document.querySelectorAll('button')].find(node => node.textContent?.trim() === 'Send now').click()` }); await until(() => outbound.some(frame => frame.type === 'message' && frame.content === 'synthetic browser followup input')); const followupInput = outbound.find(frame => frame.type === 'message' && frame.content === 'synthetic browser followup input'); await until(() => inbound.some(frame => frame.event === 'message_accepted' && frame.turn_id === followupInput.turn_id)); const followupReceipt = inbound.find(frame => frame.event === 'message_accepted' && frame.turn_id === followupInput.turn_id); assert.equal(followupReceipt.media_urls.length, 1); assert.equal(followupReceipt.media_urls[0].name, 'synthetic-local-note.md'); assert.equal(followupReceipt.starts_turn, false); assert.equal(followupReceipt.waiting_for_model, true); assert.equal(followupReceipt.active_turn_id, outbound.find(frame => frame.type === 'message' && frame.content === 'synthetic browser input').turn_id);
    const heldInput = outbound.find(frame => frame.type === 'message' && frame.content === 'synthetic browser input'), liveReady = inbound.filter(frame => frame.event === 'ready').length; await call('Page.reload', { ignoreCache: true }); await until(() => inbound.filter(frame => frame.event === 'ready').length > liveReady); await until(() => inbound.some(frame => frame.event === 'attached' && frame.chat_id === heldInput.chat_id && frame.live_turn_ids?.includes(heldInput.turn_id))); await until(async () => (await call('Runtime.evaluate', { expression: `document.getElementById('root')?.innerText.includes('synthetic browser ans')`, returnByValue: true })).result.value);
    const initialReady = inbound.filter(frame => frame.event === 'ready').length; console.log(JSON.stringify({ stage5Phase: 'disconnect' }));
    await until(() => inbound.filter(frame => frame.event === 'ready').length > initialReady);
    await until(async () => (await call('Runtime.evaluate', { expression: `document.getElementById('root')?.innerText.includes('synthetic browser answer')`, returnByValue: true })).result.value);
    assert.equal(inbound.filter(frame => frame.event === 'turn_end').length, 0); assert.equal(inbound.filter(frame => frame.event === 'stream_end').length, 0);
    assert.equal(inbound.filter(frame => frame.event === 'delta').map(frame => frame.text).join(''), 'synthetic browser ans');
    const readyCount = inbound.filter(frame => frame.event === 'ready').length;
    await call('Page.reload', { ignoreCache: true }); await until(() => inbound.filter(frame => frame.event === 'ready').length > readyCount);
    await until(async () => (await call('Runtime.evaluate', { expression: `document.getElementById('root')?.innerText.includes('synthetic browser answer')`, returnByValue: true })).result.value);
    if (args.preview) await previewFiles();
    assert.equal(outbound.filter(frame => frame.type === 'message' && frame.content === 'synthetic browser input').length, 1);
    sessionControls = await acceptSessionControls({ call, until, inbound, outbound });
    localAttachment = await acceptLocalAttachment({ call, until, inbound, outbound, path: args.localAttachmentPath, origin: new URL(local).origin });
    newCommand = await acceptNewCommand({ call, until, inbound, outbound });
  } else await until(() => inbound.some(frame => frame.event === 'error' && frame.detail === 'gateway action is not implemented'));
  }
  assert.deepEqual(external.filter(item => !(args.providers || args.dreamSettings) || item.type !== 'Image' || !declaredIconUrls.has(item.url)), []); assert.deepEqual(externalResponses, []); assert.ok(continued.every(allowedResource)); assert.ok(assets.length > 0); assert.ok(assets.every(asset => new URL(asset).origin === new URL(local).origin)); assert.ok(requests.some(url => new URL(url).pathname === '/webui/bootstrap'));
  assert.ok(requests.every(url => !url.startsWith('http') || [new URL(local).origin, new URL(args.gateway).origin].includes(new URL(url).origin) || external.some(item => item.url === url)));
  console.log(JSON.stringify({ localAssets: assets.length, ready: true, ...(args.preview ? { filePreviewed: true } : {}), ...(args.dreamSettings ? { dreamGate } : args.providers ? { helpCommand, helpMenuRendered: true, helpHistoryReloaded: true, quotedSelection, quotedSelectionRendered: true, quotedSelectionReloaded: true, boundCustom, boundCustomProviderDisplayed: true, boundCustomProviderRenamed: true, boundCustomProviderReloaded: true, providerCreated: true, providerEdited: true, providerReloaded: true, modelMigrated: true, modelReloaded: true, modelUpdated: true, modelRenamed: true, modelCreated: true, modelOrdered: true, sessionPickerSelected: true, sessionReferenceReloaded: true, sessionReferenceNavigated: true, temporaryReferenceForgotten: true, sessionReferences, temporaryModelSelected: true, temporaryModelForgotten: true, modelDraftSelected: true, sessionModelSelected: true, sessionModelReloaded: true, fallbackExecuted: true, settingsTurnDisplayed: true, settingsHistoryRecovered: true, backgroundUploaded: true, backgroundRendered: true, backgroundStylePersisted: true, backgroundDeleted: true } : args.temporary ? { temporaryDisplayed: true, temporaryForgotten: true, temporaryMediaSent: true, temporaryMediaForgotten: true } : args.internal ? { sessionControls, sessionControlsVerified: true, localAttachment, localAttachmentRecognized: true, newCommand, newMenuRendered: true, newHistoryReloaded: true, displayedAnswer: true, automaticReconnectRecovered: true, missedTerminal: true, reloadRecovered: true } : { rejectedAction: 'new_chat' }), blockedExternalIconRequests: external.length, externalRequestsAllowed: 0, externalResponses: externalResponses.length, dataPaths: [...new Set(requests.filter(url => /^\/(api|webui)\//.test(new URL(url).pathname)).map(url => new URL(url).pathname))], outboundShapes: outbound.filter(frame => frame.type).map(frame => ({ type: frame.type, ...(typeof frame.action === 'string' ? { action: frame.action } : {}), fields: Object.keys(frame) })) }));
} catch (error) { if (diagnose) { try { console.error(JSON.stringify(await diagnose())); } catch {} } throw error; } finally { socket?.close(); if (chromium && chromium.exitCode === null && chromium.signalCode === null) { const stopped = new Promise(resolve => chromium.once('close', resolve)); chromium.kill('SIGTERM'); await stopped; } await server.close(); }
