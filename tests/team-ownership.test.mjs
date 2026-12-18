import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openDatabase } from '../database.mjs';
import { createTeamService } from '../team-service.mjs';
import { createTeamOwnershipService } from '../team-ownership-service.mjs';
import { createBackupService } from '../backup-service.mjs';
import { ownershipUrl } from '../public/shared/ownership.js';
import { freePort, startServer, stopServer } from '../support/server-fixture.mjs';

test('team ownership validates, transfers, persists, and survives backup restore', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'northstar-ownership-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'test.sqlite');
  let db = openDatabase(path);
  try {
    const teams = createTeamService(db);
    const ownership = createTeamOwnershipService(db);
    const source = teams.list()[0];
    const target = teams.create({ name: 'Operations' });
    const item = ownership.create(source.id, { name: ' GitHub ', type: 'Application', contact: '#platform', description: 'Source control', url: 'https://github.com' });
    assert.equal(item.name, 'GitHub');
    assert.equal(item.teamId, source.id);
    assert.equal(teams.list().find((team) => team.id === source.id).ownershipCount, 1);
    assert.throws(() => ownership.create(source.id, { name: ' ' }), /Name/);
    assert.throws(() => ownership.create(source.id, null), /must be an object/);
    assert.throws(() => ownership.create(source.id, { name: 'x', type: 'Invalid' }), /type/);
    assert.throws(() => ownership.create(source.id, { name: 'x', url: 'javascript:alert(1)' }), /http/);
    assert.throws(() => ownership.create(source.id, { name: 'x', contact: 'a'.repeat(201) }), /Contact/);
    assert.throws(() => ownership.update(source.id, item.id, { teamId: '2' }), /owning team/);
    assert.throws(() => ownership.update(source.id, item.id, { teamId: 99999 }), /Team not found/);
    assert.throws(() => ownership.update(target.id, item.id, { name: 'Wrong team' }), /not found/);
    assert.throws(() => ownership.delete(target.id, item.id), /not found/);
    assert.throws(() => ownership.list(99999), /Team not found/);
    teams.update(source.id, { name: 'Core' });
    assert.equal(ownership.list(source.id)[0].id, item.id);
    const transferred = ownership.update(source.id, item.id, { teamId: target.id, contact: 'Sam' });
    assert.equal(transferred.contact, 'Sam');
    assert.equal(transferred.description, item.description);
    assert.equal(ownership.list(source.id).length, 0);
    assert.throws(() => teams.delete(target.id), /ownership items/);
    const backup = createBackupService(db);
    const exported = backup.export();
    ownership.delete(target.id, item.id);
    backup.restore(exported);
    assert.deepEqual(ownership.list(target.id), [transferred]);
    assert.throws(() => backup.restore({ ...exported, teamOwnership: {} }), /invalid team ownership/);
    assert.throws(() => backup.restore({ ...exported, teamOwnership: [{ ...exported.teamOwnership[0], team_id: 99999 }] }), /could not be restored/);
    assert.deepEqual(ownership.list(target.id), [transferred]);
    db.close();
    db = openDatabase(path);
    assert.deepEqual(createTeamOwnershipService(db).list(target.id), [transferred]);
    const next = createTeamOwnershipService(db).create(target.id, { name: 'Incident response', type: 'Process' });
    assert.ok(next.id > item.id);
    const { teamOwnership, ...legacy } = exported;
    createBackupService(db).restore(legacy);
    assert.deepEqual(createTeamOwnershipService(db).snapshot(), []);
    assert.equal(ownershipUrl('data:text/html,test'), '');
    assert.equal(ownershipUrl('https://example.com/docs'), 'https://example.com/docs');
  } finally { db.close(); }
});

test('PostgreSQL stores ownership and restores its identity sequence', { skip: !process.env.TEST_DATABASE_URL }, () => {
  const db = openDatabase(undefined, { client: 'postgres', connectionString: process.env.TEST_DATABASE_URL });
  try {
    const team = createTeamService(db).create({ name: `Ownership-${Date.now()}` });
    const ownership = createTeamOwnershipService(db);
    const item = ownership.create(team.id, { name: 'Runbook', type: 'Process' });
    const backup = createBackupService(db);
    const exported = backup.export();
    backup.restore(exported);
    assert.deepEqual(ownership.list(team.id), [item]);
    assert.ok(ownership.create(team.id, { name: 'Another responsibility' }).id > item.id);
  } finally { db.close(); }
});

test('ownership API scopes managers, read tokens, transfers, and change notifications', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'northstar-ownership-api-'));
  const port = await freePort();
  const child = await startServer(directory, port, { AUTH_DISABLED: 'false', API_TOKEN: 'ownership-token' });
  t.after(async () => { await stopServer(child); await rm(directory, { recursive: true, force: true }); });
  const send = (path, method = 'GET', body, headers = {}) => fetch(`http://127.0.0.1:${port}/api${path}`, {
    method, headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const setup = await send('/auth/setup', 'POST', { username: 'admin', password: 'correct horse battery staple' });
  const admin = { cookie: setup.headers.get('set-cookie').split(';', 1)[0] };
  const writer = { authorization: 'Bearer ownership-token' };
  const reader = { authorization: `Bearer ${(await send('/api-tokens', 'POST', { name: 'Reader', scope: 'read' }, admin).then((r) => r.json())).token}` };
  const team = (await send('/teams', 'GET', undefined, admin).then((r) => r.json()))[0];
  const other = await send('/teams', 'POST', { name: 'Other team' }, admin).then((r) => r.json());
  const user = await send('/users', 'POST', { username: 'manager', password: 'manager password 123', role: 'team_manager' }, admin).then((r) => r.json());
  await send(`/teams/${team.id}/members`, 'POST', { userId: user.id }, admin);
  const login = await send('/auth/login', 'POST', { username: 'manager', password: 'manager password 123' });
  const manager = { cookie: login.headers.get('set-cookie').split(';', 1)[0] };
  const path = `/teams/${team.id}/ownership`;
  assert.equal((await send(path)).status, 401);
  assert.equal((await send(path, 'POST', { name: 'Denied' }, reader)).status, 403);
  const created = await send(path, 'POST', { name: 'Monitoring', type: 'Tool' }, manager);
  assert.equal(created.status, 201);
  const item = await created.json();
  assert.equal((await send(path, 'GET', undefined, reader).then((r) => r.json()))[0].id, item.id);
  const version = () => send('/version', 'GET', undefined, reader).then((r) => r.json()).then((body) => body.version);
  const before = await version();
  assert.equal((await send(`${path}/${item.id}`, 'PUT', { contact: 'Sam' }, manager)).status, 200);
  assert.ok(await version() > before); // Editing an existing item must publish even when its count stays the same.
  assert.equal((await send(`${path}/${item.id}`, 'PUT', { teamId: other.id }, manager)).status, 403);
  assert.equal((await send(`/teams/${other.id}/ownership`, 'POST', { name: 'Denied' }, manager)).status, 403);
  assert.equal((await send(`${path}/${item.id}`, 'PUT', { name: 'Denied' }, reader)).status, 403);
  assert.equal((await send(`${path}/${item.id}`, 'DELETE', undefined, reader)).status, 403);
  assert.equal((await send(`/teams/${other.id}/ownership/${item.id}`, 'DELETE', undefined, writer)).status, 404);
  assert.equal((await send(`${path}/${item.id}`, 'PUT', { teamId: other.id }, writer)).status, 200);
  assert.equal((await send(path, 'GET', undefined, reader).then((r) => r.json())).length, 0);
  assert.equal((await send(`/teams/${other.id}`, 'DELETE', undefined, writer)).status, 409);
  await send(`/teams/${other.id}/members`, 'POST', { userId: user.id }, admin);
  assert.equal((await send(`/teams/${other.id}/ownership/${item.id}`, 'PUT', { teamId: team.id }, manager)).status, 200);
  assert.equal((await send(`${path}/${item.id}`, 'DELETE', undefined, manager)).status, 204);
});
