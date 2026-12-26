/** Exercise shipped fork, reload/attach and sidebar deletion controls without another model call. */
import assert from 'node:assert/strict';
export async function acceptSessionControls({ call, until, inbound, outbound }) {
  const evaluate = async expression => (await call('Runtime.evaluate', { expression, returnByValue: true })).result.value;
  await call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  const originalHash = await evaluate('location.hash'), initialForks = outbound.filter(frame => frame.type === 'fork_chat').length;
  await until(() => evaluate(`!!document.querySelector('button[aria-label="New chat from here"], [data-message-block-menu-trigger]')`));
  if (!await evaluate(`!!document.querySelector('button[aria-label="New chat from here"]')`)) await call('Runtime.evaluate', { expression: `[...document.querySelectorAll('[data-message-block-menu-trigger]')].at(-1).click()` });
  await until(() => evaluate(`!!document.querySelector('button[aria-label="New chat from here"]')`));
  await call('Runtime.evaluate', { expression: `document.querySelector('button[aria-label="New chat from here"]').click()` });
  await until(() => outbound.filter(frame => frame.type === 'fork_chat').length > initialForks);
  const request = outbound.filter(frame => frame.type === 'fork_chat').at(-1); assert.ok(Number.isSafeInteger(request.before_user_index));
  await until(() => inbound.some(frame => frame.event === 'attached' && frame.request_id === request.request_id));
  const attached = inbound.find(frame => frame.event === 'attached' && frame.request_id === request.request_id); assert.notEqual(attached.chat_id, request.source_chat_id);
  await until(() => evaluate(`document.body.innerText.includes('synthetic browser answer') && location.hash !== ${JSON.stringify(originalHash)}`));
  const ready = inbound.filter(frame => frame.event === 'ready').length; await call('Page.reload', { ignoreCache: true }); await until(() => inbound.filter(frame => frame.event === 'ready').length > ready);
  await until(() => evaluate(`document.body.innerText.includes('synthetic browser answer')`));
  const row = `[data-chat-row="websocket:${attached.chat_id}"] .sidebar-action-trigger`;
  await until(() => evaluate(`!!document.querySelector(${JSON.stringify(row)})`));
  const position = await evaluate(`(() => { const node = document.querySelector(${JSON.stringify(row)}); node.scrollIntoView({block:'center'}); const rect = node.getBoundingClientRect(); return {x:rect.x+rect.width/2,y:rect.y+rect.height/2} })()`);
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await call('Input.dispatchMouseEvent', { type, x: position.x, y: position.y, ...(type === 'mouseMoved' ? {} : { button: 'left', clickCount: 1 }) });
  const remove = `[...document.querySelectorAll('[role="menuitem"]')].find(node => node.textContent?.trim() === 'Delete')`;
  await until(() => evaluate(`!!(${remove})`)); await call('Runtime.evaluate', { expression: `(${remove}).click()` });
  await until(() => outbound.some(frame => frame.type === 'webui_request' && frame.action === 'session.delete' && frame.payload?.key === 'websocket:' + attached.chat_id));
  const deletion = outbound.find(frame => frame.type === 'webui_request' && frame.action === 'session.delete' && frame.payload?.key === 'websocket:' + attached.chat_id);
  await until(() => inbound.some(frame => frame.event === 'webui_response' && frame.request_id === deletion.request_id)); assert.equal(inbound.find(frame => frame.request_id === deletion.request_id).ok, true);
  await call('Runtime.evaluate', { expression: `location.hash = ${JSON.stringify(originalHash)}` });
  const sourceRow = `[data-chat-row="websocket:${request.source_chat_id}"] button[aria-current="page"]`;
  await until(() => evaluate(`location.hash === ${JSON.stringify(originalHash)} && !!document.querySelector(${JSON.stringify(sourceRow)})`));
  await until(() => evaluate(`document.body.innerText.includes('synthetic browser answer')`));
  return { fork_key: 'websocket:' + attached.chat_id, source_key: 'websocket:' + request.source_chat_id, before_user_index: request.before_user_index, deleted: true, reloaded: true };
}
