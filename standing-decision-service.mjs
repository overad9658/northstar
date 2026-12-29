// Standing decisions: what a person decided, in their exact words. An agent proposes one, with its own
// one-line reading of it, and nothing counts until the person answers. (A card's `decision`, which picks
// one of that card's options, is something else.) Whoever calls, these four rules hold:
//   1. The words, the question, who said it, when, and the source never change after saving.
//   2. The agent's part (reading, topic, replaces) changes only while it waits or came back as not quite.
//   3. A signed-in person answers with a click. An API token only records an answer given in chat, with
//      the person's exact words and a time later than the last change to the decision.
//   4. Every change is logged in standing_decision_changes: who, when, from what to what.
import { transaction } from './database.mjs';
import { ANSWERS, DECISION_STATES, matchesWords, STATE_LABELS } from './public/shared/standing-decisions.js';

export class StandingDecisionError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const fail = (status, message) => { throw new StandingDecisionError(status, message); };

const TEXT_LIMITS = { words: 4000, question: 2000, saidBy: 80, sourceSession: 200, sourceMessage: 200, reading: 200, topic: 60, note: 1000, quote: 2000 };
const MANY_LINES = ['words', 'question', 'note', 'quote'];
const FIXED_FIELDS = ['words', 'question', 'saidBy', 'saidAt', 'sourceSession', 'sourceMessage'];
const AGENT_FIELDS = ['reading', 'topic', 'replaces'];
const OPTIONAL_FIELDS = ['question', 'topic', 'replaces', 'note'];
const ANSWER_VALUES = Object.values(ANSWERS).flat();

const isoTimestamp = (value) => (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(String(value)) ? `${String(value).replace(' ', 'T')}.000Z` : value);

function text(value, field) {
  if (typeof value !== 'string') fail(400, `${field} must be text.`);
  const result = value.trim();
  if (!result && !OPTIONAL_FIELDS.includes(field)) fail(400, `${field} must not be empty.`);
  if (result.length > TEXT_LIMITS[field]) fail(400, `${field} must be at most ${TEXT_LIMITS[field]} characters.`);
  if (/[\r\n]/.test(result) && !MANY_LINES.includes(field)) fail(400, `${field} must be one line.`);
  return result;
}

// A past moment, stored in UTC. The time zone is required: without it nobody knows which moment it was.
function moment(value, field) {
  const [, day] = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.exec(typeof value === 'string' ? value : '') ?? [];
  const time = Date.parse(value);
  // Date.parse turns February 30 into March 2, so the day must come back as it was given.
  if (!day || Number.isNaN(time) || new Date(day).toISOString().slice(0, 10) !== day) fail(400, `${field} must be an ISO 8601 date and time with its time zone, such as 2026-01-05T10:00:00Z.`);
  if (time > Date.now() + 60_000) fail(400, `${field} is in the future.`);
  return new Date(time).toISOString();
}

function wholeNumber(value, field) {
  if (!Number.isSafeInteger(value) || value < 1) fail(400, `${field} must be a whole number from 1.`);
  return value;
}

// The fields a call gave, checked; a field left out stays out.
function parse(input, allowed) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) fail(400, 'Send an object.');
  const given = Object.entries(input).filter(([, value]) => value !== undefined);
  return Object.fromEntries(given.map(([field, value]) => {
    if (!allowed.includes(field)) fail(400, `${field} is not a field here. Fields: ${allowed.join(', ')}.`);
    if (field === 'saidAt' || field === 'answeredAt') return [field, moment(value, field)];
    if (field === 'replaces' && value === null) return [field, null];
    if (field in TEXT_LIMITS) return [field, text(value, field)];
    if (field === 'answer' && !ANSWER_VALUES.includes(value)) fail(400, `answer must be one of ${ANSWER_VALUES.join(', ')}.`);
    return [field, field === 'answer' ? value : wholeNumber(value, field)];
  }));
}

export function createStandingDecisionService(db) {
  // Every decision with its history, oldest first. There are a few hundred at most, so one read serves
  // every call. `answer` is the answer behind the current state. `version` is the last change to the
  // decision or to the one it would replace: an answer that names it was given to what is stored now.
  function load() {
    const histories = new Map();
    for (const { decisionId, detail, at, ...change } of db.prepare('SELECT id, decision_id AS decisionId, kind, detail, actor, changed_at AS at FROM standing_decision_changes ORDER BY id').all()) {
      if (!histories.has(decisionId)) histories.set(decisionId, []);
      histories.get(decisionId).push({ ...change, at: isoTimestamp(at), ...JSON.parse(detail) });
    }
    const lastChange = (id) => histories.get(id)?.at(-1).id ?? 0;
    return db.prepare(`SELECT id, state, words, question, said_by AS saidBy, said_at AS saidAt, source_session AS sourceSession, source_message AS sourceMessage,
      reading, topic, replaces_id AS replaces, replaced_by_id AS replacedBy FROM standing_decisions ORDER BY id`).all().map((row) => {
      const history = histories.get(row.id) ?? [];
      const answered = row.state === 'replaced' ? 'holds' : row.state;
      return {
        ...row, version: Math.max(lastChange(row.id), lastChange(row.replaces)),
        answer: history.findLast((change) => change.kind === 'answered' && change.to === answered) ?? null, history,
      };
    });
  }
  const find = (id) => load().find((item) => item.id === id) ?? fail(404, `There is no decision #${id}.`);
  const log = (id, kind, detail, actor) => db.prepare('INSERT INTO standing_decision_changes (decision_id, kind, detail, actor) VALUES (?, ?, ?, ?)')
    .run(id, kind, JSON.stringify(detail), String(actor || '').slice(0, 80));
  const setState = (id, state, replacedBy = null) => db.prepare('UPDATE standing_decisions SET state = ?, replaced_by_id = ? WHERE id = ?').run(state, replacedBy, id);
  const write = (callback) => transaction(db, callback, { lockKey: 'standing_decisions' });

  // Only a decision that holds can be replaced.
  function checkReplaces(id) {
    if (!id) return;
    const older = find(id);
    if (older.replacedBy) fail(409, `Decision #${id} is already replaced by #${older.replacedBy}.`);
    if (older.state !== 'holds') fail(409, `Decision #${id} does not hold (${STATE_LABELS[older.state]}), so there is nothing to replace.`);
  }

  function checkVersion(item, version) {
    if (version !== undefined && version !== item.version) fail(409, 'This changed after you read it. Read it again, then answer.');
  }

  return {
    get: (id) => find(wholeNumber(id, 'id')),
    // The last change to any decision; it moves whenever anything here does.
    lastChange: () => db.prepare('SELECT MAX(id) AS id FROM standing_decision_changes').get().id ?? 0,
    list({ state, topic, words } = {}) {
      if (state !== undefined && !DECISION_STATES.includes(state)) fail(400, `state must be one of ${DECISION_STATES.join(', ')}.`);
      const sameTopic = (item) => item.topic.toLocaleLowerCase() === topic.trim().toLocaleLowerCase();
      return load().filter((item) => (state === undefined || item.state === state) && (topic === undefined || sameTopic(item)) && matchesWords(item, words));
    },
    // Saves a new decision, or a better reading of a stored one. It is the same decision when the id
    // matches, or else the words and the moment they were said. Repeating a call changes nothing.
    propose(input, { actor = '' } = {}) {
      const { id, ...given } = parse(input, ['id', ...FIXED_FIELDS, ...AGENT_FIELDS]);
      return write(() => {
        const current = id === undefined ? load().find((item) => item.words === given.words && item.saidAt === given.saidAt) : find(id);
        if (!current) {
          const missing = [...FIXED_FIELDS, ...AGENT_FIELDS].find((field) => given[field] === undefined && !OPTIONAL_FIELDS.includes(field));
          if (missing) fail(400, `${missing} is required.`);
          checkReplaces(given.replaces);
          const next = { question: '', topic: '', replaces: null, ...given };
          const newId = Number(db.prepare('INSERT INTO standing_decisions (words, question, said_by, said_at, source_session, source_message, reading, topic, replaces_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
            .run(...FIXED_FIELDS.map((field) => next[field]), ...AGENT_FIELDS.map((field) => next[field])).lastInsertRowid);
          log(newId, 'proposed', { from: null, to: 'waiting', fields: Object.fromEntries(AGENT_FIELDS.map((field) => [field, { from: null, to: next[field] }])) }, actor);
          return { created: true, changed: true, decision: find(newId) };
        }
        const differs = (field) => given[field] !== undefined && given[field] !== current[field];
        const fixed = FIXED_FIELDS.find(differs);
        if (fixed) fail(409, `${fixed} never changes after saving. Decision #${current.id} keeps the one it has.`);
        const changed = AGENT_FIELDS.filter(differs);
        if (!changed.length) return { created: false, changed: false, decision: current };
        if (!['waiting', 'not_quite'].includes(current.state)) fail(409, `Decision #${current.id} is answered (${STATE_LABELS[current.state]}), so its ${changed[0]} can no longer change.`);
        if (changed.includes('replaces')) checkReplaces(given.replaces);
        const next = { ...current, ...given };
        db.prepare("UPDATE standing_decisions SET state = 'waiting', reading = ?, topic = ?, replaces_id = ? WHERE id = ?").run(next.reading, next.topic, next.replaces, current.id);
        log(current.id, 'updated', { from: current.state, to: 'waiting', fields: Object.fromEntries(changed.map((field) => [field, { from: current[field], to: next[field] }])) }, actor);
        return { created: false, changed: true, decision: find(current.id) };
      });
    },
    // Records the person's answer. person: true for a signed-in person's click, which may carry a note;
    // false for an API token, which must bring the exact answer (quote) and when it was given (answeredAt).
    answer(id, input, { actor = '', person = false } = {}) {
      if (!person && !(input?.quote && input?.answeredAt)) fail(403, 'An API token cannot answer for a person. To record an answer given in chat, send quote (their exact words) and answeredAt (when they gave it).');
      const { answer, version, ...said } = parse(input, ['answer', 'version', ...(person ? ['note'] : ['quote', 'answeredAt'])]);
      if (!answer) fail(400, 'answer is required.');
      return write(() => {
        const item = find(wholeNumber(id, 'id'));
        if (!ANSWERS[item.state]?.includes(answer)) {
          fail(409, item.state === 'waiting' ? `Decision #${id} is still waiting: answer ${ANSWERS.waiting.join(', ')}.`
            : `Already answered: ${STATE_LABELS[item.state]}${item.answer?.actor ? `, by ${item.answer.actor}` : ''}. Nothing changed.`);
        }
        checkVersion(item, version);
        // A quoted answer was given to what is stored now, so it is later than the last change, whatever that was.
        const last = item.history.at(-1);
        const changedAt = last.answeredAt ?? last.at;
        if (!person && said.answeredAt <= changedAt) fail(409, `answeredAt must be later than the last change to decision #${id} (${last.kind}, ${changedAt}). Save first, then ask.`);
        setState(item.id, answer);
        log(item.id, 'answered', { from: item.state, to: answer, ...said }, actor);
        const older = answer === 'holds' && item.replaces ? find(item.replaces) : null;
        // The first one confirmed replaces the older decision; a later one leaves it as it is.
        if (older?.state === 'holds') {
          setState(older.id, 'replaced', item.id);
          log(older.id, 'replaced', { from: 'holds', to: 'replaced', by: item.id }, actor);
        }
        return { decision: find(item.id) };
      });
    },
    // Takes back the last answer; a decision it replaced holds again.
    undo(id, input, { actor = '' } = {}) {
      const { version } = parse(input, ['version']);
      return write(() => {
        const item = find(wholeNumber(id, 'id'));
        const last = item.history.at(-1);
        checkVersion(item, version);
        if (last?.kind !== 'answered') fail(409, `Decision #${id} has no answer to undo.`);
        setState(item.id, last.from);
        log(item.id, 'undone', { from: last.to, to: last.from }, actor);
        const older = last.to === 'holds' ? load().find((other) => other.replacedBy === item.id) : null;
        if (older) {
          setState(older.id, 'holds');
          log(older.id, 'undone', { from: 'replaced', to: 'holds' }, actor);
        }
        return { decision: find(item.id) };
      });
    },
  };
}
