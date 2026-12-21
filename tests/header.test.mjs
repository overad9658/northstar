import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { requestJson, setUnsavedChanges, showHeaderUser } from '../public/browser-utils.js';

test('every page includes theme controls and the matrix or shared menu', async () => {
  for (const file of await readdir('public')) {
    if (!file.endsWith('.html')) continue;
    const html = await readFile(`public/${file}`, 'utf8');
    assert.match(html, /class="(?:room-)?topbar-actions"/, file);
    assert.equal(html.match(/data-theme-toggle/g)?.length, 1, file);
    assert.match(html, file === 'index.html' ? /id="app-menu"/ : /src="\/main-menu.js"/, file);
  }
});

test('header shows the account, note drafts, writes, failures and retries', async (t) => {
  const original = globalThis.document;
  t.after(() => { globalThis.document = original; });
  globalThis.document = {
    createTextNode: (textContent) => ({ textContent }),
    createElement: () => ({
      classList: { toggle() {} },
      setAttribute() {},
      append(...children) { this.children = children; this.lastChild = children.at(-1); },
    }),
  };
  let account;
  const actions = { querySelector: () => null, prepend(element) { account = element; } };
  showHeaderUser(actions, { username: 'Alex', role: 'team_manager' });
  const [badge, status] = account.children;
  assert.equal(badge.textContent, 'Alex · Team manager');
  assert.equal(status.lastChild.textContent, 'All changes saved');
  setUnsavedChanges(true);
  assert.equal(status.lastChild.textContent, 'Unsaved changes');
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Offline'); });
  const write = () => requestJson('/api/notes', { method: 'POST' });
  const failed = write();
  assert.equal(status.lastChild.textContent, 'Saving changes…');
  await assert.rejects(failed, /Offline/);
  assert.equal(status.lastChild.textContent, 'Save failed');
  fetch.mock.mockImplementation(async () => new Response('{}'));
  await write();
  setUnsavedChanges(false);
  assert.equal(status.lastChild.textContent, 'All changes saved');
});
