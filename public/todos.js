import { $, requestJson } from './browser-utils.js';
import { taskSections } from './todo-model.js';

const form = $('#add-todo');
const doneList = $('#done-list');
const list = $('#todo-list');
const error = $('#todo-error');
let tasks = [];

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function button(text, className = 'button secondary') {
  const node = element('button', className, text);
  node.type = 'button';
  return node;
}
function field(caption, input, className = '') {
  const label = element('label', `field ${className}`);
  label.append(element('span', '', caption), input);
  return label;
}
async function change(controls, action) {
  error.textContent = '';
  controls.forEach((control) => { control.disabled = true; });
  try {
    await action();
    await load();
  } catch (cause) {
    error.textContent = cause.message;
  } finally {
    controls.forEach((control) => { control.disabled = false; });
  }
}
const update = (task, input) => requestJson(`/api/todos/${task.id}`, {
  method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
});

function editTask(row, task) {
  const editor = element('form', 'todo-edit');
  const label = element('label', 'field');
  const input = element('input');
  input.value = task.title;
  input.required = true;
  input.maxLength = 200;
  label.append(element('span', '', 'Task title'), input);
  const priority = element('select');
  for (const value of ['low', 'medium', 'high']) {
    const option = element('option', '', value[0].toUpperCase() + value.slice(1));
    option.value = value;
    priority.append(option);
  }
  priority.value = task.priority;
  const notes = element('textarea');
  notes.value = task.notes;
  notes.maxLength = 4000;
  notes.rows = 4;
  const save = button('Save', 'button primary');
  save.type = 'submit';
  const cancel = button('Cancel');
  cancel.addEventListener('click', render);
  editor.append(label, field('Priority', priority), field('Notes (optional)', notes, 'todo-notes-field'), save, cancel);
  editor.addEventListener('submit', (event) => {
    event.preventDefault();
    void change([input, priority, notes, save, cancel], () => update(task, { title: input.value, priority: priority.value, notes: notes.value }));
  });
  row.replaceChildren(editor);
  input.focus();
  input.select();
}

async function moveTask(task, target, placement) {
  const controls = [...list.querySelectorAll('button:enabled, input:enabled')];
  await change(controls, () => update(task, { relativeTo: target.dataset.id, placement }));
  [...list.children].find((item) => item.dataset.id === task.id)?.focus();
}

function dragHandle(task, row) {
  const handle = element('span', 'todo-grip', '⠿');
  handle.title = 'Drag to reorder within this priority';
  handle.setAttribute('aria-hidden', 'true');
  handle.addEventListener('pointerdown', (event) => {
    if (!event.isPrimary || event.button !== 0 || row.querySelector('input:disabled')) return;
    event.preventDefault();
    handle.setPointerCapture(event.pointerId);
    row.classList.add('dragging');
    let target;
    let placement;
    let frame;
    function preview(event) {
      cancelAnimationFrame(frame);
      const scroll = event.clientY < 48 ? -10 : event.clientY > window.innerHeight - 48 ? 10 : 0;
      if (scroll && event.type === 'pointermove') {
        frame = requestAnimationFrame(() => {
          if (!handle.isConnected) return;
          const previous = window.scrollY;
          window.scrollBy(0, scroll);
          if (previous !== window.scrollY) preview(event);
        });
      }
      target?.classList.remove('drop-before', 'drop-after');
      const item = document.elementFromPoint(event.clientX, event.clientY)?.closest('.todo-row');
      target = item !== row && item?.parentElement === list && item.dataset.priority === task.priority ? item : null;
      if (!target) return;
      const rect = target.getBoundingClientRect();
      // A drop in the middle swaps adjacent tasks in either direction.
      const fraction = (event.clientY - rect.top) / rect.height;
      const movingUp = rect.top < row.getBoundingClientRect().top;
      placement = fraction < (movingUp ? 0.6 : 0.4) ? 'before' : 'after';
      target.classList.add('drop-' + placement);
    }
    function finish(event) {
      cancelAnimationFrame(frame);
      if (event.type === 'pointerup') preview(event);
      row.classList.remove('dragging');
      target?.classList.remove('drop-before', 'drop-after');
      handle.removeEventListener('pointermove', preview);
      handle.removeEventListener('pointerup', finish);
      handle.removeEventListener('lostpointercapture', finish);
      if (event.type === 'pointerup' && target) void moveTask(task, target, placement);
    }
    handle.addEventListener('pointermove', preview);
    handle.addEventListener('pointerup', finish);
    handle.addEventListener('lostpointercapture', finish);
  });
  return handle;
}

function render() {
  const { active, done } = taskSections(tasks);
  $('#todo-summary').textContent = `${active.length} remaining · ${done.length} completed`;
  $('#todo-empty').hidden = active.length > 0;
  $('#done-empty').hidden = done.length > 0;
  renderDoneActions(done);
  list.replaceChildren(...active.map(taskRow));
  doneList.replaceChildren(...done.map(taskRow));
}

function renderDoneActions(done) {
  const actions = $('#done-actions');
  actions.replaceChildren();
  if (!done.length) return;
  const clear = button('Clear all', 'text-danger');
  clear.addEventListener('click', () => {
    const confirm = button(`Delete ${done.length} completed ${done.length === 1 ? 'task' : 'tasks'}`, 'text-danger');
    const cancel = button('Cancel');
    cancel.addEventListener('click', () => {
      actions.replaceChildren(clear);
      clear.focus();
    });
    confirm.addEventListener('click', () => void change([confirm, cancel], () => requestJson('/api/todos/clear-completed', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: done.map((task) => task.id) }),
    })));
    actions.replaceChildren(confirm, cancel);
    cancel.focus();
  });
  actions.append(clear);
}

function taskRow(task, index, section) {
  const row = element('li', `todo-row${task.completed ? ' todo-complete' : ''}`);
  const check = element('input', 'todo-check');
  check.type = 'checkbox';
  check.checked = task.completed;
  check.setAttribute('aria-label', `${task.completed ? 'Mark incomplete' : 'Complete'}: ${task.title}`);
  const edit = button('Edit');
  edit.setAttribute('aria-label', `Edit: ${task.title}`);
  edit.addEventListener('click', () => editTask(row, task));
  const remove = button('Delete', 'text-danger');
  remove.setAttribute('aria-label', `Delete: ${task.title}`);
  const actions = element('div', 'todo-actions');
  const moves = element('div', 'todo-moves');
  if (!task.completed) {
    row.dataset.priority = task.priority;
    const canMove = [section[index - 1], section[index + 1]].some((other) => other?.priority === task.priority);
    if (canMove) row.append(dragHandle(task, row));
    for (const [direction, offset, placement] of [['up', -1, 'before'], ['down', 1, 'after']]) {
      const move = button(`Move ${direction}`);
      move.disabled = section[index + offset]?.priority !== task.priority;
      move.setAttribute('aria-label', `Move ${direction}: ${task.title}`);
      move.addEventListener('click', () => void moveTask(task, list.children[index + offset], placement));
      moves.append(move);
    }
  }
  remove.addEventListener('click', () => {
    const confirm = button('Delete task', 'text-danger');
    const cancel = button('Cancel');
    confirm.addEventListener('click', () => void change([confirm, cancel, check, edit], () => requestJson(`/api/todos/${task.id}`, { method: 'DELETE' })));
    cancel.addEventListener('click', () => actions.replaceChildren(edit, remove));
    actions.replaceChildren(confirm, cancel);
    confirm.focus();
  });
  check.addEventListener('change', async () => {
    await change([check, edit, remove], () => update(task, { completed: check.checked }));
    check.checked = task.completed;
  });
  actions.append(edit, remove);
  const content = element('div', 'todo-content');
  content.append(element('span', 'todo-title', task.title), element('span', `todo-priority todo-priority-${task.priority}`, `${task.priority[0].toUpperCase()}${task.priority.slice(1)} priority`));
  if (task.notes) {
    const notes = element('section', 'todo-notes');
    notes.append(element('h3', '', 'Notes'), element('p', '', task.notes));
    content.append(notes);
  }
  row.dataset.id = task.id;
  row.tabIndex = -1;
  row.append(check, content);
  if (!task.completed) row.append(moves);
  row.append(actions);
  return row;
}
async function load() {
  tasks = await requestJson('/api/todos');
  render();
}
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const title = form.elements.title.value;
  const priority = form.elements.priority.value;
  const notes = form.elements.notes.value;
  await change([...form.elements], async () => {
    await requestJson('/api/todos', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title, priority, notes }) });
    form.reset();
  });
  form.elements.title.focus();
});
// Revalidate after history navigation to prevent displaying another account's rendered list.
window.addEventListener('pagehide', () => { list.replaceChildren(); doneList.replaceChildren(); tasks = []; $('#todo-card').hidden = true; });
window.addEventListener('pageshow', async (event) => {
  if (!event.persisted) return;
  try { await load(); $('#todo-card').hidden = false; } catch (cause) { error.textContent = cause.message; }
});
try {
  await load();
  $('#todo-card').hidden = false;
} catch (cause) { error.textContent = cause.message; }
