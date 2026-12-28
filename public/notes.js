import { $, requestJson, setUnsavedChanges } from './browser-utils.js';
import { renderMarkdown } from './markdown.js';
import { searchNotes } from './note-search.js';

const form = $('#editor');
const title = $('#title');
const body = $('#body');
const memory = $('#memory');
const search = $('#search');
const preview = $('#preview');
const rendered = $('#rendered');
const status = $('#status');
const remove = $('#delete');
const save = $('#save');
const error = $('#error');
const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
let notes = [];
let ownerHeaders;
let selected = null;
let busy = false;

function dirty() {
  return memory.checked !== (selected?.agentMemory ?? false)
    || title.value !== (selected?.title ?? '') || body.value !== (selected?.body ?? '');
}

function renderList() {
  const matches = searchNotes(notes, search.value);
  $('#count').textContent = matches.length ? `${matches.length} note${matches.length === 1 ? '' : 's'}`
    : notes.length ? 'No matching notes' : 'Your saved notes will appear here.';
  $('#results').replaceChildren(...matches.map(({ note, excerpt }) => {
    const button = document.createElement('button');
    button.type = 'button';
    const heading = document.createElement('strong');
    heading.textContent = note.title;
    const snippet = document.createElement('span');
    snippet.textContent = excerpt;
    const edited = document.createElement('small');
    edited.textContent = date.format(new Date(note.updatedAt)) + (note.agentMemory ? ' · Agent memory' : '');
    button.append(heading, snippet, edited);
    if (note.id === selected?.id) button.setAttribute('aria-current', 'true');
    button.addEventListener('click', () => {
      if (note.id !== selected?.id && canSwitch()) openNote(note);
    });
    return button;
  }));
}

function setPreview(show) {
  if (show) {
    const { fragment } = renderMarkdown(body.value);
    // Keep heading IDs separate from the editor controls.
    for (const heading of fragment.querySelectorAll('[id]')) heading.id = 'section-' + heading.id;
    for (const link of fragment.querySelectorAll('a[href^="#"]')) link.hash = '#section-' + link.hash.slice(1);
    rendered.replaceChildren(fragment);
    if (!body.value.trim()) rendered.textContent = 'Nothing to preview yet.';
  } else rendered.replaceChildren();
  body.hidden = show;
  rendered.hidden = !show;
  preview.textContent = show ? 'Edit' : 'Preview';
  preview.setAttribute('aria-pressed', String(show));
}

function openNote(note) {
  selected = note;
  memory.checked = note?.agentMemory ?? false;
  title.value = note?.title ?? '';
  body.value = note?.body ?? '';
  error.textContent = '';
  setUnsavedChanges(false);
  status.textContent = note ? 'Saved' : 'New note';
  remove.hidden = !note;
  save.disabled = true;
  setPreview(false);
  renderList();
}

function canSwitch() {
  return !busy && (!dirty() || window.confirm('Discard your unsaved changes?'));
}

async function change(action) {
  if (busy) return;
  busy = true;
  error.textContent = '';
  $('#workspace').inert = true;
  try {
    await action();
  } catch (cause) {
    error.textContent = cause.message;
  } finally {
    $('#workspace').inert = false;
    busy = false;
  }
}

$('#new').addEventListener('click', () => {
  if (!canSwitch()) return;
  search.value = '';
  openNote(null);
  title.focus();
});
search.addEventListener('input', renderList);
preview.addEventListener('click', () => setPreview(rendered.hidden));
form.addEventListener('input', () => {
  save.disabled = !dirty();
  setUnsavedChanges(!save.disabled);
  status.textContent = dirty() ? 'Unsaved' : selected ? 'Saved' : 'New note';
});
form.addEventListener('submit', (event) => {
  event.preventDefault();
  if (!dirty()) return;
  const focused = document.activeElement;
  void change(async () => {
    const note = await requestJson(selected ? `/api/notes/${selected.id}` : '/api/notes', {
      method: selected ? 'PUT' : 'POST',
      headers: { ...ownerHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ title: title.value, body: body.value, agentMemory: memory.checked }),
    });
    notes = [note, ...notes.filter((item) => item.id !== note.id)];
    if (!searchNotes([note], search.value).length) search.value = '';
    openNote(note);
  }).then(() => focused.focus());
});
remove.addEventListener('click', () => {
  if (!selected || !window.confirm(`Permanently delete “${selected.title}”?`)) return;
  void change(async () => {
    await requestJson(`/api/notes/${selected.id}`, { method: 'DELETE', headers: ownerHeaders });
    notes = notes.filter((note) => note.id !== selected.id);
    openNote(searchNotes(notes, search.value)[0]?.note ?? null);
  });
});
window.addEventListener('keydown', (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
    event.preventDefault();
    if (!busy && dirty()) form.requestSubmit();
  }
});
window.addEventListener('beforeunload', (event) => {
  if (dirty()) event.preventDefault();
});
window.addEventListener('pageshow', (event) => {
  if (event.persisted) location.reload();
});

await change(async () => {
  const user = await requestJson('/api/auth/me');
  ownerHeaders = { 'x-notes-owner': String(user.id) };
  notes = await requestJson('/api/notes', { headers: ownerHeaders });
  openNote(notes[0] ?? null);
  $('#workspace').hidden = false;
});

if (ownerHeaders && !$('#workspace').hidden) document.addEventListener('visibilitychange', async () => {
  if (document.hidden) {
    $('#workspace').hidden = true;
    return;
  }
  try {
    const user = await requestJson('/api/auth/me');
    if (String(user.id) !== ownerHeaders['x-notes-owner']) {
      error.textContent = 'Account changed. Reload your notes.';
      return;
    }
    $('#workspace').hidden = document.hidden;
  } catch (cause) {
    error.textContent = cause.message;
  }
});
