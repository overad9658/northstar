import assert from 'node:assert/strict';
import { ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import test from 'node:test';
import { openDatabase } from '../database.mjs';
import { createApi } from '../api.mjs';
import { createNoteService } from '../note-service.mjs';
import { searchNotes } from '../public/note-search.js';

test('search matches titles and text literally and shows context for late matches', () => {
  const notes = [{ title: 'Ideas', body: 'x'.repeat(500) + ' #Launch' }, { title: '100%', body: '' }];
  assert.match(searchNotes(notes, ' #launch ')[0].excerpt, /#Launch/);
  assert.deepEqual(searchNotes(notes, '%').map(({ note }) => note), [notes[1]]);
  assert.equal(searchNotes(notes, 'IDEAS').length, 1);
  assert.equal(searchNotes(notes, 'absent').length, 0);
  assert.equal(searchNotes(notes, '').length, 2);
});

function fixture(t, disabled = false) {
  const db = openDatabase(':memory:');
  const previous = process.env.AUTH_DISABLED;
  process.env.AUTH_DISABLED = String(disabled);
  const api = createApi(db, { apiToken: 'shared-token' });
  if (previous === undefined) delete process.env.AUTH_DISABLED;
  else process.env.AUTH_DISABLED = previous;
  t.after(() => { api.close(); db.close(); });

  async function send(path, method = 'GET', headers = {}, body) {
    const req = Object.assign(Readable.from(body ? [JSON.stringify(body)] : []), {
      method, headers, socket: { remoteAddress: '127.0.0.1' }, url: path,
    });
    const res = new ServerResponse(req);
    let data;
    res.end = (raw) => { if (raw) data = JSON.parse(raw); };
    const handled = await api(req, res, new URL(path, 'http://localhost'));
    return { status: res.statusCode, headers: res.getHeaders(), data, handled };
  }
  return { db, send };
}

test('notes require a personal account even with authentication disabled', async (t) => {
  const { send } = fixture(t, true);
  assert.equal((await send('/notes.html')).status, 302);
  assert.equal((await send('/api/notes')).status, 401);
});

test('notes are private across accounts, API tokens, activity and exports', async (t) => {
  const { send, db } = fixture(t);
  const cookie = (response) => ({ cookie: response.headers['set-cookie'].at(-1).split(';')[0] });
  const password = 'a good long password';
  const admin = cookie(await send('/api/auth/setup', 'POST', {}, { username: 'admin', password }));
  const reader = await send('/api/users', 'POST', admin, { username: 'reader', password, role: 'read_only' });
  const user = cookie(await send('/api/auth/login', 'POST', {}, { username: 'reader', password }));
  assert.equal((await send('/notes.html')).status, 302);
  assert.equal((await send('/notes.html', 'GET', user)).handled, false);
  const base = '/api/notes';
  for (const headers of [{}, { authorization: 'Bearer shared-token' }]) {
    assert.equal((await send(base, 'GET', headers)).status, 401);
    assert.equal((await send(base, 'POST', headers, { title: 'Denied' })).status, 401);
  }
  const stale = { ...admin, 'x-notes-owner': String(reader.data.id) };
  assert.equal((await send(base, 'POST', stale, { title: 'Old draft' })).status, 409);
  const created = await send(base, 'POST', user, { userId: 1, title: '  Private title  ', body: 'Private text' });
  assert.equal(created.status, 201);
  assert.equal(created.headers['cache-control'], 'no-store');
  assert.equal(created.data.title, 'Private title');
  const path = base + '/' + created.data.id;
  assert.deepEqual((await send(base, 'GET', admin)).data, []);
  for (const method of ['PUT', 'DELETE']) {
    assert.equal((await send(path, method, admin, { title: 'Denied' })).status, 404);
  }
  for (const endpoint of ['/api/backup', '/api/activity', '/api/kanban']) {
    const result = await send(endpoint, 'GET', admin);
    assert.equal(result.status, 200);
    assert.doesNotMatch(JSON.stringify(result.data), /Private title|Private text/);
  }
  for (const input of [{ title: ' ' }, { title: 'x'.repeat(201) }, { title: 'Title', body: 42 }, { title: 'Title', body: 'x'.repeat(50001) }]) {
    assert.equal((await send(path, 'PUT', user, input)).status, 400);
  }
  const updated = await send(path, 'PUT', user, { title: 'Edited', body: '**new**' });
  assert.equal(updated.data.body, '**new**');
  assert.deepEqual((await send(base, 'GET', user)).data, [updated.data]);
  assert.equal((await send(path, 'DELETE', user)).status, 204);
  assert.deepEqual((await send(base, 'GET', user)).data, []);
  assert.equal((await send(base, 'POST', user, { title: 'Remove with account' })).status, 201);
  assert.equal((await send('/api/users/' + reader.data.id, 'DELETE', admin)).status, 204);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM personal_notes').get().count, 0);
});

test('note service isolates owners on either database backend', { skip: !process.env.TEST_DATABASE_URL }, () => {
  const db = openDatabase(undefined, { client: 'postgres', connectionString: process.env.TEST_DATABASE_URL });
  const suffix = Date.now().toString();
  const id = db.prepare("INSERT INTO users (username, password_hash, role) VALUES (?, '', 'read_only')").run(`Note-${suffix}`).lastInsertRowid;
  try {
    const notes = createNoteService(db);
    const note = notes.create(id, { title: 'Postgres note' });
    assert.equal(notes.list(id)[0].id, note.id);
    assert.throws(() => notes.update(0, note.id, { title: 'Denied' }), /not found/);
    assert.equal(notes.update(id, note.id, { title: 'New', body: 'Agenda' }).body, 'Agenda');
    notes.delete(id, note.id);
    assert.deepEqual(notes.list(id), []);
  } finally { db.prepare('DELETE FROM users WHERE id = ?').run(id); db.close(); }
});

test('memory belongs to the named token creator and cannot expose other notes', async (t) => {
  const { send } = fixture(t);
  const cookie = (response) => ({ cookie: response.headers['set-cookie'].at(-1).split(';')[0] });
  const password = 'a good long password';
  const admin = cookie(await send('/api/auth/setup', 'POST', {}, { username: 'admin', password }));
  await send('/api/users', 'POST', admin, { username: 'other', password, role: 'admin' });
  const other = cookie(await send('/api/auth/login', 'POST', {}, { username: 'other', password }));
  const token = (await send('/api/api-tokens', 'POST', admin, { name: 'agent', scope: 'write' })).data;
  const agent = { authorization: 'Bearer ' + token.token };
  const base = '/api/memory';
  assert.equal((await send(base, 'GET', admin)).status, 401);
  assert.equal((await send(base, 'GET', { authorization: 'Bearer shared-token' })).status, 403);
  assert.equal((await send('/api/notes', 'GET', agent)).status, 401);
  const note = { title: 'Remember this', body: 'Sensitive preference', agentMemory: true };
  const foreign = (await send('/api/notes', 'POST', other, note)).data;
  const personal = (await send('/api/notes', 'POST', admin, { title: 'Hidden' })).data;
  assert.equal(personal.agentMemory, false);
  assert.deepEqual((await send(base, 'GET', agent)).data, []);
  for (const id of [foreign.id, personal.id]) {
    assert.equal((await send(base + '/' + id, 'GET', agent)).status, 404);
    assert.equal((await send(base + '/' + id, 'PUT', agent, note)).status, 404);
  }
  const path = '/api/notes/' + personal.id;
  assert.equal((await send(path, 'PUT', admin, { ...note, agentMemory: 'false' })).status, 400);
  await send(path, 'PUT', admin, note);
  const hits = await send(base + '?q=preference', 'GET', agent);
  assert.equal(hits.headers['cache-control'], 'no-store');
  assert.deepEqual(hits.data.map(item => item.id), [personal.id]);
  assert.equal((await send(base + '/' + personal.id, 'DELETE', agent)).status, 405);
  for (const endpoint of ['/api/backup', '/api/activity']) {
    assert.doesNotMatch(JSON.stringify((await send(endpoint, 'GET', admin)).data), /Sensitive preference/);
  }
  await send('/api/api-tokens/' + token.id, 'DELETE', admin);
  assert.equal((await send(base, 'GET', agent)).status, 401);
});
