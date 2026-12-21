import assert from 'node:assert/strict';
import test from 'node:test';
import { openDatabase } from '../database.mjs';
import { createTeamService } from '../team-service.mjs';
import { createBackupService } from '../backup-service.mjs';
import { createProjectService } from '../project-service.mjs';
import { createPlanningService } from '../planning-service.mjs';

const scores = { impact: 8, urgency: 7, confidence: 5, effort: 5 };

test('team limits apply to placement, transfers, edits, promotions and backup restore', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const teams = createTeamService(db);
  const projects = createProjectService(db);
  const backups = createBackupService(db);
  const [team] = teams.list();
  assert.equal(team.focusLimit, 1);
  const input = { ...scores, team: team.name, status: 'Active' };
  const first = projects.create({ ...input, name: 'First' });
  assert.throws(() => projects.create({ ...input, name: 'Second' }), /Focus Now limit of 1/);
  for (const focusLimit of [-1, 1.5, null, 10000]) assert.throws(() => teams.update(team.id, { focusLimit }), /whole number/);
  teams.update(team.id, { focusLimit: 2 });
  const idea = projects.create({ ...input, name: 'Idea', status: 'Scheduled', scheduleStage: 'Idea' });
  projects.create({ ...input, name: 'Second' });
  projects.update(first.id, { impact: 9 });
  assert.throws(() => projects.promote(idea.id), /Focus Now limit of 2/);
  assert.throws(() => teams.update(team.id, { focusLimit: 1 }), /currently has 2/);
  const other = teams.create({ name: 'Other', focusLimit: 0 });
  assert.throws(() => projects.update(first.id, { team: other.name }), /Focus Now limit of 0/);
  const backup = backups.export();
  teams.update(team.id, { focusLimit: 3 });
  backups.restore(backup);
  assert.equal(teams.list().find((item) => item.id === team.id).focusLimit, 2);
  backup.teams.forEach((row) => delete row.focus_limit);
  assert.throws(() => backups.restore(backup), /Focus Now limit/);
  backup.projects.find((item) => item.id === first.id).impact = 4;
  backups.restore(backup);
  assert.ok(teams.list().every((item) => item.focusLimit === 1));
});

test('planning rooms count existing work and respect custom team limits', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const teams = createTeamService(db);
  const projects = createProjectService(db);
  const rooms = createPlanningService(db);
  const team = teams.create({ name: 'Design', focusLimit: 2 });
  const input = { ...scores, team: team.name, status: 'Active' };
  projects.create({ ...input, name: 'Existing' });
  function plan(name) {
    const project = projects.create({ ...input, name, urgency: 3 });
    const { token, leaderKey } = rooms.create([project.id]);
    const room = rooms.find(token);
    const decision = { ...scores, projectId: project.id, leaderKey };
    rooms.reveal(room, token, decision);
    return rooms.decide(room, token, decision);
  }
  assert.equal(plan('Second').status, 'Closed');
  assert.throws(() => plan('Third'), /cannot be placed in Focus Now/);
});
