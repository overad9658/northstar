import { requestJson } from './browser-utils.js';
import { liveUpdates } from './live-updates.js';
import { STATE_LABELS } from './shared/standing-decisions.js';
import { decisionList, noteForm } from './standing-decisions-view.js';

const list = document.getElementById('decisions');
const search = document.getElementById('decisions-search');
const notice = document.getElementById('decisions-notice');
let decisions; // undefined until the first load
let canAnswer = false;
let sending = false;

function render() {
  if (!decisions) return;
  const open = new Set([...list.querySelectorAll('details[open]')].map((node) => node.dataset.key));
  list.replaceChildren(...decisionList(document, decisions, { search: search.value, canAnswer }));
  for (const node of list.querySelectorAll('details')) if (open.has(node.dataset.key)) node.open = true;
  list.setAttribute('aria-busy', 'false');
}

async function refresh() {
  try {
    ({ decisions } = await requestJson('/api/standing-decisions', { credentials: 'same-origin', cache: 'no-store' }, 'The decisions could not load.'));
    render();
  } catch (error) { notice.replaceChildren(error.message); }
}

// Sends an answer or an undo, then says at the bottom what happened: the new state with an Undo, or why
// nothing changed. Naming the version on screen keeps it from overwriting an answer someone gave first.
async function send(id, action, body = {}) {
  if (sending) return;
  sending = true;
  try {
    const { version } = decisions.find((item) => item.id === id);
    const { decision } = await requestJson(`/api/standing-decisions/${id}/${action}`, {
      method: 'PUT', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version, ...body }),
    }, 'The answer could not be saved.');
    await refresh();
    notice.replaceChildren(`${STATE_LABELS[decision.state]}: ${decision.reading}`);
    if (action === 'answer') {
      const undo = document.createElement('button');
      undo.type = 'button';
      undo.textContent = 'Undo';
      undo.addEventListener('click', () => send(id, 'undo', { version: decision.version }));
      notice.append(undo);
    }
  } catch (error) {
    if (!list.querySelector('.sd-note')) await refresh(); // an open note stays, with what was typed
    notice.replaceChildren(error.message);
  } finally { sending = false; }
  notice.focus();
}

list.addEventListener('click', ({ target }) => {
  const id = Number(target.dataset.id);
  if (target.matches('[data-cancel]')) refresh();
  else if (target.matches('[data-undo]')) send(id, 'undo');
  else if (target.matches('[data-answer="not_quite"]')) {
    const form = noteForm(document, id);
    target.parentElement.replaceWith(form);
    form.elements.note.focus();
  } else if (target.matches('[data-answer]')) send(id, 'answer', { answer: target.dataset.answer });
});
list.addEventListener('submit', (event) => {
  event.preventDefault();
  send(Number(event.target.dataset.id), 'answer', { answer: 'not_quite', note: event.target.elements.note.value });
});
// A search starts from the folded list, so what it unfolded does not stay open afterwards.
search.addEventListener('input', () => { list.replaceChildren(); render(); });

try {
  canAnswer = (await requestJson('/api/auth/me')).role !== 'read_only';
  await refresh();
} catch (error) { notice.replaceChildren(error.message); }
liveUpdates(['standing_decisions'], refresh, { busy: () => sending || Boolean(list.querySelector('.sd-note')) });
