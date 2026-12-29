// Decisions page rendering. Pure DOM building from the /api/standing-decisions payload (no innerHTML),
// so the tests can render into a minimal fake document. docs/standing-decisions-page.md explains the layout.
import { el } from './progress-view.js';
import { ANSWERS, matchesWords, STATE_LABELS } from './shared/standing-decisions.js';

const NO_TOPIC = 'No topic';
const ANSWER_LABELS = { ...STATE_LABELS, holds: 'Confirmed', replaced: 'Confirmed' };
// The reader's own day: the one they remember saying it on.
const day = (at) => new Date(at).toLocaleDateString('en', { day: 'numeric', month: 'short', year: 'numeric' });
const dayAndTime = (at) => `${day(at)}, ${new Date(at).toLocaleTimeString('en', { hour: 'numeric', minute: '2-digit' })}`;
const inQuotes = (text) => `“${text}”`;

// "Confirmed by sam, Jan 5, 2030", or for an answer an agent passed on from chat, its exact words.
export function answerText({ state, answer }) {
  if (!answer) return null;
  const { actor, at, answeredAt, quote, note } = answer;
  if (quote) return `${ANSWER_LABELS[state]} in chat, ${dayAndTime(answeredAt)}: ${inQuotes(quote)}${actor ? ` (recorded by ${actor})` : ''}`;
  return `${ANSWER_LABELS[state]}${actor ? ` by ${actor}` : ''}, ${day(at)}${note ? `: ${inQuotes(note)}` : ''}`;
}

const saidLine = (doc, item) => el(doc, 'p', { class: 'sd-said', title: `Source: ${item.sourceSession}, ${item.sourceMessage}` }, `${item.saidBy}, ${day(item.saidAt)}`);
const quote = (doc, item) => el(doc, 'blockquote', { class: 'sd-words' }, item.words);

// The older decision, beside the one that would replace it.
function olderOne(doc, older) {
  const label = { holds: 'Would replace this one', replaced: 'The older one is already replaced' }[older.state] ?? `The older one: ${STATE_LABELS[older.state]}`;
  return el(doc, 'div', { class: 'sd-older' }, el(doc, 'p', { class: 'sd-label' }, label), el(doc, 'p', { class: 'sd-older-reading' }, older.reading), quote(doc, older), saidLine(doc, older));
}

// The answers this state takes. Where there are none, the last answer can still be taken back.
function answerButtons(doc, item) {
  const button = (label, action, look = 'secondary') => el(doc, 'button', { class: `button ${look}`, type: 'button', 'data-id': item.id, ...action }, label);
  if (ANSWERS[item.state]) return ANSWERS[item.state].map((answer) => button(STATE_LABELS[answer], { 'data-answer': answer }, answer === 'holds' ? 'primary' : 'secondary'));
  return item.history.at(-1)?.kind === 'answered' ? [button('Undo', { 'data-undo': '' })] : [];
}

function body(doc, item, { byId, canAnswer }) {
  const older = item.state === 'waiting' && byId.get(item.replaces);
  const newer = byId.get(item.replacedBy);
  const buttons = canAnswer ? answerButtons(doc, item) : [];
  return [
    el(doc, 'div', { class: `sd-body${older ? ' has-older' : ''}` },
      el(doc, 'div', { class: 'sd-main' },
        quote(doc, item),
        item.question ? el(doc, 'p', { class: 'sd-question' }, el(doc, 'span', { class: 'sd-label' }, 'Answering '), item.question) : null,
        saidLine(doc, item)),
      older ? olderOne(doc, older) : null),
    newer ? el(doc, 'p', { class: 'sd-answer' }, `Replaced by ${inQuotes(newer.reading)}`) : null,
    item.answer ? el(doc, 'p', { class: 'sd-answer' }, answerText(item)) : null,
    buttons.length ? el(doc, 'div', { class: 'sd-actions' }, ...buttons) : null,
  ];
}

// A waiting decision is open, with its buttons. An answered one is a line that opens.
export function waitingCard(doc, item, context) {
  return el(doc, 'li', { class: 'sd-card', 'data-decision': item.id },
    el(doc, 'div', { class: 'sd-head' }, el(doc, 'h3', { class: 'sd-reading' }, item.reading), item.topic ? el(doc, 'span', { class: 'sd-topic' }, item.topic) : null),
    ...body(doc, item, context));
}
export function answeredRow(doc, item, context) {
  return el(doc, 'li', { class: 'sd-row', 'data-decision': item.id }, el(doc, 'details', { 'data-key': item.id },
    el(doc, 'summary', {}, el(doc, 'span', { class: 'sd-reading' }, item.reading), el(doc, 'span', { class: 'sd-when' }, day(item.answer?.answeredAt ?? item.answer?.at ?? item.saidAt))),
    ...body(doc, item, context)));
}

const byTopic = (items) => [...Map.groupBy(items, (item) => item.topic || NO_TOPIC)]
  .sort(([a], [b]) => (a === NO_TOPIC) - (b === NO_TOPIC) || a.localeCompare(b));

// The whole list: what waits, then what holds by topic, then the folded rest. A search keeps the
// decisions with those words and unfolds the rest, so nothing it found stays hidden.
export function decisionList(doc, decisions, { search = '', canAnswer = false } = {}) {
  const context = { byId: new Map(decisions.map((item) => [item.id, item])), canAnswer };
  const found = decisions.filter((item) => matchesWords(item, search));
  const searching = Boolean(search.trim());
  const inState = (...states) => found.filter((item) => states.includes(item.state)).reverse();
  const waiting = inState('waiting');
  const holds = inState('holds');
  const rows = (items) => el(doc, 'ul', { class: 'sd-rows' }, ...items.map((item) => answeredRow(doc, item, context)));
  const section = (title, items, ...children) => el(doc, 'section', { class: 'sd-section' }, el(doc, 'h2', { class: 'sd-heading' }, `${title}${items.length ? ` (${items.length})` : ''}`), ...children);
  const folded = (title, items) => (items.length ? el(doc, 'details', { class: 'sd-section sd-folded', 'data-key': title, open: searching && '' },
    el(doc, 'summary', { class: 'sd-heading' }, `${title} (${items.length})`), rows(items)) : null);
  if (searching && !found.length) return [el(doc, 'p', { class: 'sd-empty' }, 'No decision has these words.')];
  return [
    waiting.length ? section(STATE_LABELS.waiting, waiting, el(doc, 'ul', { class: 'sd-cards' }, ...waiting.map((item) => waitingCard(doc, item, context))))
      : searching ? null : el(doc, 'p', { class: 'sd-empty' }, 'Nothing is waiting for you.'),
    holds.length ? section(STATE_LABELS.holds, holds, ...byTopic(holds).flatMap(([topic, items]) => [el(doc, 'h3', { class: 'sd-group' }, topic), rows(items)])) : null,
    folded('Not quite: back with the agent', inState('not_quite')),
    folded('Thoughts', inState('thought')),
    folded('Earlier', inState('no_longer_holds', 'replaced')),
  ].filter(Boolean);
}

// "Not quite" may say what is off. It takes the place of the buttons until it is sent or cancelled.
export function noteForm(doc, id) {
  return el(doc, 'form', { class: 'sd-note', 'data-id': id },
    el(doc, 'textarea', { name: 'note', rows: 2, maxlength: 1000, placeholder: 'What is off? You can leave this empty.', 'aria-label': 'What is off (optional)' }),
    el(doc, 'button', { class: 'button primary', type: 'submit' }, 'Send back'),
    el(doc, 'button', { class: 'button secondary', type: 'button', 'data-cancel': '' }, 'Cancel'));
}
