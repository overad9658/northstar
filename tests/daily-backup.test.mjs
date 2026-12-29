import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import test from 'node:test';
import { createDailyBackup } from '../backup-service.mjs';
import { openDatabase } from '../database.mjs';
import { createStandingDecisionService } from '../standing-decision-service.mjs';
import { freePort, startServer, stopServer } from '../support/server-fixture.mjs';

const DAY = 86_400_000;
const NOON = Date.parse('2026-01-05T12:00:00Z');
const FIRST = 'northstar-2026-01-05T12-00-00Z.db';

async function withFolder(callback) {
  const dir = await mkdtemp(join(tmpdir(), 'northstar-daily-backup-'));
  const folder = join(dir, 'backups');
  await mkdir(folder);
  const db = openDatabase(join(dir, 'board.db'));
  createStandingDecisionService(db).propose({ words: 'Not on a weekend.', saidBy: 'sam', saidAt: '2026-01-05T10:00:00Z', sourceSession: 'chat', sourceMessage: '1', reading: 'No deploys on weekends' });
  const clock = { now: NOON };
  const errors = [];
  // start() is what the app calls; each call here stands for one look at the clock.
  const backup = (source = db, target = folder) => createDailyBackup(source, target, { now: () => clock.now, log: { log() {}, error: (message) => errors.push(message) } });
  try { return await callback({ db, dir, folder, clock, errors, backup, files: async () => (await readdir(folder)).sort() }); } finally { db.close(); await rm(dir, { recursive: true, force: true }); }
}

test('the first start makes a copy that opens as a whole board, private to its owner', () => withFolder(async ({ dir, folder, errors, backup, files }) => {
  const daily = backup();
  assert.equal(daily.lastBackupAt(), null);
  daily.start();
  assert.deepEqual([errors, await files(), daily.lastBackupAt()], [[], [FIRST], '2026-01-05T12:00:00.000Z']);
  if (process.platform !== 'win32') assert.equal((await stat(join(folder, FIRST))).mode & 0o777, 0o600);

  await writeFile(join(dir, 'restored.db'), await readFile(join(folder, FIRST)));
  const restored = openDatabase(join(dir, 'restored.db'));
  try { assert.deepEqual(createStandingDecisionService(restored).list().map((item) => item.reading), ['No deploys on weekends']); } finally { restored.close(); }
}));

test('one copy a day, the newest 14 are kept, and other files are left alone', () => withFolder(async ({ folder, clock, errors, backup, files }) => {
  await writeFile(join(folder, 'northstar-notes.db'), 'mine');
  backup().start();
  clock.now = NOON + DAY - 1000;
  backup().start();
  assert.deepEqual(await files(), [FIRST, 'northstar-notes.db'], 'a restart within the day makes no second copy');
  for (let day = 1; day <= 15; day += 1) { clock.now = NOON + day * DAY; backup().start(); }
  const kept = (await files()).filter((name) => name !== 'northstar-notes.db');
  assert.deepEqual([errors, kept.length, kept[0], kept.at(-1)], [[], 14, 'northstar-2026-01-07T12-00-00Z.db', 'northstar-2026-01-20T12-00-00Z.db']);
  assert.equal(await readFile(join(folder, 'northstar-notes.db'), 'utf8'), 'mine');
}));

test('a name from the future or without a real date is no copy, and stays where it is', () => withFolder(async ({ folder, clock, errors, backup, files }) => {
  const daily = backup();
  const everyHour = (days) => { for (let hour = 1; hour <= days * 24; hour += 1) { clock.now += 3_600_000; daily.start(); } };
  const strays = ['northstar-2025-02-30T12-00-00Z.db', 'northstar-2026-13-01T12-00-00Z.db', 'northstar-2027-01-05T12-00-00Z.db'];
  daily.start();

  // The clock is a year ahead for one look, then right again.
  clock.now = Date.parse('2027-01-05T12:00:00Z');
  daily.start();
  clock.now = NOON;
  assert.deepEqual([await files(), daily.lastBackupAt()], [[FIRST, strays[2]], '2026-01-05T12:00:00.000Z']);
  everyHour(2);
  assert.deepEqual([await files(), daily.lastBackupAt()], [[FIRST, 'northstar-2026-01-06T12-00-00Z.db', 'northstar-2026-01-07T12-00-00Z.db', strays[2]], '2026-01-07T12:00:00.000Z']);

  for (const name of strays.slice(0, 2)) await writeFile(join(folder, name), 'not ours');
  everyHour(18);
  const kept = (await files()).filter((name) => !strays.includes(name));
  assert.deepEqual([errors, kept.length, kept[0], kept.at(-1), daily.lastBackupAt()], [[], 14, 'northstar-2026-01-12T12-00-00Z.db', 'northstar-2026-01-25T12-00-00Z.db', '2026-01-25T12:00:00.000Z']);
  assert.deepEqual((await files()).filter((name) => strays.includes(name)), strays);
}));

test('it keeps looking every hour without a restart', (t) => withFolder(async ({ clock, backup, files }) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  backup().start();
  for (let hour = 1; hour <= 48; hour += 1) { clock.now = NOON + hour * 3_600_000; t.mock.timers.tick(3_600_000); }
  assert.deepEqual(await files(), [FIRST, 'northstar-2026-01-06T12-00-00Z.db', 'northstar-2026-01-07T12-00-00Z.db']);
}));

test('a copy counts from when it started, so a slow one does not move the next day', () => withFolder(async ({ db, clock, backup, files }) => {
  const slow = { prepare: (sql) => (sql.startsWith('VACUUM') ? { run(file) { db.prepare(sql).run(file); clock.now += 60_000; } } : db.prepare(sql)) };
  backup(slow).start();
  clock.now = NOON + DAY;
  backup().start();
  assert.deepEqual(await files(), [FIRST, 'northstar-2026-01-06T12-00-00Z.db']);
}));

test('a failed copy leaves the good one, says so, and the next try works', () => withFolder(async ({ db, dir, folder, clock, errors, backup, files }) => {
  backup().start();
  const good = await readFile(join(folder, FIRST));
  clock.now = NOON + 2 * DAY;
  const copying = (run) => ({ prepare: (sql) => (sql.startsWith('VACUUM') ? { run } : db.prepare(sql)) });
  const failures = {
    'not a database': copying((file) => writeFileSync(file, 'garbage'.repeat(1000))),
    'no such table': copying(() => {}), // the file stays empty
    damaged: copying((file) => { db.prepare('VACUUM INTO ?').run(file); const bytes = Buffer.from(good); bytes.fill(255, 8192, 40_960); writeFileSync(file, bytes); }),
    'disk is full': copying((file) => { writeFileSync(file, 'half'); throw new Error('disk is full'); }),
  };
  for (const [reason, source] of Object.entries(failures)) {
    const daily = backup(source);
    daily.start();
    assert.match(errors.pop() ?? '', new RegExp(`trying again in an hour: .*(${reason}|malformed)`), reason);
    assert.deepEqual([await files(), daily.lastBackupAt()], [[FIRST], '2026-01-05T12:00:00.000Z'], reason);
  }
  assert.deepEqual(await readFile(join(folder, FIRST)), good);

  // A folder that is not there is reported, not created: the path may be wrong or the disk away.
  const away = backup(db, join(dir, 'away'));
  away.start();
  assert.match(errors.pop(), /ENOENT/);
  assert.equal(away.lastBackupAt(), null);
  assert.equal((await readdir(dir)).includes('away'), false);

  await writeFile(join(folder, 'northstar.unchecked'), 'left by a crash');
  backup().start();
  assert.deepEqual([errors, await files()], [[], [FIRST, 'northstar-2026-01-07T12-00-00Z.db']]);
}));

test('the app makes a copy at startup and /api/version says when; it is off by default, and a bad folder stops nothing', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'northstar-daily-backup-app-'));
  const folder = join(dir, 'backups');
  await mkdir(folder);
  t.after(() => rm(dir, { recursive: true, force: true }));
  const version = async (env) => {
    const port = await freePort();
    const child = await startServer(join(dir, 'data'), port, env);
    try {
      const base = `http://127.0.0.1:${port}`;
      assert.equal((await fetch(base)).status, 200);
      return await (await fetch(`${base}/api/version`)).json();
    } finally { await stopServer(child); }
  };
  assert.deepEqual(Object.keys(await version({ BACKUP_DIR: '' })), ['version'], 'off');
  const { lastBackupAt } = await version({ BACKUP_DIR: folder });
  assert.ok(Date.now() - Date.parse(lastBackupAt) < 60_000, lastBackupAt);
  assert.equal((await version({ BACKUP_DIR: folder })).lastBackupAt, lastBackupAt, 'a restart keeps it');
  assert.equal((await readdir(folder)).length, 1);
  assert.equal((await version({ BACKUP_DIR: join(dir, 'away') })).lastBackupAt, null);
});
