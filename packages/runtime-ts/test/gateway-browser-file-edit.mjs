/** Actual shipped edit preferences, authorized live diff and durable reload. */
import assert from 'node:assert/strict';
export async function acceptFileEdit({ call, until, inbound, outbound }) {
  const evaluate = async expression => (await call('Runtime.evaluate', { expression, returnByValue: true })).result.value;
  await call('Runtime.evaluate', { expression: `location.hash = '/settings?section=appearance'` }); await until(() => evaluate(`!!document.querySelector('[aria-label="Edit preview"]')`));
  await call('Runtime.evaluate', { expression: `[...document.querySelector('[aria-label="Activity details"]').querySelectorAll('button')].find(node => node.textContent === 'Expanded').click(); [...document.querySelector('[aria-label="Edit preview"]').querySelectorAll('button')].find(node => node.textContent === 'Collapsed diff').click()` });
  await until(() => evaluate(`JSON.parse(localStorage.getItem('nanobot-webui.settings-preferences') || '{}').fileEditDisplayMode === 'collapsed_diff'`));
  await call('Runtime.evaluate', { expression: `location.hash = '/'` }); await until(() => evaluate(`!!document.querySelector('[aria-label="Message input"]')`)); await call('Runtime.evaluate', { expression: `document.querySelector('[aria-label="Message input"]').focus()` }); await call('Input.insertText', { text: 'synthetic browser file edit request' }); for (const type of ['keyDown', 'keyUp']) await call('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }); await until(() => outbound.some(frame => frame.type === 'message' && frame.content === 'synthetic browser file edit request')); const input = outbound.find(frame => frame.type === 'message' && frame.content === 'synthetic browser file edit request'); await until(() => inbound.some(frame => frame.event === 'turn_end' && frame.turn_id === input.turn_id)); const edits = inbound.filter(frame => frame.event === 'file_edit' && frame.turn_id === input.turn_id).flatMap(frame => frame.edits); assert.deepEqual(edits.map(edit => [edit.phase, edit.added, edit.deleted]), [['start', 0, 0], ['end', 1, 1]]);
  const textOfDiff = `(() => { const text = node => (node?.textContent || '') + [...node?.querySelectorAll('*') || []].map(child => child.shadowRoot ? text(child.shadowRoot) : '').join(''); return text(document.querySelector('[data-testid="file-edit-diff"]')); })()`;
  const openDiff = async () => {
    let attempts = 0;
    await until(async () => {
      const button = await evaluate(`(() => { const button = document.querySelector('[data-testid="file-edit-diff-toggle"]'); if (!button) return null; const rect = button.getBoundingClientRect(); return { expanded: button.getAttribute('aria-expanded') === 'true', x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }; })()`);
      if (!button) return false;
      if (!button.expanded) {
        assert.ok(++attempts <= 4, 'diff control did not settle after history hydration');
        await call('Runtime.evaluate', { expression: `document.querySelector('[data-testid="file-edit-diff-toggle"]').scrollIntoView({ block: 'center' })` });
        const point = await evaluate(`(() => { const rect = document.querySelector('[data-testid="file-edit-diff-toggle"]').getBoundingClientRect(); return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }; })()`);
        await call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
        for (const type of ['mousePressed', 'mouseReleased']) await call('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
        return false;
      }
      const rendered = await evaluate(`!!document.querySelector('[data-testid="syntax-highlighted-diff-hunk"]')`), text = await evaluate(textOfDiff);
      return rendered && text.includes('new controlled line') && text.includes('old controlled line');
    });
  };
  await openDiff(); const count = outbound.filter(frame => frame.type === 'message').length, ready = inbound.filter(frame => frame.event === 'ready').length; await call('Page.reload', { ignoreCache: true }); await until(() => inbound.filter(frame => frame.event === 'ready').length > ready); await openDiff(); assert.equal(outbound.filter(frame => frame.type === 'message').length, count); return { liveEdited: true, diffRendered: true, durableDiffReloaded: true, executionReplayed: false };
}
