import assert from 'node:assert/strict';
/** Real shipped controls, using actual authenticated capability metadata; no shell or scheduler executes. */
export async function acceptMessageGates({ call, until, inbound, outbound, supported }) {
  const evaluate = async expression => (await call('Runtime.evaluate', { expression, returnByValue: true })).result.value;
  async function inspectShell() {
    await until(() => evaluate(`!!document.querySelector('[aria-label="Message input"]')`));
    await call('Runtime.evaluate', { expression: `document.querySelector('[aria-label="Message input"]').focus()` });
    await call('Input.insertText', { text: '!printf SYNTHETIC_NEVER_EXECUTE' });
    const button = `document.querySelector('button[aria-label="Run Shell command"]')`;
    await until(() => evaluate(`!!(${button})`)); assert.equal(await evaluate(`!(${button}).disabled`), supported);
    if (!supported) { await call('Runtime.evaluate', { expression: `(${button}).click()` }); for (const type of ['keyDown', 'keyUp']) await call('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }); assert.equal(await evaluate(`document.querySelector('[aria-label="Message input"]').value`), '!printf SYNTHETIC_NEVER_EXECUTE'); }
    await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 }); await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 }); for (const type of ['keyDown', 'keyUp']) await call('Input.dispatchKeyEvent', { type, key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
  }
  await inspectShell(); await call('Runtime.evaluate', { expression: `location.hash = '/settings?section=automations'` }); await until(() => evaluate(`document.getElementById('root')?.innerText.includes('Automations')`)); await until(() => evaluate(`!!document.querySelector('.automations-page')`)); assert.equal(await evaluate(`!!document.querySelector('.automation-create-composer')`), supported);
  const ready = inbound.filter(frame => frame.event === 'ready').length; await call('Page.reload'); await until(() => inbound.filter(frame => frame.event === 'ready').length > ready); await call('Runtime.evaluate', { expression: `location.hash = '/'` }); await inspectShell(); assert.equal(outbound.some(frame => frame.type === 'message' || frame.type === 'new_chat'), false);
  return { shellSupported: supported, automationChatSupported: supported, unsupportedRequests: 0, reloadFresh: true };
}
