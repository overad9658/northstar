import { transaction } from './database.mjs';
import {
  DEFAULT_PROJECT,
  FOCUS_CONDITION,
  isFocusProject,
  isIdea,
  scheduledCapacityConflict,
  validateProject,
} from './project-domain.mjs';

const selectColumns = `
  id, project_id AS projectId, external_url AS externalUrl, name, description, retrospective, blocked_note AS blockedNote, archive_note AS archiveNote, restore_note AS restoreNote, team, status, schedule_stage AS scheduleStage, capacity, archived, hidden_from_read_only AS hiddenFromReadOnly, impact, urgency, confidence, effort,
  created_at AS createdAt, updated_at AS updatedAt,
  ROUND((impact * 0.4 + urgency * 0.4 + confidence * 0.2) * (1.15 - effort * 0.03), 1) AS score,
  (SELECT COUNT(*) FROM kanban_cards WHERE project_id = projects.id) AS cardCount
`;

// Open decisions per project: linked, unarchived cards whose decision has no decided option.
// Read in JS because the decision is JSON text and the SQL dialect differs per backend.
function countOpenDecisions(db) {
  const counts = new Map();
  for (const { projectId, decision } of db.prepare("SELECT project_id AS projectId, decision FROM kanban_cards WHERE project_id IS NOT NULL AND archived = 0 AND decision != ''").all()) {
    let decided = '';
    try { decided = JSON.parse(decision)?.decidedOption || ''; } catch { continue; }
    if (!decided) counts.set(projectId, (counts.get(projectId) || 0) + 1);
  }
  return counts;
}

const BULK_LIMIT = 100;
const upsertKeys = { projectId: 'project_id', externalUrl: 'external_url' };

function upsertKeyValue(key, value) {
  if (!upsertKeys[key]) throw new ProjectError(400, 'key must be projectId or externalUrl.');
  const text = String(value ?? '').trim().slice(0, key === 'projectId' ? 16 : 2048);
  if (!text) throw new ProjectError(400, `${key} must not be empty.`);
  return text;
}

export class ProjectError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function createProjectService(db) {
  function validateBulkItems(items, label) {
    if (!Array.isArray(items) || items.length === 0) throw new ProjectError(400, `${label} must be a non-empty array.`);
    if (items.length > BULK_LIMIT) throw new ProjectError(400, `A bulk request can contain at most ${BULK_LIMIT} projects.`);
    return items;
  }

  function validateProjectIds(projectIds) {
    const ids = validateBulkItems(projectIds, 'projectIds').map(Number);
    if (ids.some((id) => !Number.isSafeInteger(id) || id < 1)) {
      throw new ProjectError(400, 'projectIds must contain positive integer project IDs.');
    }
    if (new Set(ids).size !== ids.length) throw new ProjectError(400, 'projectIds must not contain duplicates.');
    return ids;
  }

  function capacity({ includeHidden = true } = {}) {
    const total = db.prepare('SELECT COALESCE(SUM(capacity), 0) AS total FROM teams').get().total;
    const occupied = db.prepare(`SELECT COALESCE(SUM(capacity), 0) AS occupied FROM projects WHERE archived = 0 AND status != 'Complete' ${includeHidden ? '' : 'AND hidden_from_read_only = 0'}`).get().occupied;
    return { total, occupied, available: total - occupied };
  }

  function ensureTeam(name) {
    const existing = db.prepare('SELECT * FROM teams WHERE name = ? COLLATE NOCASE').get(name);
    if (existing) return existing;
    const result = db.prepare('INSERT INTO teams (name, capacity) VALUES (?, 0)').run(name);
    return db.prepare('SELECT * FROM teams WHERE id = ?').get(result.lastInsertRowid);
  }

  function validatePlacement(project, projectId = 0) {
    const team = db.prepare('SELECT capacity, focus_limit FROM teams WHERE name = ? COLLATE NOCASE').get(project.team);
    if (isFocusProject(project)) {
      const count = db.prepare(`SELECT COUNT(*) AS count FROM projects p
        WHERE p.id != ? AND p.team = ? COLLATE NOCASE AND ${FOCUS_CONDITION}`).get(projectId, project.team).count;
      if (count >= team.focus_limit) {
        throw new ProjectError(409, `${project.team} has reached its Focus Now limit of ${team.focus_limit}. Move a project out or change the limit in Teams.`);
      }
    }
    const scheduledError = scheduledCapacityConflict(project);
    if (scheduledError) throw new ProjectError(409, scheduledError);
    const contribution = project.archived || project.status === 'Complete' ? 0 : project.capacity;
    const total = team?.capacity ?? 0;
    const occupiedByOthers = db.prepare("SELECT COALESCE(SUM(capacity), 0) AS occupied FROM projects WHERE id != ? AND team = ? COLLATE NOCASE AND archived = 0 AND status != 'Complete'").get(projectId, project.team).occupied;
    const requested = occupiedByOthers + contribution;
    if (requested > total) throw new ProjectError(409, `${project.team} capacity is ${total}, but this change would assign ${requested} people. Reduce a project allocation or increase the team’s capacity first.`);
  }

  function validateInput(input, partial = false) {
    const checked = validateProject(input, { partial });
    if (checked.error) throw new ProjectError(400, checked.error);
    return checked.value;
  }

  function create(input) {
    const project = { ...DEFAULT_PROJECT, ...validateInput(input) };
    project.team = ensureTeam(project.team).name;
    if (project.status !== 'Blocked') project.blockedNote = '';
    if (project.archived && !project.archiveNote) throw new ProjectError(400, 'An archive note is required when archiving a project.');
    validatePlacement(project);
    const hidden = input.hiddenFromReadOnly ? 1 : 0;
    const result = db.prepare('INSERT INTO projects (project_id, external_url, name, description, retrospective, blocked_note, archive_note, restore_note, team, status, schedule_stage, capacity, archived, hidden_from_read_only, impact, urgency, confidence, effort) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(project.projectId, project.externalUrl, project.name, project.description, project.retrospective, project.blockedNote, project.archiveNote, project.restoreNote, project.team, project.status, project.scheduleStage, project.capacity, project.archived, hidden, project.impact, project.urgency, project.confidence, project.effort);
    return db.prepare(`SELECT ${selectColumns} FROM projects WHERE id = ?`).get(result.lastInsertRowid);
  }

  // Records status, archive, team and capacity changes for the activity feed.
  function recordChanges(current, next, actor = '') {
    const insert = db.prepare('INSERT INTO project_changes (project_id, field, from_value, to_value, note, actor) VALUES (?, ?, ?, ?, ?, ?)');
    const record = (field, from, to, note = '') => insert.run(current.id, field, String(from), String(to), note, String(actor || '').slice(0, 80));
    if (current.status !== next.status) record('status', current.status, next.status, next.status === 'Blocked' ? next.blockedNote : '');
    const wasArchived = Number(Boolean(current.archived));
    const isArchived = Number(Boolean(next.archived));
    if (wasArchived !== isArchived) record('archived', wasArchived, isArchived, isArchived ? next.archiveNote : next.restoreNote);
    if (current.team !== next.team) record('team', current.team, next.team);
    if (Number(current.capacity) !== Number(next.capacity)) record('capacity', current.capacity, next.capacity);
  }

  function deleteProject(id) {
    if (!db.prepare('DELETE FROM projects WHERE id = ?').run(id).changes) throw new ProjectError(404, 'Project not found.');
  }

  return {
    capacity,

    setCapacity(input) {
      const total = Number(input.total);
      if (!Number.isInteger(total) || total < 0 || total > 9999) throw new ProjectError(400, 'Team capacity must be a whole number from 0 to 9999.');
      const occupied = capacity().occupied;
      if (total < occupied) throw new ProjectError(409, `Team capacity cannot be lower than the ${occupied} people currently assigned.`);
      const teams = db.prepare(`
        SELECT t.id, COALESCE(SUM(CASE WHEN p.archived = 0 AND p.status != 'Complete' THEN p.capacity ELSE 0 END), 0) AS occupied
        FROM teams t LEFT JOIN projects p ON p.team = t.name COLLATE NOCASE GROUP BY t.id ORDER BY t.name COLLATE NOCASE
      `).all();
      transaction(db, () => {
        teams.forEach((team, index) => db.prepare('UPDATE teams SET capacity = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
          .run(team.occupied + (index === 0 ? total - occupied : 0), team.id));
        db.prepare('UPDATE portfolio_settings SET total_capacity = ? WHERE id = 1').run(total);
      });
      return capacity();
    },

    list({ includeHidden = true, projectId, externalUrl } = {}) {
      const conditions = includeHidden ? [] : ['hidden_from_read_only = 0'];
      const params = [];
      if (projectId !== undefined) { conditions.push('project_id = ?'); params.push(upsertKeyValue('projectId', projectId)); }
      if (externalUrl !== undefined) { conditions.push('external_url = ?'); params.push(upsertKeyValue('externalUrl', externalUrl)); }
      const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
      const rows = db.prepare(`SELECT ${selectColumns} FROM projects ${where} ORDER BY score DESC, updated_at DESC`).all(...params);
      const open = countOpenDecisions(db);
      return rows.map((row) => ({ ...row, openDecisionCount: open.get(row.id) || 0 }));
    },

    // Creates the project, or updates the one project whose projectId or externalUrl matches; repeating a request changes nothing.
    upsert(key, input, options = {}) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ProjectError(400, 'A project object is required.');
      const value = upsertKeyValue(key, input[key]);
      // Lookup and write share one transaction so concurrent upserts of a new key create one project.
      return transaction(db, () => {
        const matches = db.prepare(`SELECT id FROM projects WHERE ${upsertKeys[key]} = ?`).all(value);
        if (matches.length > 1) throw new ProjectError(409, `More than one project has this ${key}.`);
        if (matches.length) return { created: false, project: this.update(matches[0].id, input, options) };
        return { created: true, project: create(input) };
      }, { lockKey: `projects:${key}:${value}` });
    },

    create,

    bulkCreate(inputs) {
      const projects = validateBulkItems(inputs, 'projects');
      if (projects.some((input) => !input || typeof input !== 'object' || Array.isArray(input))) {
        throw new ProjectError(400, 'projects must contain project objects.');
      }
      return transaction(db, () => projects.map(create));
    },

    update(id, input, { actor } = {}) {
      const current = db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
      if (!current) throw new ProjectError(404, 'Project not found.');
      const project = { ...current, ...validateInput(input, true) };
      project.team = ensureTeam(project.team).name;
      project.blockedNote = project.status === 'Blocked' ? (project.blockedNote ?? project.blocked_note ?? '') : '';
      project.archiveNote = project.archiveNote ?? project.archive_note ?? '';
      project.restoreNote = project.restoreNote ?? project.restore_note ?? '';
      project.hiddenFromReadOnly = input.hiddenFromReadOnly === undefined ? current.hidden_from_read_only : (input.hiddenFromReadOnly ? 1 : 0);
      const submittedArchiveNote = String(input.archiveNote ?? input.archive_note ?? '').trim();
      const submittedRestoreNote = String(input.restoreNote ?? input.restore_note ?? '').trim();
      if (!current.archived && project.archived && !submittedArchiveNote) throw new ProjectError(400, 'An archive note is required when archiving a project.');
      if (current.archived && !project.archived && !submittedRestoreNote) throw new ProjectError(400, 'A restore note is required when restoring a project.');
      validatePlacement(project, id);
      const moveSource = String(input.moveSource || 'Project update').trim().slice(0, 40) || 'Project update';
      const moveComment = String(input.moveComment || '').trim().slice(0, 500);
      transaction(db, () => {
        db.prepare('UPDATE projects SET project_id = ?, external_url = ?, name = ?, description = ?, retrospective = ?, blocked_note = ?, archive_note = ?, restore_note = ?, team = ?, status = ?, schedule_stage = ?, capacity = ?, archived = ?, hidden_from_read_only = ?, impact = ?, urgency = ?, confidence = ?, effort = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
          .run(project.projectId ?? project.project_id ?? '', project.externalUrl ?? project.external_url ?? '', project.name, project.description, project.retrospective, project.blockedNote, project.archiveNote, project.restoreNote, project.team, project.status, project.scheduleStage ?? project.schedule_stage ?? 'To plan', project.capacity, project.archived, project.hiddenFromReadOnly, project.impact, project.urgency, project.confidence, project.effort, id);
        recordChanges(current, project, actor);
        if (current.team.toLocaleLowerCase() !== project.team.toLocaleLowerCase()) {
          const destinationTeam = db.prepare('SELECT id FROM teams WHERE name = ? COLLATE NOCASE').get(project.team);
          const cards = db.prepare('SELECT c.id, k.name FROM kanban_cards c JOIN kanban_columns k ON k.id = c.column_id WHERE c.project_id = ?').all(id);
          for (const card of cards) {
            let column = db.prepare('SELECT id FROM kanban_columns WHERE team_id = ? AND name = ? ORDER BY id LIMIT 1').get(destinationTeam.id, card.name);
            if (!column) {
              const position = db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS next FROM kanban_columns WHERE team_id = ?').get(destinationTeam.id).next;
              column = { id: db.prepare('INSERT INTO kanban_columns (name, position, team_id) VALUES (?, ?, ?)').run(card.name, position, destinationTeam.id).lastInsertRowid };
            }
            db.prepare('UPDATE kanban_cards SET team_id = ?, column_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(destinationTeam.id, column.id, card.id);
          }
        }
        if (current.impact !== project.impact || current.urgency !== project.urgency) {
          db.prepare('INSERT INTO project_moves (project_id, from_impact, from_urgency, to_impact, to_urgency, source, comment) VALUES (?, ?, ?, ?, ?, ?, ?)')
            .run(id, current.impact, current.urgency, project.impact, project.urgency, moveSource, moveComment);
        }
      });
      return db.prepare(`SELECT ${selectColumns} FROM projects WHERE id = ?`).get(id);
    },

    bulkArchive(projectIds, { actor } = {}) {
      const ids = validateProjectIds(projectIds);
      return transaction(db, () => {
        for (const id of ids) {
          const current = db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
          if (!current) throw new ProjectError(404, 'Project not found.');
          db.prepare('UPDATE projects SET archived = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(id);
          recordChanges(current, { ...current, archived: 1, archiveNote: current.archive_note }, actor);
        }
        const select = db.prepare(`SELECT ${selectColumns} FROM projects WHERE id = ?`);
        return ids.map((id) => select.get(id));
      });
    },

    // Idea -> To plan: the proposal becomes a plan and joins the matrix.
    promote(id, { actor } = {}) {
      const current = db.prepare('SELECT status, schedule_stage FROM projects WHERE id = ?').get(id);
      if (!current) throw new ProjectError(404, 'Project not found.');
      if (!isIdea(current)) throw new ProjectError(409, 'Only an idea can be promoted to plan.');
      return this.update(id, { scheduleStage: 'To plan', moveSource: 'Promoted to plan' }, { actor });
    },
    delete: deleteProject,

    bulkDelete(projectIds) {
      const ids = validateProjectIds(projectIds);
      transaction(db, () => ids.forEach(deleteProject));
      return ids;
    },

    moves(id) {
      if (!db.prepare('SELECT 1 FROM projects WHERE id = ?').get(id)) throw new ProjectError(404, 'Project not found.');
      return db.prepare(`
        SELECT id, from_impact AS fromImpact, from_urgency AS fromUrgency,
          to_impact AS toImpact, to_urgency AS toUrgency, source, comment, moved_at AS movedAt
        FROM project_moves WHERE project_id = ? ORDER BY moved_at DESC, id DESC
      `).all(id);
    },

    isHidden(id) {
      return Boolean(db.prepare('SELECT hidden_from_read_only AS hidden FROM projects WHERE id = ?').get(id)?.hidden);
    },

    statusExportRows({ includeHidden = true } = {}) {
      return db.prepare(`
        SELECT project_id AS projectId, name, team, status, blocked_note AS blockedNote, capacity, impact, urgency,
          confidence, effort, external_url AS externalUrl, description, updated_at AS updatedAt
        FROM projects
        WHERE archived = 0 AND status IN ('Active', 'Blocked') ${includeHidden ? '' : 'AND hidden_from_read_only = 0'}
        ORDER BY CASE status WHEN 'Active' THEN 0 ELSE 1 END, team, name
      `).all();
    },
  };
}
