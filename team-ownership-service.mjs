import { ProjectError } from './project-service.mjs';
import { OWNERSHIP_TYPES, ownershipUrl } from './public/shared/ownership.js';

function text(value, label, limit, required = false) {
  if (typeof value !== 'string') throw new ProjectError(400, `${label} must be text.`);
  const result = value.trim();
  if ((required && !result) || result.length > limit) throw new ProjectError(400, `${label} must be ${required ? 'between 1 and' : 'no more than'} ${limit} characters.`);
  return result;
}

function validate(input, current = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ProjectError(400, 'Ownership item must be an object.');
  const name = text(input.name ?? current.name ?? '', 'Name', 120, true);
  const type = input.type ?? current.type ?? 'Tool';
  if (!OWNERSHIP_TYPES.includes(type)) throw new ProjectError(400, 'Choose a valid ownership type.');
  const description = text(input.description ?? current.description ?? '', 'Description', 4000);
  const contact = text(input.contact ?? current.contact ?? '', 'Contact', 200);
  const url = text(input.url ?? current.url ?? '', 'Documentation URL', 2000);
  if (url && !ownershipUrl(url)) throw new ProjectError(400, 'Documentation URL must use http or https.');
  return { name, type, description, contact, url };
}

const SELECT = `SELECT id, team_id AS teamId, name, type, description, contact, url,
  created_at AS createdAt, updated_at AS updatedAt FROM team_ownership`;

export function createTeamOwnershipService(db) {
  function requireTeam(teamId) {
    if (!db.prepare('SELECT 1 FROM teams WHERE id = ?').get(teamId)) throw new ProjectError(404, 'Team not found.');
  }
  function find(teamId, id) {
    requireTeam(teamId);
    const item = db.prepare(`${SELECT} WHERE team_id = ? AND id = ?`).get(teamId, id);
    if (!item) throw new ProjectError(404, 'Ownership item not found.');
    return item;
  }
  return {
    snapshot: () => db.prepare(`${SELECT} ORDER BY id`).all(),
    list(teamId) {
      requireTeam(teamId);
      return db.prepare(`${SELECT} WHERE team_id = ? ORDER BY name COLLATE NOCASE, id`).all(teamId);
    },
    create(teamId, input) {
      requireTeam(teamId);
      const item = validate(input);
      const result = db.prepare('INSERT INTO team_ownership (team_id, name, type, description, contact, url) VALUES (?, ?, ?, ?, ?, ?)')
        .run(teamId, item.name, item.type, item.description, item.contact, item.url);
      return find(teamId, Number(result.lastInsertRowid));
    },
    update(teamId, id, input) {
      const current = find(teamId, id);
      const item = validate(input, current);
      const target = input.teamId === undefined ? teamId : input.teamId;
      if (!Number.isSafeInteger(target) || target < 1) throw new ProjectError(400, 'Choose a valid owning team.');
      requireTeam(target);
      db.prepare(`UPDATE team_ownership SET team_id = ?, name = ?, type = ?, description = ?, contact = ?, url = ?, updated_at = CURRENT_TIMESTAMP WHERE team_id = ? AND id = ?`)
        .run(target, item.name, item.type, item.description, item.contact, item.url, teamId, id);
      return find(target, id);
    },
    delete(teamId, id) {
      find(teamId, id);
      db.prepare('DELETE FROM team_ownership WHERE team_id = ? AND id = ?').run(teamId, id);
    },
  };
}
