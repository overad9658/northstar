import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../database.mjs';
import { taskSections } from '../public/todo-model.js';
import { createTodoService } from '../todo-service.mjs';
import { freePort, startServer, stopServer } from '../support/server-fixture.mjs';

test('existing lists migrate with their original order and safe defaults', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'northstar-todos-migration-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'northstar.db');
  const initial = openDatabase(path);
  const userId = initial.prepare("INSERT INTO users (username, password_hash, role) VALUES ('legacy', '', 'read_only')").run().lastInsertRowid;
  initial.close();
  const legacy = new DatabaseSync(path);
  legacy.exec(`DROP TABLE personal_todos;
    CREATE TABLE personal_todos (
      id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      title TEXT NOT NULL, completed INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
  for (const [id, completed, createdAt] of [['old', 0, '2026-01-01'], ['new', 0, '2026-01-02'], ['done', 1, '2026-01-03']]) {
    legacy.prepare('INSERT INTO personal_todos (id, user_id, title, completed, created_at) VALUES (?, ?, ?, ?, ?)').run(id, userId, id, completed, createdAt);
  }
  legacy.close();
  let db = openDatabase(path);
  try {
    const todos = createTodoService(db);
    assert.deepEqual(todos.list(userId).map((task) => task.id), ['new', 'old', 'done']);
    assert.ok(todos.list(userId).every((task) => task.priority === 'medium' && task.notes === ''));
    todos.update(userId, 'done', { move: 'up', priority: 'high', notes: 'Keep this' });
  } finally { db.close(); }
  db = openDatabase(path);
  try {
    const tasks = createTodoService(db).list(userId);
    assert.deepEqual(tasks.map((task) => task.id), ['new', 'done', 'old']);
    assert.equal(tasks[1].notes, 'Keep this');
    assert.equal(tasks[1].priority, 'high');
  } finally { db.close(); }
});

test('personal to-dos require a login and remain private across accounts, tokens, exports and restarts', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'northstar-todos-'));
  const port = await freePort();
  let child = await startServer(dir, port, { AUTH_DISABLED: 'false', API_TOKEN: 'shared-token' });
  t.after(async () => { await stopServer(child); await rm(dir, { recursive: true, force: true }); });
  const send = (path, method = 'GET', body, headers = {}) => fetch(`http://127.0.0.1:${port}${path}`, {
    method, redirect: 'manual', headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const cookieFor = (response) => ({ cookie: response.headers.get('set-cookie').split(';', 1)[0] });
  const owner = cookieFor(await send('/api/auth/setup', 'POST', { username: 'owner', password: 'a good long password' }));
  const readerResponse = await send('/api/users', 'POST', { username: 'reader', password: 'a good long password', role: 'read_only' }, owner);
  const readerId = (await readerResponse.json()).id;
  const reader = cookieFor(await send('/api/auth/login', 'POST', { username: 'reader', password: 'a good long password' }));
  const managerResponse = await send('/api/users', 'POST', { username: 'manager', password: 'a good long password', role: 'team_manager' }, owner);
  assert.equal(managerResponse.status, 201);
  const manager = cookieFor(await send('/api/auth/login', 'POST', { username: 'manager', password: 'a good long password' }));
  assert.equal((await send('/todos.html')).status, 302);
  assert.equal((await send('/todos.html', 'HEAD')).status, 302);
  const page = await send('/todos.html', 'GET', undefined, reader);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.match(await page.text(), /My to-do list/);
  for (const headers of [{}, { authorization: 'Bearer shared-token' }]) {
    for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
      assert.equal((await send(method === 'PUT' || method === 'DELETE' ? '/api/todos/fake' : '/api/todos', method, method === 'POST' || method === 'PUT' ? { title: 'Denied' } : undefined, headers)).status, 401);
    }
  }
  const beforeVersion = await send('/api/version', 'GET', undefined, owner).then((r) => r.json());
  const created = await send('/api/todos', 'POST', { title: '  Private reader task  ', userId: 1 }, reader);
  assert.equal(created.status, 201);
  assert.equal(created.headers.get('cache-control'), 'no-store');
  const task = await created.json();
  assert.equal(task.title, 'Private reader task');
  assert.equal(task.completed, false);
  assert.deepEqual(await send('/api/todos', 'GET', undefined, owner).then((r) => r.json()), []);
  for (const other of [owner, manager]) {
    for (const method of ['PUT', 'DELETE']) {
      assert.equal((await send(`/api/todos/${task.id}`, method, method === 'PUT' ? { title: 'Hijacked' } : undefined, other)).status, 404);
    }
  }
  assert.equal((await send('/api/todos', 'POST', { title: 'Manager task' }, manager)).status, 201);
  const updated = await send(`/api/todos/${task.id}`, 'PUT', { completed: true, title: 'Private completed task', priority: 'high', notes: 'Follow up\nwith the team.' }, reader).then((r) => r.json());
  assert.equal(updated.completed, true);
  assert.equal(updated.priority, 'high');
  assert.equal(updated.notes, 'Follow up\nwith the team.');
  for (const body of [null, [], { title: '' }, { title: 'x'.repeat(201) }, { title: 4 }, { completed: 'true' }, { priority: 'urgent' }, { priority: null }, { notes: 3 }, { notes: 'x'.repeat(4001) }, { move: 'first' }]) {
    assert.equal((await send(`/api/todos/${task.id}`, 'PUT', body, reader)).status, 400);
  }
  assert.equal((await send('/api/todos', 'POST', {}, reader)).status, 400);
  assert.equal((await send('/api/todos', 'PATCH', {}, reader)).status, 405);
  assert.deepEqual(await send('/api/version', 'GET', undefined, owner).then((r) => r.json()), beforeVersion);
  for (const path of ['/api/backup', '/api/activity', '/api/kanban']) {
    assert.doesNotMatch(await send(path, 'GET', undefined, owner).then((r) => r.text()), /Private completed task|Private reader task|Manager task/);
  }
  await stopServer(child);
  child = await startServer(dir, port, { AUTH_DISABLED: 'false', API_TOKEN: 'shared-token' });
  const persisted = (await send('/api/todos', 'GET', undefined, reader).then((r) => r.json()))[0];
  assert.equal(persisted.title, updated.title);
  assert.equal(persisted.priority, updated.priority);
  assert.equal(persisted.notes, updated.notes);
  const second = await send('/api/todos', 'POST', { title: 'Second task', priority: 'low', notes: 'Details' }, reader).then((r) => r.json());
  const order = () => send('/api/todos', 'GET', undefined, reader).then((r) => r.json()).then((items) => items.map((item) => item.id));
  assert.deepEqual(await order(), [second.id, task.id]);
  assert.equal((await send(`/api/todos/${task.id}`, 'PUT', { move: 'up' }, owner)).status, 404);
  await send(`/api/todos/${task.id}`, 'PUT', { move: 'up' }, reader);
  assert.deepEqual(await order(), [task.id, second.id]);
  await send(`/api/todos/${task.id}`, 'PUT', { move: 'up' }, reader);
  assert.deepEqual(await order(), [task.id, second.id]);
  await stopServer(child);
  child = await startServer(dir, port, { AUTH_DISABLED: 'false', API_TOKEN: 'shared-token' });
  assert.deepEqual(await order(), [task.id, second.id]);
  await send(`/api/todos/${task.id}`, 'PUT', { move: 'down', completed: false }, reader);
  assert.deepEqual(await order(), [second.id, task.id]);
  const cleared = await send(`/api/todos/${task.id}`, 'PUT', { notes: '', priority: 'medium' }, reader).then((r) => r.json());
  assert.equal(cleared.notes, '');
  assert.equal(cleared.priority, 'medium');
  await send(`/api/todos/${second.id}`, 'DELETE', undefined, reader);
  assert.equal((await send(`/api/todos/${task.id}`, 'DELETE', undefined, reader)).status, 204);
  assert.deepEqual(await send('/api/todos', 'GET', undefined, reader).then((r) => r.json()), []);
  await send('/api/todos', 'POST', { title: 'Remove with account' }, reader);
  assert.equal((await send(`/api/users/${readerId}`, 'DELETE', undefined, owner)).status, 204);
  assert.equal((await send('/api/todos', 'GET', undefined, reader)).status, 401);
  await stopServer(child);
  const db = openDatabase(join(dir, 'northstar.db'));
  try { assert.equal(db.prepare('SELECT COUNT(*) AS count FROM personal_todos WHERE user_id = ?').get(readerId).count, 0); }
  finally { db.close(); }
});

test('personal to-dos are unavailable when authentication is disabled', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'northstar-todos-disabled-'));
  const port = await freePort();
  const child = await startServer(dir, port);
  t.after(async () => { await stopServer(child); await rm(dir, { recursive: true, force: true }); });
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/todos`)).status, 401);
  assert.equal((await fetch(`http://127.0.0.1:${port}/todos.html`, { redirect: 'manual' })).status, 302);
});

test('to-do service isolates owners on either database backend', { skip: !process.env.TEST_DATABASE_URL }, () => {
  const db = openDatabase(undefined, { client: 'postgres', connectionString: process.env.TEST_DATABASE_URL });
  const suffix = Date.now().toString();
  const id = db.prepare("INSERT INTO users (username, password_hash, role) VALUES (?, '', 'read_only')").run(`Todo-${suffix}`).lastInsertRowid;
  try {
    const todos = createTodoService(db);
    const task = todos.create(id, { title: 'Postgres task' });
    assert.equal(todos.list(id)[0].id, task.id);
    assert.throws(() => todos.update(0, task.id, { completed: true }), /not found/);
    assert.equal(todos.update(id, task.id, { completed: true }).completed, true);
    todos.delete(id, task.id);
    assert.deepEqual(todos.list(id), []);
  } finally { db.prepare('DELETE FROM users WHERE id = ?').run(id); db.close(); }
});

test('active tasks retain manual order within priorities and move between sections', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const user = db.prepare("INSERT INTO users (username, password_hash, role) VALUES (?, '', 'read_only')");
  const owner = user.run('owner').lastInsertRowid;
  const other = user.run('other').lastInsertRowid;
  const todos = createTodoService(db);
  const add = (title, priority) => todos.create(owner, { title, priority });
  const a = add('A', 'high');
  const medium = add('M', 'medium');
  const b = add('B', 'high');
  add('C', 'high');
  const low = add('L', 'low');
  const sections = () => taskSections(todos.list(owner));
  const order = () => sections().active.map((task) => task.title);
  assert.deepEqual(order(), ['C', 'B', 'A', 'M', 'L']);
  todos.update(owner, a.id, { relativeTo: b.id, placement: 'before' });
  assert.deepEqual(order(), ['C', 'A', 'B', 'M', 'L']);
  todos.update(owner, a.id, { relativeTo: b.id, placement: 'after' });
  assert.deepEqual(order(), ['C', 'B', 'A', 'M', 'L']);
  todos.update(owner, b.id, { completed: true });
  assert.deepEqual(order(), ['C', 'A', 'M', 'L']);
  assert.deepEqual(sections().done.map((task) => task.id), [b.id]);
  const foreign = todos.create(other, { title: 'Private', priority: 'high' });
  for (const target of [low, b, foreign]) {
    assert.throws(() => todos.update(owner, a.id, { relativeTo: target.id, placement: 'after' }), /same priority|not found/);
  }
  todos.update(owner, b.id, { completed: false });
  todos.update(owner, a.id, { priority: 'low' });
  assert.equal(sections().done.length, 0);
  assert.equal(order()[2], medium.title);
  assert.deepEqual(sections().active.map((task) => task.priority), ['high', 'high', 'medium', 'low', 'low']);
});

test('clear all removes only selected tasks still completed by the current user', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const user = db.prepare("INSERT INTO users (username, password_hash, role) VALUES (?, '', 'read_only')");
  const owner = user.run('owner').lastInsertRowid;
  const other = user.run('other').lastInsertRowid;
  const todos = createTodoService(db);
  const done = (title) => todos.create(owner, { title, completed: true }).id;
  const foreign = todos.create(other, { title: 'Private', completed: true });
  const reopened = done('Reopened');
  const selection = [done('First'), done('Second'), reopened, foreign.id];
  todos.update(owner, reopened, { completed: false });
  done('Completed later');
  todos.clearCompleted(owner, selection);
  assert.deepEqual(todos.list(owner).map((task) => task.title), ['Completed later', 'Reopened']);
  assert.deepEqual(todos.list(other), [foreign]);
});
