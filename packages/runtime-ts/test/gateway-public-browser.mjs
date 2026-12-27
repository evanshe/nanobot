/** Actual installed production application over the public listener or real SSH proxy. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
const lines = createInterface({ input: process.stdin });
const iterator = lines[Symbol.asyncIterator]();
const args = JSON.parse((await iterator.next()).value);
const chromium = spawn('/usr/bin/chromium', ['--headless', '--no-sandbox', '--disable-dev-shm-usage', '--no-first-run', '--disable-background-networking', '--remote-debugging-port=0', `--user-data-dir=${args.browserRoot}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
let errors = ''; chromium.stderr.on('data', bytes => { errors += bytes; });
let socket, diagnose;
try {
  const until = async check => { const deadline = Date.now() + 45000; while (Date.now() < deadline) { const value = await check(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 25)); } throw new Error('public browser timeout: ' + errors.slice(-800)); };
  const port = await until(async () => { try { return (await readFile(join(args.browserRoot, 'DevToolsActivePort'), 'utf8')).split('\n')[0]; } catch {} });
  const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); socket = new WebSocket(pages.find(page => page.type === 'page').webSocketDebuggerUrl); await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  let serial = 0; const pending = new Map(), incoming = [], outgoing = [], assets = [], denied = [], responses = [];
  const call = (method, params = {}) => new Promise((resolve, reject) => { const id = ++serial, timer = setTimeout(() => reject(new Error(method + ' timeout')), 10000); pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject }); socket.send(JSON.stringify({ id, method, params })); });
  socket.onmessage = message => { const event = JSON.parse(message.data); if (event.id) { const request = pending.get(event.id); if (request) { pending.delete(event.id); event.error ? request.reject(new Error(JSON.stringify(event.error))) : request.resolve(event.result); } }
    if (event.method === 'Fetch.requestPaused') { const url = event.params.request.url, allowed = url.startsWith(args.url + '/') || url.startsWith('data:image/'); if (!allowed) denied.push(url); void call(allowed ? 'Fetch.continueRequest' : 'Fetch.failRequest', { requestId: event.params.requestId, ...(allowed ? {} : { errorReason: 'BlockedByClient' }) }).catch(() => {}); }
    if (event.method === 'Network.responseReceived') { responses.push(event.params.response.url); if (['Script', 'Stylesheet'].includes(event.params.type)) assets.push(event.params.response.url); }
    for (const [name, target] of [['Network.webSocketFrameReceived', incoming], ['Network.webSocketFrameSent', outgoing]]) if (event.method === name) { try { target.push(JSON.parse(event.params.response.payloadData)); } catch {} }
  };
  diagnose = async () => ({ page: (await call('Runtime.evaluate', { expression: 'document.body.innerText', returnByValue: true })).result.value, incoming: incoming.map(frame => ({ event: frame.event, detail: frame.detail, error: frame.error })), outgoing: outgoing.map(frame => ({ type: frame.type, action: frame.action })) });
  const evaluate = async expression => (await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result.value;
  await call('Page.enable'); await call('Network.enable'); await call('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
  await call('Page.addScriptToEvaluateOnNewDocument', { source: 'window.__publicSockets=[];window.WebSocket=class extends WebSocket{constructor(...args){super(...args);window.__publicSockets.push(this)}};' });
  await call('Page.navigate', { url: args.url + '/#/?bootstrapSecret=' + encodeURIComponent(args.secret) });
  await until(() => incoming.some(frame => frame.event === 'ready'));
  await until(() => evaluate(`!!document.querySelector('[aria-label="Message input"]')`));
  if (args.dreamSettings) {
    await evaluate(`location.hash = '/settings?section=capabilities'`);
    const switcher = `document.querySelector('button[role="switch"][aria-label="Memory consolidation"]')`;
    await until(() => evaluate(`!!(${switcher}) && !(${switcher}).disabled`));
    assert.equal(await evaluate(`(${switcher}).getAttribute('aria-checked')`), 'false');
    await evaluate(`(${switcher}).click()`);
    const request = await until(() => outgoing.find(frame => frame.action === 'settings.runtime_config.update' && frame.payload.values['agents.defaults.dream.enabled'] === true));
    const saved = await until(() => incoming.find(frame => frame.request_id === request.request_id));
    assert.equal(saved.ok, true, JSON.stringify(saved.error));
    assert.equal(saved.result.requires_restart, true);
    await call('Page.reload'); await until(() => evaluate(`(${switcher})?.getAttribute('aria-checked') === 'true'`));
    assert.ok(assets.length && assets.every(url => url.startsWith(args.url + '/')));
    console.log(JSON.stringify({ dreamToggle: true, restoredAfterReload: true, restartRequired: true }));
  } else if (args.cliSettings) {
    await evaluate("location.hash = '/settings?section=apps'");
    const cliFilter = "document.querySelector('[role=radiogroup] input[value=cli]')";
    await until(() => evaluate("!!(" + cliFilter + ")"));
    await evaluate("(" + cliFilter + ").closest('label').click()");

    const heading = "Array.from(document.querySelectorAll('article')).find(row => row.querySelector('h3')?.textContent === " + JSON.stringify(args.cliSettings.display) + ")";
    const ready = "document.querySelector('button[role=switch][aria-label=\"Ready only\"]')";
    await until(() => evaluate("!!(" + ready + ")"));
    if (await evaluate("(" + ready + ").getAttribute('aria-checked') === 'true'")) await evaluate("(" + ready + ").click()");
    const installer = "(" + heading + ")?.querySelector('button[aria-label=\"Install app\"]')";
    await until(() => evaluate("!!(" + installer + ") && !(" + installer + ").disabled"));
    await evaluate("(" + installer + ").click()");
    const resultFor = async action => {
      const request = await until(() => outgoing.find(frame => frame.action === 'settings.cli_app.' + action && frame.payload?.name === args.cliSettings.name));
      const result = await until(() => incoming.find(frame => frame.request_id === request.request_id));
      assert.equal(result.ok, true, JSON.stringify(result.error));
      assert.equal(result.result.last_action.ok, true);
      return result.result.last_action;
    };
    await resultFor('install');
    const installedMenu = "(" + heading + ")?.querySelector('button[aria-label=\"App ready\"]')";
    for (const [menu, action] of [['Test app', 'test'], ['Update app', 'update']]) {
      await until(() => evaluate("!!(" + installedMenu + ") && !(" + installedMenu + ").disabled"));
      const point = await evaluate("(() => { const item = (" + installedMenu + "); item.scrollIntoView({block:" + JSON.stringify("center") + "}); const r = item.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()");
      for (const kind of ['mousePressed', 'mouseReleased']) await call('Input.dispatchMouseEvent', { type: kind, ...point, button: 'left', clickCount: 1 });
      const choice = "Array.from(document.querySelectorAll('[role=menuitem]')).find(item => item.textContent.trim() === " + JSON.stringify(menu) + ")";
      await until(() => evaluate("!!(" + choice + ") && (" + choice + ").getAttribute('data-disabled') === null"));
      await evaluate("(" + choice + ").click()");
      const result = await resultFor(action);
      if (action === 'test') assert.match(result.output, /CLI fixture v1/);
    }
    assert.ok(assets.length && assets.every(url => url.startsWith(args.url + '/')));
    console.log(JSON.stringify({ cliInstalled: true, cliTested: true, cliUpdated: true }));
  } else if (args.channelSettings) {
    await evaluate(`location.hash = '/settings?section=channels'`);
    const enabledOnly = `document.querySelector('button[role="switch"][aria-label="Enabled only"]')`;
    const napcat = `document.querySelector('button[role="switch"][aria-label*="Napcat" i]')`;
    const discord = `document.querySelector('button[aria-label="View Discord settings"]')`;
    await until(() => evaluate(`!!(${enabledOnly}) && !!(${napcat}) && !(${napcat}).disabled`));
    if (await evaluate(`(${enabledOnly}).getAttribute('aria-checked') === 'true'`)) await evaluate(`(${enabledOnly}).click()`);
    await until(() => evaluate(`!!(${discord}) && (${discord}).disabled`));
    for (const [action, enabled] of [['disable', false], ['enable', true]]) {
      await until(() => evaluate(`!!(${napcat}) && !(${napcat}).disabled && (${napcat}).getAttribute('aria-checked') === '${!enabled}'`));
      await evaluate(`(${napcat}).click()`);
      const request = await until(() => outgoing.find(frame => frame.action === 'settings.channel.' + action && frame.payload?.name === 'napcat'));
      const result = await until(() => incoming.find(frame => frame.request_id === request.request_id));
      assert.equal(result.ok, true, JSON.stringify(result.error));
      assert.equal(result.result.features.find(row => row.name === 'napcat').enabled, enabled);
    }
    assert.ok(assets.length && assets.every(url => url.startsWith(args.url + '/')));
    console.log(JSON.stringify({ channelControls: true, ungrantedControlBlocked: true }));
  } else if (args.subagents) {
    await evaluate(`document.querySelector('[aria-label="Message input"]').focus()`);
    await call('Input.insertText', { text: 'Start the installed fixture subagents' });
    for (const type of ['keyDown', 'keyUp']) await call('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    const original = await until(() => outgoing.find(frame => frame.type === 'message' && frame.content === 'Start the installed fixture subagents'));
    await until(() => incoming.find(frame => frame.event === 'turn_end' && frame.turn_id === original.turn_id && frame.outcome === 'completed'));
    console.log(JSON.stringify({ stage: 'subagent-parent-idle' }));
    const started = await until(() => incoming.find(frame => frame.event === 'subagent_task' && frame.task?.label === 'Installed cancellable child' && frame.task.state === 'running'));
    const trigger = `document.querySelector('[data-testid="subagent-task-dock-trigger"]')`;
    await until(() => evaluate(`!!(${trigger})`));
    await evaluate(`if ((${trigger}).getAttribute('aria-expanded')==='false') (${trigger}).click()`);
    const active = `document.querySelector('[data-subagent-surface="activity"][data-subagent-id="${started.task.task_id}"]')`;
    await until(() => evaluate(`!!(${active})`));
    await evaluate(`(${active}).click()`);
    await until(() => evaluate(`document.querySelector('[role="dialog"]')?.innerText.includes('Installed cancellable child')`));
    const stop = `[...document.querySelectorAll('[role="dialog"] button[aria-label]')].find(node=>node.getAttribute('aria-label').includes('Stop') && node.getAttribute('aria-label').includes('Installed cancellable child'))`;
    await until(() => evaluate(`!!(${stop})`));
    await evaluate(`(${stop}).click()`);
    const cancel = await until(() => outgoing.find(frame => frame.action === 'subagent.cancel' && frame.payload.task_id === started.task.task_id));
    const stopped = await until(() => incoming.find(frame => frame.request_id === cancel.request_id));
    assert.equal(stopped.ok, true, JSON.stringify(stopped.error));
    assert.equal(stopped.result.state, 'cancelled');
    const close = `[...document.querySelectorAll('[role="dialog"] button')].find(node=>node.textContent.trim()==='Close' || node.getAttribute('aria-label')==='Close')`;
    await until(() => evaluate(`!!(${close})`));
    await evaluate(`(${close}).click()`);
    const done = await until(() => incoming.find(frame => frame.event === 'subagent_task' && frame.task?.label === 'Installed completed child' && frame.task.state === 'done'));
    await until(() => evaluate("document.body.innerText.includes('Installed parent summarized the child finding')"));
    assert.equal(await evaluate("document.body.innerText.includes('This is an automated task report')"), false);
    const interrupted = await until(() => incoming.find(frame => frame.event === 'subagent_task' && frame.task?.label === 'Installed restart child' && frame.task.state === 'running' && frame.task?.partial === true));
    const disclosure = `document.querySelector('[data-subagent-results-summary]')`;
    await until(() => evaluate(`!!(${disclosure})`));
    await evaluate(`if ((${disclosure}).getAttribute('aria-expanded')==='false') (${disclosure}).click()`);
    const complete = `document.querySelector('[data-subagent-surface="archive"][data-subagent-id="${done.task.task_id}"]')`;
    await until(() => evaluate(`!!(${complete})?.offsetParent`));
    await evaluate(`(${complete}).click()`);
    await until(() => evaluate(`document.querySelector('[role="dialog"]')?.innerText.includes('Installed subagent finding')`));
    assert.ok(responses.some(url => url.includes('/subagents/' + done.task.task_id + '/webui-thread')));
    assert.ok(assets.length && assets.every(url => url.startsWith(args.url + '/')));
    console.log(JSON.stringify({ subagents: true, progress: true, cancelled: true, results: true, parentSummary: true,
      chat: started.chat_id, completed: done.task.task_id, cancelledId: started.task.task_id, interrupted: interrupted.task.task_id }));
  } else if (args.triggerSettings) {
    await evaluate(`location.hash = '/settings?section=automations'`);
    const tasks = `[...document.querySelectorAll('button')].find(node=>node.textContent.trim()==='Tasks')`;
    await until(() => evaluate(`!!(${tasks})`));
    await evaluate(`(${tasks}).click()`);
    const row = `[...document.querySelectorAll('section[aria-label="Tasks"] button')].find(node=>node.textContent.includes('Installed local report'))`;
    await until(() => evaluate(`!!(${row})`));
    await evaluate(`(${row}).click()`);
    await until(() => evaluate(`document.querySelector('[role="dialog"]')?.textContent.includes('Installed local report')`));
    assert.equal(await evaluate(`[...document.querySelectorAll('[role="dialog"] button')].some(node=>node.textContent.trim()==='Run now')`), false);
    assert.ok(assets.length && assets.every(url => url.startsWith(args.url + '/')));
    console.log(JSON.stringify({ triggerListed: true, cliDelivery: true }));
  } else if (args.cronSettings) {
    await evaluate(`location.hash = '/settings?section=automations'`);
    const composer = `document.querySelector('[aria-label="Describe an automation"]')`;
    await until(() => evaluate(`!!(${composer})`));
    await evaluate(`(${composer}).focus()`);
    await call('Input.insertText', { text: 'Create an installed synthetic reminder' });
    for (const type of ['keyDown', 'keyUp']) await call('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    const request = await until(() => outgoing.find(frame => frame.intent === 'create_automation'));
    await until(() => incoming.some(frame => frame.event === 'turn_end' && frame.turn_id === request.turn_id));
    await evaluate(`location.hash = '/settings?section=automations'`);
    const button = (selector, label) => `[...document.querySelectorAll(${JSON.stringify(selector)})].find(node=>node.textContent.trim()===${JSON.stringify(label)})`;
    const tasks = button('button', 'Tasks');
    await until(() => evaluate(`!!(${tasks})`));
    await evaluate(`(${tasks}).click()`);
    const row = `[...document.querySelectorAll('section[aria-label="Tasks"] button')].find(node=>node.textContent.includes('Installed fixture reminder'))`;
    await until(() => evaluate(`!!(${row})`));
    await evaluate(`(${row}).click()`);
    const run = button('[role="dialog"] button', 'Run now');
    await until(() => evaluate(`!!(${run}) && !(${run}).disabled`));
    await evaluate(`(${run}).click()`);
    const action = await until(() => outgoing.find(frame => frame.action === 'automation.run'));
    const saved = await until(() => incoming.find(frame => frame.request_id === action.request_id));
    assert.equal(saved.ok, true, JSON.stringify(saved.error));
    assert.equal(saved.result.jobs.find(job => job.id === action.payload.id).state.pending, true);
    assert.ok(assets.length && assets.every(url => url.startsWith(args.url + '/')));
    console.log(JSON.stringify({ cronCreated: true, cronRunRequested: true, chat: request.chat_id, job: action.payload.id }));
  } else {
  assert.equal(await evaluate(`!!document.querySelector('[aria-label="Reasoning effort"]')`), false);
  await evaluate(`document.querySelector('[aria-label="Message input"]').focus()`);
  await call('Input.insertText', { text: 'synthetic public browser input' });
  for (const type of ['keyDown', 'keyUp']) await call('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await until(() => incoming.some(frame => frame.event === 'message_accepted'));
  const receipt = incoming.find(frame => frame.event === 'message_accepted'), chat = receipt.chat_id;
  assert.ok(chat); assert.ok(!outgoing.some(frame => frame.model_options));
  if (!args.remote) {
    await until(() => evaluate(`document.body.innerText.includes('synthetic public shared ans')`));
    console.log(JSON.stringify({ stage: 'attach-tui', chat })); await iterator.next();
    await evaluate('window.__publicSockets.forEach(socket=>socket.close(1012,"synthetic disconnect"))');
    console.log(JSON.stringify({ stage: 'disconnected', chat })); await iterator.next();
  }
  await until(() => evaluate(`document.body.innerText.includes('synthetic public shared answer')`));
  await call('Page.reload'); await until(() => evaluate(`document.body.innerText.includes('synthetic public shared answer')`));
  if (!args.remote) { console.log(JSON.stringify({ stage: 'restart', chat })); await iterator.next(); await until(() => incoming.filter(frame => frame.event === 'ready').length >= 3); await call('Page.reload'); await until(() => evaluate(`document.body.innerText.includes('synthetic public shared answer')`)); }
  assert.ok(assets.length); assert.ok(assets.every(url => url.startsWith(args.url + '/'))); assert.ok(responses.every(url => !/^https?:/.test(url) || url.startsWith(args.url + '/')));
  console.log(JSON.stringify({ browser: true, productionAssets: true, chat, missedStreamRecovered: !args.remote, reloaded: true, restarted: !args.remote, localAssets: assets.length, blockedExternalRequests: denied.length }));
  }
} catch (error) { if (diagnose) console.error(JSON.stringify(await diagnose().catch(() => ({})))); if (socket?.readyState === WebSocket.OPEN) { const id = 999999; socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression: 'document.body.innerText', returnByValue: true } })); } console.error(error); process.exitCode = 1; }
finally { socket?.close(); chromium.kill('SIGKILL'); lines.close(); }
