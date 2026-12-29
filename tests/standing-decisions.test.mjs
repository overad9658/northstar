import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createActivityService } from '../activity-service.mjs';
import { createBackupService } from '../backup-service.mjs';
import { openDatabase } from '../database.mjs';
import { ANSWERS, DECISION_STATES } from '../public/shared/standing-decisions.js';
import { answeredRow, decisionList, noteForm, waitingCard } from '../public/standing-decisions-view.js';
import { createStandingDecisionService } from '../standing-decision-service.mjs';
import { freePort, startServer, stopServer } from '../support/server-fixture.mjs';

// Made-up decisions only: this repository is public.
const WEEKENDS = { words: 'No, not on a weekend.\nMonday is fine.', question: 'Shall I deploy on Saturday?', saidBy: 'sam', saidAt: '2026-01-05T12:00:00.000Z', sourceSession: 'planning chat', sourceMessage: '12', reading: 'No deploys on weekends', topic: 'Releases' };
const FRIDAYS = { ...WEEKENDS, words: 'Friday afternoon counts too.', question: '', saidAt: '2026-01-09T12:00:00.000Z', sourceMessage: '40', reading: 'No deploys from Friday noon' };
const click = { actor: 'sam', person: true };
const agent = { actor: 'notes agent' };
const chat = (answer, quote, answeredAt) => ({ answer, quote, answeredAt });
const fromNow = (seconds) => new Date(Date.now() + seconds * 1000).toISOString();

async function withDb(callback) {
  const dir = await mkdtemp(join(tmpdir(), 'northstar-standing-decisions-'));
  const file = join(dir, 'board.db');
  const db = openDatabase(file);
  try { return await callback({ db, file, decisions: createStandingDecisionService(db) }); } finally { try { db.close(); } catch { /* closed by the test */ } await rm(dir, { recursive: true, force: true }); }
}
const states = (decisions) => decisions.list().map((item) => item.state);
const changes = (item) => item.history.map((change) => [change.kind, change.from, change.to, change.actor]);

test('a proposed decision waits; a click makes it hold, sends it back or keeps it as a thought; each has an undo', () => withDb(({ decisions }) => {
  const { created, decision } = decisions.propose(WEEKENDS, agent);
  assert.equal(created, true);
  const { id } = decision;
  const expected = { ...WEEKENDS, state: 'waiting', replaces: null, replacedBy: null, answer: null };
  assert.deepEqual(Object.fromEntries(Object.keys(expected).map((field) => [field, decision[field]])), expected);

  for (const answer of ANSWERS.waiting) {
    assert.equal(decisions.answer(id, { answer }, click).decision.state, answer);
    assert.equal(decisions.undo(id, {}, click).decision.state, 'waiting');
  }
  assert.throws(() => decisions.undo(id, {}, click), { status: 409, message: /no answer to undo/ });
  assert.throws(() => decisions.answer(id, { answer: 'no_longer_holds' }, click), { status: 409, message: /still waiting/ });

  decisions.answer(id, { answer: 'holds' }, click);
  assert.equal(decisions.answer(id, { answer: 'no_longer_holds' }, click).decision.state, 'no_longer_holds');
  assert.equal(decisions.undo(id, {}, click).decision.state, 'holds', 'an undo goes back one answer');
}));

test('not quite says what is off; a better reading makes it wait again with the same words', () => withDb(({ decisions }) => {
  const { id } = decisions.propose(WEEKENDS, agent).decision;
  const back = decisions.answer(id, { answer: 'not_quite', note: 'Only for the big ones.' }, click).decision;
  assert.deepEqual([back.state, back.answer.note, back.answer.actor], ['not_quite', 'Only for the big ones.', 'sam']);
  const again = decisions.propose({ id, reading: 'No big deploys on weekends' }, agent);
  assert.deepEqual([again.created, again.changed, again.decision.state, again.decision.words], [false, true, 'waiting', WEEKENDS.words]);
  assert.deepEqual(changes(again.decision), [['proposed', null, 'waiting', 'notes agent'], ['answered', 'waiting', 'not_quite', 'sam'], ['updated', 'not_quite', 'waiting', 'notes agent']]);
}));

test('the same words from the same moment are one decision, and sending them again changes nothing', () => withDb(({ db, decisions }) => {
  const { id } = decisions.propose(WEEKENDS, agent).decision;
  const again = decisions.propose({ ...WEEKENDS, saidAt: '2026-01-05T13:00:00+01:00' }, agent);
  assert.deepEqual([again.created, again.changed, again.decision.id], [false, false, id]);
  decisions.answer(id, { answer: 'holds' }, click);
  assert.equal(decisions.propose(WEEKENDS, agent).changed, false, 'also once it is answered');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM standing_decision_changes').get().count, 2);
  assert.equal(decisions.propose({ ...WEEKENDS, saidAt: '2026-01-06T12:00:00Z' }, agent).created, true, 'the same words at another moment are another decision');
}));

test('a newer decision replaces the older one only once it holds, and an undo brings the older one back', () => withDb(({ decisions }) => {
  const older = decisions.propose(WEEKENDS, agent).decision.id;
  assert.throws(() => decisions.propose({ ...FRIDAYS, replaces: older }, agent), { status: 409, message: /does not hold/ });
  decisions.answer(older, { answer: 'holds' }, click);
  const newer = decisions.propose({ ...FRIDAYS, replaces: older }, agent).decision.id;
  assert.deepEqual(states(decisions), ['holds', 'waiting'], 'until then the older one holds');

  decisions.answer(newer, { answer: 'holds' }, click);
  assert.deepEqual([states(decisions), decisions.get(older).replacedBy], [['replaced', 'holds'], newer]);
  assert.throws(() => decisions.undo(older, {}, click), { status: 409 }, 'the older one comes back through the newer one');
  decisions.undo(newer, {}, click);
  assert.deepEqual([states(decisions), decisions.get(older).replacedBy], [['holds', 'waiting'], null]);
  assert.deepEqual(changes(decisions.get(older)).slice(-2), [['replaced', 'holds', 'replaced', 'sam'], ['undone', 'replaced', 'holds', 'sam']]);
}));

test('two waiting decisions replace the same older one: the first to hold wins, the other finds it already replaced', () => withDb(({ decisions }) => {
  const older = decisions.propose(WEEKENDS, agent).decision.id;
  decisions.answer(older, { answer: 'holds' }, click);
  const first = decisions.propose({ ...FRIDAYS, replaces: older }, agent).decision.id;
  const second = decisions.propose({ ...FRIDAYS, words: 'Any day is fine.', replaces: older }, agent).decision;
  decisions.answer(first, { answer: 'holds' }, click);
  assert.throws(() => decisions.answer(second.id, { answer: 'holds', version: second.version }, click), { status: 409, message: /changed after you read it/ }, 'the page showed the older one as holding');
  assert.throws(() => decisions.propose({ ...FRIDAYS, words: 'A third.', replaces: older }, agent), { status: 409, message: new RegExp(`already replaced by #${first}`) });
  decisions.answer(second.id, { answer: 'holds', version: decisions.get(second.id).version }, click);
  assert.deepEqual([decisions.get(older).replacedBy, states(decisions)], [first, ['replaced', 'holds', 'holds']]);
  decisions.undo(second.id, {}, click);
  assert.equal(decisions.get(older).replacedBy, first, 'its undo leaves the older one replaced');
}));

test('when someone answered first, the second answer or a late undo changes nothing and says what holds now', () => withDb(({ decisions }) => {
  const { id, version } = decisions.propose(WEEKENDS, agent).decision;
  const mine = decisions.answer(id, { answer: 'holds', version }, { actor: 'alex', person: true }).decision;
  assert.throws(() => decisions.answer(id, { answer: 'thought', version }, click), { status: 409, message: 'Already answered: Holds, by alex. Nothing changed.' });
  decisions.answer(id, { answer: 'no_longer_holds' }, click);
  assert.throws(() => decisions.undo(id, { version: mine.version }, { actor: 'alex', person: true }), { status: 409, message: /changed after you read it/ });
  assert.equal(decisions.get(id).state, 'no_longer_holds');
  const next = decisions.propose(FRIDAYS, agent).decision;
  decisions.propose({ id: next.id, reading: 'Another reading' }, agent);
  assert.throws(() => decisions.answer(next.id, { answer: 'holds', version: next.version }, click), { status: 409 }, 'nor does an answer to a reading that has changed since');
}));

test('rule 1: the words, the question, who said it, when and the source never change', () => withDb(({ db, decisions }) => {
  const { id } = decisions.propose(WEEKENDS, agent).decision;
  const other = { words: 'Weekends are fine.', question: 'Another?', saidBy: 'alex', saidAt: '2026-01-06T12:00:00Z', sourceSession: 'another chat', sourceMessage: '99' };
  for (const [field, value] of Object.entries(other)) assert.throws(() => decisions.propose({ id, [field]: value, reading: 'Changed' }, agent), { status: 409, message: new RegExp(`^${field} never changes`) });
  assert.deepEqual([decisions.get(id).words, decisions.get(id).reading, decisions.get(id).history.length], [WEEKENDS.words, WEEKENDS.reading, 1], 'a refused call changes nothing at all');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM standing_decisions').get().count, 1);
}));

test('rule 2: the reading, topic and replaces change only while it waits or came back as not quite', () => withDb(({ decisions }) => {
  const holding = decisions.propose(FRIDAYS, agent).decision.id;
  decisions.answer(holding, { answer: 'holds' }, click);
  const { id } = decisions.propose(WEEKENDS, agent).decision;
  assert.equal(decisions.propose({ id, reading: 'Weekdays only', topic: 'Deploys', replaces: holding }, agent).changed, true);
  assert.equal(decisions.propose({ id, replaces: null }, agent).decision.replaces, null);
  const refused = () => { for (const change of [{ reading: 'New' }, { topic: 'New' }, { replaces: holding }]) assert.throws(() => decisions.propose({ id, ...change }, agent), { status: 409, message: /can no longer change/ }); };
  decisions.answer(id, { answer: 'thought' }, click); refused(); decisions.undo(id, {}, click);
  decisions.answer(id, { answer: 'holds' }, click); refused();
  decisions.answer(id, { answer: 'no_longer_holds' }, click); refused();
}));

test('rule 3: a token answers only with the exact words and the time of an answer', () => withDb(({ decisions }) => {
  const { id } = decisions.propose(WEEKENDS, agent).decision;
  for (const input of [{ answer: 'holds' }, { answer: 'holds', quote: 'Yes.' }, { answer: 'holds', answeredAt: fromNow(1) }, chat('holds', '', fromNow(1)), null]) {
    assert.throws(() => decisions.answer(id, input, agent), { status: 403, message: /cannot answer for a person/ });
  }
  assert.throws(() => decisions.answer(id, chat('holds', 'Yes.', '2999-01-01T00:00:00Z'), agent), { status: 400, message: /in the future/ });
  assert.throws(() => decisions.answer(id, chat('holds', 'Yes.', '2026-01-05T13:00:00'), agent), { status: 400, message: /time zone/ });
  assert.throws(() => decisions.answer(id, { ...chat('holds', 'Yes.', fromNow(1)), note: 'x' }, agent), { status: 400 });
  assert.equal(decisions.get(id).state, 'waiting');
  const yes = chat('holds', 'Yes, keep that.', fromNow(1));
  const { answer } = decisions.answer(id, yes, agent).decision;
  assert.deepEqual([answer.quote, answer.answeredAt, answer.actor], [yes.quote, yes.answeredAt, 'notes agent']);
  assert.throws(() => decisions.answer(id, chat('no_longer_holds', 'x', fromNow(2)), click), { status: 400 }, 'a click carries no quote');
}));

test('rule 3: an answer given in chat counts only for what was stored when it was given', () => withDb(({ db, decisions }) => {
  // Everything stored so far happened an hour ago; the person said yes half an hour ago.
  const anHourPasses = () => db.exec("UPDATE standing_decision_changes SET changed_at = datetime('now', '-1 hour')");
  const yes = chat('holds', 'Yes.', fromNow(-1800));
  const refused = (id, answer, kind) => assert.throws(() => decisions.answer(id, answer, agent), { status: 409, message: new RegExp(`later than the last change to decision #${id} \\(${kind}, .*Save first, then ask`) });
  const unchanged = decisions.propose(WEEKENDS, agent).decision.id;
  const changed = decisions.propose(FRIDAYS, agent).decision.id;
  anHourPasses();
  assert.equal(decisions.answer(unchanged, yes, agent).decision.state, 'holds', 'the yes came after the line it answers');

  decisions.propose({ id: changed, reading: 'No deploys on Fridays at all' }, agent);
  refused(changed, yes, 'updated');
  const late = decisions.propose({ ...WEEKENDS, words: 'Saved after the yes.' }, agent).decision.id;
  refused(late, yes, 'proposed');
  assert.deepEqual([decisions.get(changed).state, decisions.get(late).state], ['waiting', 'waiting']);

  const again = chat('holds', 'Yes, that too.', fromNow(1));
  assert.equal(decisions.answer(changed, again, agent).decision.state, 'holds', 'a new yes works');
  refused(changed, { ...again, answer: 'no_longer_holds' }, 'answered');
  decisions.undo(changed, {}, click);
  refused(changed, yes, 'undone');
}));

test('rule 4: every change is kept with who, when, and from what to what, and reaches the activity feed', () => withDb(({ db, decisions }) => {
  const { id } = decisions.propose(WEEKENDS, agent).decision;
  decisions.propose({ id, reading: 'Weekdays only' }, agent);
  decisions.answer(id, { answer: 'holds' }, click);
  decisions.undo(id, {}, click);
  const { history } = decisions.get(id);
  assert.deepEqual(changes({ history }), [['proposed', null, 'waiting', 'notes agent'], ['updated', 'waiting', 'waiting', 'notes agent'], ['answered', 'waiting', 'holds', 'sam'], ['undone', 'holds', 'waiting', 'sam']]);
  assert.deepEqual(history[0].fields.reading, { from: null, to: WEEKENDS.reading });
  assert.deepEqual(history[1].fields, { reading: { from: WEEKENDS.reading, to: 'Weekdays only' } });
  assert.ok(history.every((change) => !Number.isNaN(Date.parse(change.at))));
  const events = createActivityService(db).list({}).items.filter((item) => item.type.startsWith('standing_decision.'));
  assert.deepEqual(events.map((item) => item.type).sort(), ['standing_decision.answered', 'standing_decision.proposed', 'standing_decision.undone', 'standing_decision.updated']);
  assert.ok(events.every((item) => item.decisionId === id && item.reading === 'Weekdays only' && item.at && item.actor));
}));

test('the list filters by state, topic and words, in any case and order; input is checked', () => withDb(({ decisions }) => {
  const first = decisions.propose(WEEKENDS, agent).decision.id;
  const second = decisions.propose({ ...FRIDAYS, topic: 'Hours' }, agent).decision.id;
  decisions.answer(second, { answer: 'holds' }, click);
  const ids = (filter) => decisions.list(filter).map((item) => item.id);
  assert.deepEqual(ids({ state: 'holds' }), [second]);
  assert.deepEqual(ids({ topic: 'releases' }), [first]);
  for (const words of ['WEEKENDS deploys', 'monday', 'saturday', 'releases']) assert.deepEqual(ids({ words }), [first], words);
  assert.deepEqual([ids({ words: 'friday' }), ids({ words: 'friday saturday' }), ids({ words: ' ' })], [[second], [], [first, second]]);
  assert.throws(() => decisions.list({ state: 'open' }), { status: 400 });
  assert.throws(() => decisions.get(99), { status: 404 });
  const refused = (change, message) => assert.throws(() => decisions.propose({ ...WEEKENDS, words: 'New words', ...change }, agent), { status: 400, message });
  refused({ words: ' ' }, /words must not be empty/);
  refused({ reading: undefined }, /reading is required/);
  refused({ reading: 'Two\nlines' }, /one line/);
  refused({ reading: 'x'.repeat(201) }, /at most 200/);
  for (const saidAt of ['5 January', '2026-02-30T10:00:00Z', '2026-13-01T10:00:00Z', ['2026-01-05T12:00:00Z']]) refused({ saidAt }, /ISO 8601/);
  refused({ state: 'holds' }, /state is not a field here/);
  refused({ replaces: '1' }, /whole number from 1/);
}));

async function startApi(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'northstar-standing-decisions-api-'));
  const port = await freePort();
  const child = await startServer(dataDir, port, { AUTH_DISABLED: 'false', API_TOKEN: '' });
  t.after(async () => { await stopServer(child); await rm(dataDir, { recursive: true, force: true }); });
  const send = async (path, method = 'GET', body, headers = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, cookie: response.headers.get('set-cookie')?.split(';', 1)[0], body: await response.json().catch(() => null) };
  };
  const password = 'correct horse battery staple';
  const owner = { cookie: (await send('/api/auth/setup', 'POST', { username: 'owner', password })).cookie };
  const token = async (name, scope) => ({ authorization: `Bearer ${(await send('/api/api-tokens', 'POST', { name, scope }, owner)).body.token}` });
  const person = async (username, role) => {
    assert.equal((await send('/api/users', 'POST', { username, password, role }, owner)).status, 201);
    return { cookie: (await send('/api/auth/login', 'POST', { username, password })).cookie };
  };
  return { send, owner, token, person };
}

test('the API: tokens propose and pass on answers, people click, readers only read', async (t) => {
  const { send, owner, token, person } = await startApi(t);
  const writer = await token('notes agent', 'write');
  const reader = await token('viewer', 'read');
  const guest = await person('guest', 'read_only');
  const path = '/api/standing-decisions';
  assert.equal((await send(path)).status, 401);
  assert.equal((await send(`${path}/propose`, 'PUT', WEEKENDS, reader)).status, 403);
  assert.equal((await send(`${path}/propose`, 'PUT', WEEKENDS, guest)).status, 403);
  const created = await send(`${path}/propose`, 'PUT', WEEKENDS, writer);
  assert.equal(created.status, 201);
  assert.equal((await send(`${path}/propose`, 'PUT', WEEKENDS, writer)).status, 200);
  const { id, version } = created.body.decision;

  // A write token acts as an admin elsewhere; here it still cannot confirm, undo or change the words.
  const refused = await send(`${path}/${id}/answer`, 'PUT', { answer: 'holds', version }, writer);
  assert.equal(refused.status, 403);
  assert.match(refused.body.error, /send quote/);
  assert.equal((await send(`${path}/propose`, 'PUT', { id, words: 'Weekends are fine.' }, writer)).status, 409);
  for (const headers of [reader, guest]) {
    assert.equal((await send(`${path}/${id}/answer`, 'PUT', { answer: 'holds' }, headers)).status, 403);
    assert.equal((await send(`${path}/${id}/undo`, 'PUT', {}, headers)).status, 403);
    assert.deepEqual((await send(`${path}?state=waiting&words=weekend`, 'GET', undefined, headers)).body.decisions.map((item) => [item.id, item.state]), [[id, 'waiting']]);
  }

  const held = await send(`${path}/${id}/answer`, 'PUT', { answer: 'holds', version }, owner);
  assert.deepEqual([held.status, held.body.decision.state, held.body.decision.answer.actor], [200, 'holds', 'owner']);
  assert.equal((await send(`${path}/${id}/undo`, 'PUT', {}, writer)).status, 403);
  assert.equal((await send(`${path}/${id}/answer`, 'PUT', { answer: 'thought', version }, owner)).status, 409);
  assert.equal((await send(`${path}/${id}/undo`, 'PUT', { version: held.body.decision.version }, owner)).body.decision.state, 'waiting');
  const passedOn = await send(`${path}/${id}/answer`, 'PUT', chat('holds', 'Yes, keep that.', new Date(Date.now() + 2000).toISOString()), writer);
  assert.deepEqual([passedOn.status, passedOn.body.decision.answer.quote, passedOn.body.decision.answer.actor], [200, 'Yes, keep that.', 'notes agent']);

  assert.equal((await send(`${path}/${id}`, 'GET', undefined, reader)).body.history.length, 4);
  assert.equal((await send(`${path}/99`, 'GET', undefined, reader)).status, 404);
  assert.equal((await send(`${path}/${id}`, 'PUT', {}, writer)).status, 405);
  assert.equal((await send(`${path}?state=open`, 'GET', undefined, reader)).status, 400);
});

test('backups carry decisions and their history; an older backup leaves them; an older database gains them', () => withDb(({ db, file, decisions }) => {
  const older = decisions.propose(WEEKENDS, agent).decision.id;
  decisions.answer(older, { answer: 'holds' }, click);
  const newer = decisions.propose({ ...FRIDAYS, replaces: older }, agent).decision.id;
  decisions.answer(newer, { answer: 'holds' }, click);
  const stored = decisions.list();
  const backup = createBackupService(db);
  const exported = backup.export();
  decisions.propose({ ...WEEKENDS, words: 'Added after the backup' }, agent);
  backup.restore(exported);
  assert.deepEqual(decisions.list(), stored, 'an older decision that names a newer one is restored too');
  const without = structuredClone(exported);
  delete without.standingDecisions; delete without.standingDecisionChanges;
  backup.restore(without);
  assert.deepEqual(decisions.list(), stored);
  db.close();

  const raw = new DatabaseSync(file);
  raw.exec('DROP TABLE standing_decision_changes; DROP TABLE standing_decisions;');
  raw.close();
  const reopened = openDatabase(file);
  try {
    const fresh = createStandingDecisionService(reopened);
    assert.deepEqual([fresh.list(), fresh.lastChange()], [[], 0]);
    assert.equal(fresh.propose(WEEKENDS, agent).created, true);
  } finally { reopened.close(); }
}));

test('PostgreSQL stores decisions, their links and their history', { skip: !process.env.TEST_DATABASE_URL }, () => {
  const db = openDatabase(undefined, { client: 'postgres', connectionString: process.env.TEST_DATABASE_URL });
  try {
    const decisions = createStandingDecisionService(db);
    const words = (text) => `${text} ${Date.now()}`;
    const older = decisions.propose({ ...WEEKENDS, words: words('Not on a weekend.') }, agent).decision;
    assert.equal(decisions.propose({ ...WEEKENDS, words: older.words }, agent).changed, false);
    decisions.answer(older.id, chat('holds', 'Yes.', fromNow(1)), agent);
    const newer = decisions.propose({ ...FRIDAYS, words: words('Friday too.'), replaces: older.id }, agent).decision;
    decisions.answer(newer.id, { answer: 'holds', version: newer.version }, click);
    assert.deepEqual([decisions.get(older.id).state, decisions.get(older.id).replacedBy], ['replaced', newer.id]);
    const backup = createBackupService(db);
    const stored = decisions.list();
    backup.restore(backup.export());
    assert.deepEqual(decisions.list(), stored);
    decisions.undo(newer.id, {}, click);
    assert.deepEqual(changes(decisions.get(older.id)).map(([kind]) => kind), ['proposed', 'answered', 'replaced', 'undone']);
    assert.ok(createActivityService(db).list({}).items.some((item) => item.type === 'standing_decision.answered' && item.decisionId === newer.id));
    db.exec(`DELETE FROM standing_decisions WHERE id IN (${older.id}, ${newer.id})`);
  } finally { db.close(); }
});

// The page, rendered from what the service returns.
const headings = (nodes) => nodes.flatMap((node) => findAll(node, (item) => item.attributes?.class === 'sd-heading').map(textOf));
const buttons = (node) => findAll(node, (item) => item.tag === 'button').map(textOf);

test('the page shows what waits, then what holds by topic, then the rest folded; a search unfolds it', () => withDb(({ decisions }) => {
  const doc = fakeDocument();
  const render = (options) => decisionList(doc, decisions.list(), options);
  assert.deepEqual(render({ canAnswer: true }).map(textOf), ['Nothing is waiting for you.']);

  const add = (fields, ...answers) => {
    const { id } = decisions.propose({ ...WEEKENDS, words: fields.reading, topic: '', ...fields }, agent).decision;
    for (const answer of answers) decisions.answer(id, { answer }, click);
    return id;
  };
  add({ reading: 'Waiting one' });
  add({ reading: 'Loose' }, 'holds');
  const older = add({ reading: 'Old rule', topic: 'Releases' }, 'holds');
  add({ reading: 'Reviews first', topic: 'Code' }, 'holds');
  add({ reading: 'New rule', topic: 'Releases', replaces: older }, 'holds');
  add({ reading: 'Off' }, 'not_quite');
  add({ reading: 'Maybe a mascot' }, 'thought');
  add({ reading: 'Past rule' }, 'holds', 'no_longer_holds');
  const page = render({ canAnswer: true });
  assert.deepEqual(headings(page), ['Waiting for you (1)', 'Holds (3)', 'Not quite: back with the agent (1)', 'Thoughts (1)', 'Earlier (2)']);
  assert.deepEqual(findAll(page[1], (node) => node.attributes?.class === 'sd-group').map(textOf), ['Code', 'Releases', 'No topic']);
  assert.ok(page.slice(2).every((node) => node.tag === 'details' && node.attributes.open === undefined));
  assert.match(textOf(page[4]), /Replaced by “New rule”/);

  const found = render({ search: 'MASCOT' });
  assert.deepEqual([headings(found), found[0].attributes.open], [['Thoughts (1)'], '']);
  assert.deepEqual(render({ search: 'zebra' }).map(textOf), ['No decision has these words.']);
  assert.deepEqual(render({ canAnswer: false }).flatMap(buttons), [], 'a read-only user sees everything and no buttons');
}));

test('a waiting card shows the reading, the exact words, the question and the older one beside it; rows say who confirmed', () => withDb(({ decisions }) => {
  const doc = fakeDocument();
  const context = () => ({ canAnswer: true, byId: new Map(decisions.list().map((item) => [item.id, item])) });
  const older = decisions.propose(WEEKENDS, agent).decision.id;
  const waiting = waitingCard(doc, decisions.get(older), context());
  assert.equal(textOf(waiting), `No deploys on weekendsReleases${WEEKENDS.words}Answering Shall I deploy on Saturday?sam, Jan 5, 2026HoldsNot quiteJust a thought`);

  decisions.answer(older, chat('holds', 'Yes, keep that.', fromNow(1)), agent);
  const row = answeredRow(doc, decisions.get(older), context());
  assert.match(textOf(row), /Confirmed in chat, \w+ \d+, \d{4}, \d+:\d\d\s[AP]M: “Yes, keep that\.” \(recorded by notes agent\)/);
  assert.deepEqual(buttons(row), ['No longer holds']);

  const newer = decisions.propose({ ...FRIDAYS, replaces: older }, agent).decision.id;
  const rival = decisions.propose({ ...FRIDAYS, words: 'Any day.', replaces: older }, agent).decision.id;
  assert.match(textOf(waitingCard(doc, decisions.get(newer), context())), /Would replace this oneNo deploys on weekends/);
  decisions.answer(newer, { answer: 'holds' }, click);
  assert.match(textOf(waitingCard(doc, decisions.get(rival), context())), /The older one is already replaced/);
  assert.match(textOf(answeredRow(doc, decisions.get(newer), context())), /Confirmed by sam, /);

  decisions.answer(rival, { answer: 'not_quite', note: 'Not any day.' }, click);
  const back = answeredRow(doc, decisions.get(rival), context());
  assert.match(textOf(back), /Not quite by sam, .*: “Not any day\.”/);
  assert.deepEqual(buttons(back), ['Undo'], 'a slip can still be taken back later');
  assert.deepEqual(buttons(noteForm(doc, rival)), ['Send back', 'Cancel']);
}));

test('the page is linked from the menu, its files keep to the page rules, and the MCP tool names the same states', async () => {
  assert.match(await readFile('public/index.html', 'utf8'), /href="\/standing-decisions.html".*id="decisions-waiting" hidden/);
  for (const file of ['standing-decisions.js', 'standing-decisions-view.js', 'standing-decisions.css', 'shared/standing-decisions.js']) assert.doesNotMatch(await readFile(`public/${file}`, 'utf8'), /\.innerHTML|https:\/\/[a-z]/i, file);
  assert.doesNotMatch(await readFile('public/standing-decisions.html', 'utf8'), /style=/);
  const { tools } = await import('../mcp/tools.mjs');
  assert.deepEqual(tools.find((tool) => tool.name === 'list_standing_decisions').inputSchema.properties.state.enum, [...DECISION_STATES]);
});

// A minimal document: enough DOM to render into; innerHTML throws so any use of it fails the test.
function fakeDocument() {
  return {
    createElement(tag) {
      const node = { tag, attributes: {}, children: [] };
      Object.defineProperty(node, 'innerHTML', { set: () => { throw new Error('innerHTML must not be used'); } });
      node.setAttribute = (name, value) => { node.attributes[name] = String(value); };
      node.appendChild = (child) => { node.children.push(child); return child; };
      return node;
    },
    createTextNode: (text) => ({ tag: '#text', text: String(text), children: [] }),
  };
}
const textOf = (node) => (node.tag === '#text' ? node.text : node.children.map(textOf).join(''));
const findAll = (node, match) => [...(match(node) ? [node] : []), ...node.children.flatMap((child) => findAll(child, match))];
