import { closeSync, fsyncSync, openSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { backfillKanbanHistory, transaction } from './database.mjs';
import { FOCUS_CONDITION } from './project-domain.mjs';
import { validateFocusLimit } from './team-service.mjs';

const BACKUP_FORMAT = 'northstar-priority-matrix';
const BACKUP_VERSION = 1;
// Progress collections (and sequence runs) are optional: a backup without one leaves that table as it
// is, so restoring an older backup never erases daily metrics, reports, milestones or sequencing passes.
const PROGRESS_COLLECTIONS = Object.freeze({
  metricDefs: { table: 'metric_defs', limit: 1_000 },
  metrics: { table: 'metrics', limit: 1_000_000 },
  reports: { table: 'reports', limit: 100_000 },
  milestones: { table: 'milestones', limit: 100_000 },
  progressChanges: { table: 'progress_changes', limit: 1_000_000 },
  sequenceRuns: { table: 'sequence_runs', limit: 100_000 },
  pageSettings: { table: 'page_settings', limit: 1_000 },
  constraints: { table: 'toc_constraints', limit: 10_000 },
  constraintChanges: { table: 'toc_constraint_changes', limit: 1_000_000 },
  standingDecisions: { table: 'standing_decisions', limit: 100_000 },
  standingDecisionChanges: { table: 'standing_decision_changes', limit: 1_000_000 },
});
const COLLECTION_LIMITS = Object.freeze({
  projects: 10_000,
  projectMoves: 100_000,
  planningSessions: 10_000,
  planningSessionProjects: 100_000,
  planningVotes: 250_000,
});

function validateBackupDocument(input) {
  if (!input || input.format !== BACKUP_FORMAT || input.version !== BACKUP_VERSION) {
    throw new Error('This is not a supported Northstar backup file.');
  }
  for (const [collection, limit] of Object.entries(COLLECTION_LIMITS)) {
    if (!Array.isArray(input[collection])) throw new Error('The backup file is incomplete.');
    if (input[collection].length > limit) throw new Error('The backup contains too many records.');
  }
  if (input.teams !== undefined && (!Array.isArray(input.teams) || input.teams.length > 10_000)) {
    throw new Error('The backup contains invalid team records.');
  }
  if (input.teamOwnership !== undefined && (!Array.isArray(input.teamOwnership) || input.teamOwnership.length > 100_000)) throw new Error('The backup contains invalid team ownership records.');
  if (input.teamMembers !== undefined && (!Array.isArray(input.teamMembers) || input.teamMembers.length > 100_000)) throw new Error('The backup contains invalid team members.');
  if (input.kanbanColumns !== undefined && (!Array.isArray(input.kanbanColumns) || input.kanbanColumns.length > 10_000)) throw new Error('The backup contains invalid kanban columns.');
  if (input.kanbanCards !== undefined && (!Array.isArray(input.kanbanCards) || input.kanbanCards.length > 100_000)) throw new Error('The backup contains invalid kanban cards.');
  if (input.kanbanCardNotes !== undefined && (!Array.isArray(input.kanbanCardNotes) || input.kanbanCardNotes.length > 250_000)) throw new Error('The backup contains invalid kanban card notes.');
  if (input.kanbanCardHistory !== undefined && (!Array.isArray(input.kanbanCardHistory) || input.kanbanCardHistory.length > 500_000)) throw new Error('The backup contains invalid kanban card history.');
  if (input.kanbanCardTags !== undefined && (!Array.isArray(input.kanbanCardTags) || input.kanbanCardTags.length > 2_000_000)) throw new Error('The backup contains invalid kanban card tags.');
  if (input.kanbanCardBlockers !== undefined && (!Array.isArray(input.kanbanCardBlockers) || input.kanbanCardBlockers.length > 2_000_000)) throw new Error('The backup contains invalid kanban card blockers.');
  if (input.projectChanges !== undefined && (!Array.isArray(input.projectChanges) || input.projectChanges.length > 1_000_000)) throw new Error('The backup contains invalid project changes.');
  if (input.cardChanges !== undefined && (!Array.isArray(input.cardChanges) || input.cardChanges.length > 1_000_000)) throw new Error('The backup contains invalid card changes.');
  for (const [name, limit] of Object.entries({ okrObjectives: 10_000, okrKeyResults: 100_000, okrProjectLinks: 500_000, okrTaskLinks: 500_000 })) {
    if (input[name] !== undefined && (!Array.isArray(input[name]) || input[name].length > limit)) throw new Error(`The backup contains invalid ${name} records.`);
  }
  for (const [collection, { limit }] of Object.entries(PROGRESS_COLLECTIONS)) {
    if (input[collection] !== undefined && (!Array.isArray(input[collection]) || input[collection].length > limit)) throw new Error(`The backup contains invalid ${collection}.`);
  }
  const totalCapacity = Number(input.settings?.totalCapacity);
  if (!Number.isInteger(totalCapacity) || totalCapacity < 0 || totalCapacity > 9999) {
    throw new Error('The backup contains an invalid team capacity.');
  }
  return { ...input, teams: input.teams || [], teamMembers: input.teamMembers || [], teamOwnership: input.teamOwnership || [], kanbanColumns: input.kanbanColumns || [], kanbanCards: input.kanbanCards || [], kanbanCardNotes: input.kanbanCardNotes || [], kanbanCardHistory: input.kanbanCardHistory || [], kanbanCardTags: input.kanbanCardTags || [], kanbanCardBlockers: input.kanbanCardBlockers || [], projectChanges: input.projectChanges || [], cardChanges: input.cardChanges || [], okrObjectives: input.okrObjectives || [], okrKeyResults: input.okrKeyResults || [], okrProjectLinks: input.okrProjectLinks || [], okrTaskLinks: input.okrTaskLinks || [], totalCapacity };
}

function prepareRestoreStatements(db) {
  return {
    team: db.prepare('INSERT INTO teams (id, name, capacity, focus_limit, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'),
    ownership: db.prepare('INSERT INTO team_ownership (id, team_id, name, type, description, contact, url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    member: db.prepare('INSERT INTO team_members (team_id, user_id) VALUES (?, ?)'),
    project: db.prepare(`
      INSERT INTO projects (id, project_id, external_url, name, description, retrospective, blocked_note, archive_note, restore_note, team, status, schedule_stage, capacity, archived, hidden_from_read_only, impact, urgency, confidence, effort, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    move: db.prepare(`
      INSERT INTO project_moves (id, project_id, from_impact, from_urgency, to_impact, to_urgency, source, comment, moved_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    session: db.prepare(`
      INSERT INTO planning_sessions (id, token, leader_key, project_id, status, final_impact, final_urgency, final_confidence, final_effort, guest_access, created_at, decided_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    sessionProject: db.prepare(`
      INSERT INTO planning_session_projects (session_id, project_id, position, status, revealed, final_impact, final_urgency, final_confidence, final_effort, move_comment, decided_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    vote: db.prepare(`
      INSERT INTO planning_votes (id, session_id, project_id, voter_token, voter_name, impact, urgency, confidence, effort, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    kanbanColumn: db.prepare('INSERT INTO kanban_columns (id, name, position, team_id, created_at) VALUES (?, ?, ?, ?, ?)'),
    kanbanCard: db.prepare('INSERT INTO kanban_cards (id, column_id, project_id, team_id, title, description, assignee, external_url, next_step, decision, card_key, archived, archived_at, source, position, rank, objective, rank_reason, reason_full, wait_until, outcome, constraint_id, constraint_rating, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    kanbanNote: db.prepare('INSERT INTO kanban_card_notes (id, card_id, body, created_at) VALUES (?, ?, ?, ?)'),
    kanbanHistory: db.prepare('INSERT INTO kanban_card_history (id, card_id, column_id, column_name, entered_at, exited_at) VALUES (?, ?, ?, ?, ?, ?)'),
    kanbanTag: db.prepare('INSERT INTO kanban_card_tags (card_id, name) VALUES (?, ?)'),
    kanbanBlocker: db.prepare('INSERT INTO kanban_card_blockers (card_id, blocker_id) VALUES (?, ?)'),
    projectChange: db.prepare('INSERT INTO project_changes (id, project_id, field, from_value, to_value, note, actor, changed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
    cardChange: db.prepare('INSERT INTO card_changes (id, card_id, kind, detail, actor, changed_at) VALUES (?, ?, ?, ?, ?, ?)'),
    metricDefs: db.prepare('INSERT INTO metric_defs (key, label, unit, direction, band, question, starts_when, hidden, position, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    metrics: db.prepare('INSERT INTO metrics (id, date, key, value, note, rebuilt, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    reports: db.prepare('INSERT INTO reports (id, date, body, bullets, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'),
    milestones: db.prepare('INSERT INTO milestones (id, date, label, metric_key, created_at) VALUES (?, ?, ?, ?, ?)'),
    progressChanges: db.prepare('INSERT INTO progress_changes (id, kind, subject, detail, actor, changed_at) VALUES (?, ?, ?, ?, ?, ?)'),
    sequenceRuns: db.prepare('INSERT INTO sequence_runs (id, at, skill_version, scores, items) VALUES (?, ?, ?, ?, ?)'),
    pageSettings: db.prepare('INSERT INTO page_settings (key, value) VALUES (?, ?)'),
    constraints: db.prepare('INSERT INTO toc_constraints (id, name, rank, stage, measure, metric_key, evidence, owner, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    constraintChanges: db.prepare('INSERT INTO toc_constraint_changes (id, constraint_id, kind, detail, actor, changed_at) VALUES (?, ?, ?, ?, ?, ?)'),
    okrObjective: db.prepare('INSERT INTO okr_objectives (id, title, description, period, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'),
    okrKeyResult: db.prepare('INSERT INTO okr_key_results (id, objective_id, title, target, current, position) VALUES (?, ?, ?, ?, ?, ?)'),
    okrProjectLink: db.prepare('INSERT INTO okr_project_links (key_result_id, project_id) VALUES (?, ?)'),
    okrTaskLink: db.prepare('INSERT INTO okr_task_links (key_result_id, card_id) VALUES (?, ?)'),
    standingDecisions: db.prepare('INSERT INTO standing_decisions (id, state, words, question, said_by, said_at, source_session, source_message, reading, topic, replaces_id, replaced_by_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    standingDecisionChanges: db.prepare('INSERT INTO standing_decision_changes (id, decision_id, kind, detail, actor, changed_at) VALUES (?, ?, ?, ?, ?, ?)'),
  };
}

function insertBackupRows(db, backup) {
  const insert = prepareRestoreStatements(db);
  if (backup.teams.length) {
    for (const row of backup.teams) insert.team.run(row.id, row.name, row.capacity, validateFocusLimit(row.focus_limit === undefined ? 1 : row.focus_limit), row.created_at, row.updated_at);
  } else {
    const occupiedByTeam = new Map();
    for (const row of backup.projects) {
      const key = String(row.team || 'Platform').trim().toLocaleLowerCase();
      const current = occupiedByTeam.get(key) || { name: row.team || 'Platform', occupied: 0 };
      if (!row.archived && row.status !== 'Complete') current.occupied += Number(row.capacity || 0);
      occupiedByTeam.set(key, current);
    }
    const teams = [...occupiedByTeam.values()].sort((a, b) => a.name.localeCompare(b.name));
    if (!teams.length) teams.push({ name: 'Platform', occupied: 0 });
    const occupied = teams.reduce((sum, team) => sum + team.occupied, 0);
    teams.forEach((team, index) => insert.team.run(null, team.name, team.occupied + (index === 0 ? Math.max(0, backup.totalCapacity - occupied) : 0), 1, new Date().toISOString(), new Date().toISOString()));
  }
  for (const row of backup.teamOwnership) {
    insert.ownership.run(row.id, row.team_id, row.name, row.type, row.description, row.contact, row.url, row.created_at, row.updated_at);
  }
  for (const row of backup.teamMembers) {
    if (db.prepare('SELECT 1 FROM teams WHERE id = ?').get(row.team_id) && db.prepare('SELECT 1 FROM users WHERE id = ?').get(row.user_id)) insert.member.run(row.team_id, row.user_id);
  }
  for (const row of backup.projects) {
    const scheduleStage = row.schedule_stage ?? (row.status === 'Scheduled' && row.capacity > 0 ? 'Planning' : 'To plan');
    insert.project.run(row.id, row.project_id, row.external_url ?? '', row.name, row.description, row.retrospective, row.blocked_note ?? '', row.archive_note ?? '', row.restore_note ?? '', row.team, row.status, scheduleStage, row.capacity, row.archived, row.hidden_from_read_only ?? 0, row.impact, row.urgency, row.confidence, row.effort, row.created_at, row.updated_at);
  }
  const fallbackTeamId = db.prepare('SELECT id FROM teams ORDER BY id LIMIT 1').get()?.id;
  // Constraints go in before the cards that point at them. A backup without them keeps the stored ones.
  const stamp = new Date().toISOString().slice(0, 19).replace('T', ' ');
  for (const row of backup.constraints ?? []) insert.constraints.run(row.id, row.name, row.rank ?? null, row.stage ?? 'identify', row.measure ?? '', row.metric_key ?? '', row.evidence ?? '', row.owner ?? '', row.created_at ?? stamp, row.updated_at ?? stamp);
  for (const row of backup.constraintChanges ?? []) insert.constraintChanges.run(row.id, row.constraint_id, row.kind, row.detail ?? '{}', row.actor ?? '', row.changed_at ?? stamp);
  const knownConstraint = (id) => (id && db.prepare('SELECT 1 FROM toc_constraints WHERE id = ?').get(id) ? id : null);
  for (const row of backup.kanbanColumns) insert.kanbanColumn.run(row.id, row.name, row.position, row.team_id ?? fallbackTeamId, row.created_at);
  for (const row of backup.kanbanCards) {
    const columnTeamId = db.prepare('SELECT team_id AS teamId FROM kanban_columns WHERE id = ?').get(row.column_id)?.teamId;
    insert.kanbanCard.run(row.id, row.column_id, row.project_id ?? null, row.team_id ?? columnTeamId ?? fallbackTeamId, row.title, row.description ?? '', row.assignee ?? '', row.external_url ?? '', row.next_step ?? '', row.decision ?? '', row.card_key || null, row.archived ? 1 : 0, row.archived_at ?? null, row.source ?? '', row.position, row.rank ?? null, row.objective ?? '', row.rank_reason ?? '', row.reason_full ?? '', row.wait_until ?? null, row.outcome ?? '', knownConstraint(row.constraint_id), row.constraint_rating ?? null, row.created_at, row.updated_at);
  }
  for (const row of backup.kanbanCardNotes) insert.kanbanNote.run(row.id, row.card_id, row.body, row.created_at);
  for (const row of backup.kanbanCardHistory) insert.kanbanHistory.run(row.id, row.card_id, row.column_id, row.column_name, row.entered_at, row.exited_at ?? null);
  for (const row of backup.kanbanCardTags) insert.kanbanTag.run(row.card_id, row.name);
  for (const row of backup.kanbanCardBlockers) insert.kanbanBlocker.run(row.card_id, row.blocker_id);
  for (const row of backup.cardChanges) insert.cardChange.run(row.id, row.card_id, row.kind, row.detail ?? '{}', row.actor ?? '', row.changed_at);
  for (const row of backup.projectChanges) insert.projectChange.run(row.id, row.project_id, row.field, row.from_value, row.to_value, row.note ?? '', row.actor ?? '', row.changed_at);
  backfillKanbanHistory(db);
  for (const row of backup.projectMoves) insert.move.run(row.id, row.project_id, row.from_impact, row.from_urgency, row.to_impact, row.to_urgency, row.source, row.comment ?? '', row.moved_at);
  for (const row of backup.planningSessions) insert.session.run(row.id, row.token, row.leader_key, row.project_id, row.status, row.final_impact, row.final_urgency, row.final_confidence, row.final_effort, row.guest_access ?? 1, row.created_at, row.decided_at);
  for (const row of backup.planningSessionProjects) insert.sessionProject.run(row.session_id, row.project_id, row.position, row.status, row.revealed ?? 0, row.final_impact, row.final_urgency, row.final_confidence, row.final_effort, row.move_comment ?? '', row.decided_at);
  for (const row of backup.planningVotes) insert.vote.run(row.id, row.session_id, row.project_id, row.voter_token, row.voter_name, row.impact, row.urgency, row.confidence, row.effort, row.updated_at);
  const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
  for (const row of backup.metricDefs ?? []) insert.metricDefs.run(row.key, row.label, row.unit ?? '', row.direction ?? 'neutral', row.band ?? 'momentum', row.question ?? '', row.starts_when ?? '', row.hidden ? 1 : 0, row.position ?? 0, row.description ?? '', row.created_at ?? now, row.updated_at ?? now);
  for (const row of backup.metrics ?? []) insert.metrics.run(row.id, row.date, row.key, row.value ?? null, row.note ?? '', row.rebuilt ? 1 : 0, row.updated_at ?? now);
  for (const row of backup.reports ?? []) insert.reports.run(row.id, row.date, row.body, row.bullets ?? '[]', row.created_at ?? now, row.updated_at ?? now);
  for (const row of backup.milestones ?? []) insert.milestones.run(row.id, row.date, row.label, row.metric_key ?? '', row.created_at ?? now);
  for (const row of backup.progressChanges ?? []) insert.progressChanges.run(row.id, row.kind, row.subject ?? '', row.detail ?? '{}', row.actor ?? '', row.changed_at ?? now);
  for (const row of backup.sequenceRuns ?? []) insert.sequenceRuns.run(row.id, row.at ?? now, row.skill_version ?? '', row.scores ?? '{}', row.items ?? '[]');
  for (const row of backup.pageSettings ?? []) insert.pageSettings.run(row.key, row.value ?? '');
  for (const row of backup.standingDecisions ?? []) insert.standingDecisions.run(row.id, row.state, row.words, row.question, row.said_by, row.said_at, row.source_session, row.source_message, row.reading, row.topic, row.replaces_id, row.replaced_by_id);
  for (const row of backup.standingDecisionChanges ?? []) insert.standingDecisionChanges.run(row.id, row.decision_id, row.kind, row.detail, row.actor, row.changed_at);
  // The needs-you column survives only when its team and column came back with the restore.
  const needs = backup.progressSettings;
  if (needs && db.prepare('SELECT 1 FROM kanban_columns WHERE id = ? AND team_id = ?').get(needs.needs_column_id, needs.needs_team_id)) {
    db.prepare('UPDATE progress_settings SET needs_team_id = ?, needs_column_id = ? WHERE id = 1').run(needs.needs_team_id, needs.needs_column_id);
  }
  for (const row of backup.okrObjectives) insert.okrObjective.run(row.id, row.title, row.description, row.period, row.created_at, row.updated_at);
  for (const row of backup.okrKeyResults) insert.okrKeyResult.run(row.id, row.objective_id, row.title, row.target, row.current, row.position);
  for (const row of backup.okrProjectLinks) insert.okrProjectLink.run(row.key_result_id, row.project_id);
  for (const row of backup.okrTaskLinks) insert.okrTaskLink.run(row.key_result_id, row.card_id);
}

function verifyPortfolioConstraints(db) {
  const unknownTeam = db.prepare('SELECT p.team FROM projects p LEFT JOIN teams t ON p.team = t.name COLLATE NOCASE WHERE t.id IS NULL LIMIT 1').get();
  if (unknownTeam) throw new Error(`The backup references an unconfigured team: ${unknownTeam.team}.`);
  const overLimit = db.prepare(`
    SELECT t.name FROM teams t JOIN projects p ON p.team = t.name COLLATE NOCASE
    WHERE ${FOCUS_CONDITION}
    GROUP BY t.id HAVING COUNT(*) > t.focus_limit LIMIT 1
  `).get();
  if (overLimit) throw new Error(`The backup exceeds the Focus Now limit for ${overLimit.name}.`);
  if (db.prepare("SELECT 1 FROM projects WHERE status = 'Scheduled' AND schedule_stage != 'Planning' AND capacity > 0 LIMIT 1").get()) {
    throw new Error('The backup assigns people to a Scheduled project that is not in Planning.');
  }
  const overCapacityTeam = db.prepare(`
    SELECT t.name FROM teams t LEFT JOIN projects p ON p.team = t.name COLLATE NOCASE
    GROUP BY t.id HAVING COALESCE(SUM(CASE WHEN p.archived = 0 AND p.status != 'Complete' THEN p.capacity ELSE 0 END), 0) > t.capacity LIMIT 1
  `).get();
  if (overCapacityTeam) throw new Error(`The backup assigns more people than ${overCapacityTeam.name} capacity.`);
}

export function createBackupService(db) {
  return {
    export() {
      return {
        format: BACKUP_FORMAT,
        version: BACKUP_VERSION,
        exportedAt: new Date().toISOString(),
        settings: { totalCapacity: db.prepare('SELECT COALESCE(SUM(capacity), 0) AS total FROM teams').get().total },
        teams: db.prepare('SELECT * FROM teams ORDER BY name COLLATE NOCASE').all(),
        teamOwnership: db.prepare('SELECT * FROM team_ownership ORDER BY id').all(),
        teamMembers: db.prepare('SELECT * FROM team_members ORDER BY team_id, user_id').all(),
        projects: db.prepare('SELECT * FROM projects ORDER BY id').all(),
        projectMoves: db.prepare('SELECT * FROM project_moves ORDER BY id').all(),
        planningSessions: db.prepare('SELECT * FROM planning_sessions ORDER BY id').all(),
        planningSessionProjects: db.prepare('SELECT * FROM planning_session_projects ORDER BY session_id, position, project_id').all(),
        planningVotes: db.prepare('SELECT * FROM planning_votes ORDER BY id').all(),
        kanbanColumns: db.prepare('SELECT * FROM kanban_columns ORDER BY position, id').all(),
        kanbanCards: db.prepare('SELECT * FROM kanban_cards ORDER BY column_id, position, id').all(),
        kanbanCardNotes: db.prepare('SELECT * FROM kanban_card_notes ORDER BY card_id, created_at, id').all(),
        kanbanCardHistory: db.prepare('SELECT * FROM kanban_card_history ORDER BY card_id, entered_at, id').all(),
        kanbanCardTags: db.prepare('SELECT * FROM kanban_card_tags ORDER BY card_id, name').all(),
        projectChanges: db.prepare('SELECT * FROM project_changes ORDER BY id').all(),
        cardChanges: db.prepare('SELECT * FROM card_changes ORDER BY id').all(),
        kanbanCardBlockers: db.prepare('SELECT * FROM kanban_card_blockers ORDER BY card_id, blocker_id').all(),
        metricDefs: db.prepare('SELECT * FROM metric_defs ORDER BY position, key').all(),
        metrics: db.prepare('SELECT * FROM metrics ORDER BY id').all(),
        reports: db.prepare('SELECT * FROM reports ORDER BY id').all(),
        milestones: db.prepare('SELECT * FROM milestones ORDER BY id').all(),
        progressChanges: db.prepare('SELECT * FROM progress_changes ORDER BY id').all(),
        sequenceRuns: db.prepare('SELECT * FROM sequence_runs ORDER BY id').all(),
        pageSettings: db.prepare('SELECT * FROM page_settings ORDER BY key').all(),
        constraints: db.prepare('SELECT * FROM toc_constraints ORDER BY id').all(),
        constraintChanges: db.prepare('SELECT * FROM toc_constraint_changes ORDER BY id').all(),
        standingDecisions: db.prepare('SELECT * FROM standing_decisions ORDER BY id').all(),
        standingDecisionChanges: db.prepare('SELECT * FROM standing_decision_changes ORDER BY id').all(),
        progressSettings: db.prepare('SELECT needs_team_id, needs_column_id FROM progress_settings WHERE id = 1').get() ?? null,
        okrObjectives: db.prepare('SELECT * FROM okr_objectives ORDER BY id').all(),
        okrKeyResults: db.prepare('SELECT * FROM okr_key_results ORDER BY objective_id, position, id').all(),
        okrProjectLinks: db.prepare('SELECT * FROM okr_project_links ORDER BY key_result_id, project_id').all(),
        okrTaskLinks: db.prepare('SELECT * FROM okr_task_links ORDER BY key_result_id, card_id').all(),
      };
    },

    restore(input) {
      const backup = validateBackupDocument(input);
      try {
        transaction(db, () => {
          db.exec(`
            DELETE FROM okr_task_links;
            DELETE FROM okr_project_links;
            DELETE FROM okr_key_results;
            DELETE FROM okr_objectives;
            DELETE FROM card_changes;
            DELETE FROM project_changes;
            DELETE FROM kanban_card_tags;
            DELETE FROM kanban_card_blockers;
            DELETE FROM kanban_card_history;
            DELETE FROM kanban_card_notes;
            DELETE FROM kanban_cards;
            DELETE FROM kanban_columns;
            DELETE FROM planning_votes;
            DELETE FROM planning_session_projects;
            DELETE FROM planning_sessions;
            DELETE FROM project_moves;
            DELETE FROM projects;
            DELETE FROM team_ownership;
            DELETE FROM teams;
          `);
          const progressTables = Object.entries(PROGRESS_COLLECTIONS).filter(([collection]) => backup[collection] !== undefined).map(([, { table }]) => table);
          for (const table of progressTables) db.exec(`DELETE FROM ${table}`);
          if (db.dialect !== 'postgres' && progressTables.length) db.exec(`DELETE FROM sqlite_sequence WHERE name IN (${progressTables.map((table) => `'${table}'`).join(', ')})`);
          if (db.dialect !== 'postgres') db.exec("DELETE FROM sqlite_sequence WHERE name IN ('projects', 'teams', 'team_ownership', 'project_moves', 'planning_sessions', 'planning_votes', 'kanban_columns', 'kanban_cards', 'kanban_card_notes', 'kanban_card_history', 'project_changes', 'card_changes', 'okr_objectives', 'okr_key_results')");
          db.prepare('UPDATE portfolio_settings SET total_capacity = ? WHERE id = 1').run(backup.totalCapacity);
          insertBackupRows(db, backup);
          db.prepare('UPDATE portfolio_settings SET total_capacity = (SELECT COALESCE(SUM(capacity), 0) FROM teams) WHERE id = 1').run();
          verifyPortfolioConstraints(db);
          if (db.dialect === 'postgres') db.resetSequences();
        });
      } catch (error) {
        throw new Error(`Backup could not be restored: ${error instanceof Error ? error.message : 'invalid data'}`);
      }
      if (db.dialect !== 'postgres') db.exec('PRAGMA optimize');
      return {
        projects: backup.projects.length,
        moves: backup.projectMoves.length,
        planningRooms: backup.planningSessions.length,
        votes: backup.planningVotes.length,
      };
    },
  };
}

const HOUR = 3_600_000;
const COPIES_KEPT = 14;
const COPY_NAME = /^northstar-(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})Z\.db$/;

// The time in a copy's name, or NaN when the name is another file's or holds a date that does not exist.
function copyTime(name) {
  const stamp = COPY_NAME.test(name) ? name.replace(COPY_NAME, '$1:$2:$3.000Z') : '';
  const time = Date.parse(stamp);
  return time >= 0 && new Date(time).toISOString() === stamp ? time : NaN;
}

// A copy is good when SQLite finds no damage and the board's tables are there (an empty file has no damage either).
function checkCopy(file) {
  const copy = new DatabaseSync(file, { readOnly: true });
  try {
    const { integrity_check: result } = copy.prepare('PRAGMA integrity_check').get();
    if (result !== 'ok') throw new Error(`the copy is damaged: ${result}`);
    copy.prepare('SELECT COUNT(*) FROM projects').get();
  } finally { copy.close(); }
}

// SQLite does not force this kind of copy to disk itself; without it a power cut could leave a broken file.
function flushToDisk(file) {
  const handle = openSync(file, 'r+');
  try { fsyncSync(handle); } finally { closeSync(handle); }
}

// Copies the whole SQLite database into `folder` once a day and keeps the newest copies. The folder is
// the only record: a file gets its final name after it passed the check, so every name in it is a good
// copy, and a failed one never touches those. The folder must exist: creating it would hide a wrong path
// or a disk that is not there.
export function createDailyBackup(db, folder, { now = Date.now, log = console } = {}) {
  // A name from the future (the clock was wrong once) would stop the copies until that day: it does not count.
  const copies = () => readdirSync(folder).filter((name) => copyTime(name) <= now()).sort();

  // When the newest good copy was made, or null when there is none or the folder cannot be read.
  function lastBackupAt() {
    try { return new Date(copyTime(copies().at(-1) ?? '')).toISOString(); } catch { return null; }
  }

  function run() {
    const unchecked = join(folder, 'northstar.unchecked');
    try {
      const startedAt = now();
      const last = lastBackupAt();
      if (last && startedAt - Date.parse(last) < 24 * HOUR) return;
      rmSync(unchecked, { force: true });
      writeFileSync(unchecked, '', { mode: 0o600 }); // it holds accounts and token hashes
      db.prepare('VACUUM INTO ?').run(unchecked);
      flushToDisk(unchecked);
      checkCopy(unchecked);
      const name = `northstar-${new Date(startedAt).toISOString().slice(0, 19).replaceAll(':', '-')}Z.db`;
      renameSync(unchecked, join(folder, name));
      log.log(`Daily backup written: ${name}`);
      for (const old of copies().slice(0, -COPIES_KEPT)) rmSync(join(folder, old));
    } catch (error) {
      log.error(`Daily backup failed, trying again in an hour: ${error.message}`);
      try { rmSync(unchecked, { force: true }); } catch { /* the next run removes it */ }
    }
  }

  return {
    lastBackupAt,
    // Looks now and then every hour, so a day missed while the computer slept is made up for.
    start() { run(); setInterval(run, HOUR).unref(); },
  };
}
