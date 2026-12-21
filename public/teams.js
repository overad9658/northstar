import { escapeHtml, requestJson, showToast } from './browser-utils.js';
import { ownershipUrl } from './shared/ownership.js';
import { liveUpdates } from './live-updates.js';

const list = document.querySelector('#team-settings-list');
const addForm = document.querySelector('#add-team-form');
const errorMessage = document.querySelector('#team-form-error');
let teams = [];
let canEdit = false;
let currentUser;
let users = [];
let membersByTeam = new Map();
let ownershipByTeam = new Map();
const ownershipDialog = document.querySelector('#ownership-dialog');
const ownershipForm = document.querySelector('#ownership-form');
const ownershipSearch = document.querySelector('#ownership-search');
const ownershipType = document.querySelector('#ownership-type');
let editingOwnership = null;
let savingOwnership = false;
const canManage = (team) => currentUser?.role === 'admin' || (currentUser?.role === 'team_manager' && currentUser.teamIds.includes(team.id));

function teamRequest(path = '', options) {
  return requestJson(`/api/teams${path}`, options, 'Teams could not be saved.');
}

function renderOwnership(team) {
  const all = ownershipByTeam.get(team.id) || [];
  const query = ownershipSearch.value.trim().toLocaleLowerCase();
  const items = all.filter((item) => (!ownershipType.value || item.type === ownershipType.value)
    && [item.name, item.description, item.contact].some((value) => value.toLocaleLowerCase().includes(query)));
  return `<section class="team-ownership" data-team-id="${team.id}" aria-label="${escapeHtml(team.name)} ownership">
    <header><div><h3>Ownership (${all.length})</h3><p>Tools, processes, applications, and services this team is responsible for.</p></div>${canManage(team) ? '<button class="button secondary add-ownership" type="button">Add ownership</button>' : ''}</header>
    <div class="ownership-items">${items.map((item) => `<article class="ownership-item" data-item-id="${item.id}">
      <div class="ownership-item-head"><strong>${escapeHtml(item.name)}</strong><span class="ownership-badge">${escapeHtml(item.type)}</span></div>
      ${item.description ? `<p class="ownership-description">${escapeHtml(item.description)}</p>` : ''}
      <p class="ownership-contact">Contact: ${escapeHtml(item.contact || 'Not specified')}</p>
      <div class="ownership-item-actions">${ownershipUrl(item.url) ? `<a href="${escapeHtml(ownershipUrl(item.url))}" target="_blank" rel="noopener noreferrer">Documentation ↗</a>` : ''}${canManage(team) ? '<button class="button secondary edit-ownership" type="button">Edit / transfer</button><button class="text-danger delete-ownership" type="button">Remove</button>' : ''}</div>
    </article>`).join('') || `<p class="ownership-empty">${all.length ? 'No ownership items match your filters.' : 'No ownership items yet.'}</p>`}</div>
    <p class="form-error" role="alert"></p>
  </section>`;
}

function render() {
  document.querySelector('#team-total').textContent = `${teams.reduce((sum, team) => sum + team.capacity, 0)} people total`;
  list.innerHTML = teams.length ? teams.map((team) => `
    <form class="team-settings-row" data-id="${team.id}">
      <label class="field"><span>Team</span><input name="name" maxlength="50" value="${escapeHtml(team.name)}" required ${canEdit ? '' : 'readonly'}></label>
      <div class="team-limits">
        <label class="field"><span>People capacity</span><input name="capacity" type="number" min="${team.occupied}" max="9999" step="1" value="${team.capacity}" required ${canManage(team) ? '' : 'readonly'}></label>
        <label class="field"><span>Focus Now limit</span><input name="focusLimit" type="number" min="0" max="9999" step="1" value="${team.focusLimit}" required ${canManage(team) ? '' : 'readonly'}></label>
      </div>
      <div class="team-utilization"><span>Assigned</span><strong>${team.occupied} of ${team.capacity}</strong><small>${team.available} available · ${team.projectCount} ${team.projectCount === 1 ? 'project' : 'projects'}</small></div>
      <div class="team-row-actions"><a class="button secondary button-link" href="/?team=${encodeURIComponent(team.name)}">Matrix</a><a class="button secondary button-link" href="/kanban.html?teamId=${team.id}">Board</a>${canManage(team) ? '<button class="button secondary save-team" type="submit">Save</button>' : ''}${canEdit ? `<button class="text-danger delete-team" type="button" ${team.projectCount || team.cardCount || team.ownershipCount || teams.length === 1 ? `disabled title="${team.projectCount || team.cardCount || team.ownershipCount ? 'Move or delete this team’s projects, cards, and ownership items first' : 'At least one team must remain'}"` : ''}>Delete</button>` : ''}</div>
      <p class="form-error" role="alert"></p>
    </form>
    <div class="team-members" data-team-id="${team.id}"><strong>Members (${team.memberCount})</strong><div>${(membersByTeam.get(team.id) || []).map((member) => `<span class="team-member">${escapeHtml(member.username)}${canManage(team) ? ` <button class="remove-member" type="button" data-user-id="${member.id}" aria-label="Remove ${escapeHtml(member.username)} from ${escapeHtml(team.name)}">×</button>` : ''}</span>`).join('') || '<span>No members yet</span>'}</div>${canManage(team) ? `<form class="add-member-form"><select name="userId" aria-label="Add a team member" required><option value="">Choose a user</option>${users.filter((user) => !(membersByTeam.get(team.id) || []).some((member) => member.id === user.id)).map((user) => `<option value="${user.id}">${escapeHtml(user.username)} · ${user.role === 'team_manager' ? 'Team manager' : user.role === 'admin' ? 'Admin' : 'Member'}</option>`).join('')}</select><button class="button secondary" type="submit">Add member</button></form>` : ''}<p class="form-error"></p></div>${renderOwnership(team)}`).join('') : '<div class="settings-empty"><h3>No teams configured</h3><p>Add a team above before creating projects.</p></div>';
}

async function load() {
  try {
    currentUser = await requestJson('/api/auth/me');
    canEdit = currentUser.role === 'admin';
    addForm.hidden = !canEdit;
    teams = await teamRequest();
    users = currentUser.role === 'admin' || currentUser.role === 'team_manager' ? await requestJson('/api/users') : [];
    membersByTeam = new Map(await Promise.all(teams.map(async (team) => [team.id, await teamRequest(`/${team.id}/members`)])));
    ownershipByTeam = new Map(await Promise.all(teams.map(async (team) => [team.id, await teamRequest(`/${team.id}/ownership`)])));
    render();
  } catch (error) {
    errorMessage.textContent = error.message;
  }
}

addForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  errorMessage.textContent = '';
  const data = Object.fromEntries(new FormData(addForm));
  data.capacity = Number(data.capacity);
  data.focusLimit = Number(data.focusLimit);
  const button = addForm.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    teams.push(await teamRequest('', { method:'POST', headers:{ 'content-type':'application/json' }, body:JSON.stringify(data) }));
    membersByTeam.set(teams.at(-1).id, []);
    teams.sort((a, b) => a.name.localeCompare(b.name));
    addForm.reset();
    render();
    showToast('Team added');
  } catch (error) {
    errorMessage.textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

list.addEventListener('submit', async (event) => {
  if (!event.target.matches('.team-settings-row')) return;
  event.preventDefault();
  const row = event.target.closest('.team-settings-row');
  const id = Number(row.dataset.id);
  const data = Object.fromEntries(new FormData(row));
  data.capacity = Number(data.capacity);
  data.focusLimit = Number(data.focusLimit);
  const button = row.querySelector('.save-team');
  const rowError = row.querySelector('.form-error');
  button.disabled = true;
  rowError.textContent = '';
  try {
    const saved = await teamRequest(`/${id}`, { method:'PUT', headers:{ 'content-type':'application/json' }, body:JSON.stringify(data) });
    teams[teams.findIndex((team) => team.id === id)] = saved;
    teams.sort((a, b) => a.name.localeCompare(b.name));
    render();
    showToast('Team updated');
  } catch (error) {
    rowError.textContent = error.message;
    button.disabled = false;
  }
});

list.addEventListener('click', async (event) => {
  const removeMember = event.target.closest('.remove-member');
  if (removeMember) {
    const container = removeMember.closest('[data-team-id]');
    const teamId = Number(container.dataset.teamId), userId = Number(removeMember.dataset.userId);
    try { await teamRequest(`/${teamId}/members/${userId}`, { method:'DELETE' }); await load(); showToast('Member removed'); }
    catch (error) { container.querySelector('.form-error').textContent = error.message; }
    return;
  }
  const button = event.target.closest('.delete-team');
  if (!button) return;
  const row = button.closest('.team-settings-row');
  const id = Number(row.dataset.id);
  const team = teams.find((item) => item.id === id);
  if (!team || !confirm(`Delete “${team.name}”?`)) return;
  button.disabled = true;
  try {
    await teamRequest(`/${id}`, { method:'DELETE' });
    teams = teams.filter((item) => item.id !== id);
    render();
    showToast('Team deleted');
  } catch (error) {
    row.querySelector('.form-error').textContent = error.message;
    button.disabled = false;
  }
});

list.addEventListener('submit', async (event) => {
  if (!event.target.matches('.add-member-form')) return;
  event.preventDefault();
  const container = event.target.closest('[data-team-id]');
  const teamId = Number(container.dataset.teamId), userId = Number(event.target.elements.userId.value);
  try { await teamRequest(`/${teamId}/members`, { method:'POST', headers:{ 'content-type':'application/json' }, body:JSON.stringify({ userId }) }); await load(); showToast('Member added'); }
  catch (error) { container.querySelector('.form-error').textContent = error.message; }
});


ownershipSearch.addEventListener('input', render);
ownershipType.addEventListener('change', render);

function openOwnership(teamId, itemId) {
  const item = (ownershipByTeam.get(teamId) || []).find((entry) => entry.id === itemId);
  editingOwnership = { teamId, itemId: item?.id };
  ownershipForm.reset();
  ownershipForm.querySelector('.form-error').textContent = '';
  ownershipForm.elements.teamId.innerHTML = teams.filter((team) => canManage(team) && (item || team.id === teamId))
    .map((team) => `<option value="${team.id}">${escapeHtml(team.name)}</option>`).join('');
  for (const name of ['name', 'type', 'description', 'contact', 'url']) ownershipForm.elements[name].value = item?.[name] ?? (name === 'type' ? 'Tool' : '');
  ownershipForm.elements.teamId.value = teamId;
  document.querySelector('#ownership-dialog-title').textContent = item ? 'Edit ownership' : 'Add ownership item';
  ownershipDialog.showModal();
}

ownershipDialog.querySelectorAll('[data-close]').forEach((button) => button.addEventListener('click', () => { if (!savingOwnership) ownershipDialog.close(); }));
ownershipDialog.addEventListener('cancel', (event) => { if (savingOwnership) event.preventDefault(); });
ownershipForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (savingOwnership) return;
  const { teamId, itemId } = editingOwnership;
  const data = Object.fromEntries(new FormData(ownershipForm));
  data.teamId = Number(data.teamId);
  savingOwnership = true;
  const button = ownershipForm.querySelector('[type="submit"]');
  button.disabled = true;
  ownershipForm.querySelector('.form-error').textContent = '';
  try {
    await teamRequest(`/${teamId}/ownership${itemId ? `/${itemId}` : ''}`, { method: itemId ? 'PUT' : 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
    ownershipDialog.close();
    await load();
    showToast('Ownership saved');
  } catch (error) { ownershipForm.querySelector('.form-error').textContent = error.message; }
  finally { savingOwnership = false; button.disabled = false; }
});

list.addEventListener('click', async (event) => {
  const button = event.target.closest('.add-ownership, .edit-ownership, .delete-ownership');
  if (!button) return;
  const container = button.closest('.team-ownership');
  const teamId = Number(container.dataset.teamId);
  const itemId = Number(button.closest('[data-item-id]')?.dataset.itemId);
  if (!button.matches('.delete-ownership')) { openOwnership(teamId, itemId); return; }
  const item = ownershipByTeam.get(teamId)?.find((entry) => entry.id === itemId);
  if (!item || !confirm(`Remove “${item.name}” from this team’s ownership register?`)) return;
  button.disabled = true;
  try {
    await teamRequest(`/${teamId}/ownership/${itemId}`, { method: 'DELETE' });
    await load();
    showToast('Ownership removed');
  } catch (error) { container.querySelector('.form-error').textContent = error.message; button.disabled = false; }
});

liveUpdates(['teams'], load, { busy: () => savingOwnership });
load();
