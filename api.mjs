import { AuthError, createAuthService } from './auth-service.mjs';
import { applyFilters, DEFAULT_SORT, hasTableParams, paramsToState, sortProjects } from './public/shared/project-table.js';
import { apiTokenAccess, createDataApi } from './data-api.mjs';
import { json, readJson } from './http-utils.mjs';
import { createPlanningService, PlanningError } from './planning-service.mjs';
import { createProjectService, ProjectError } from './project-service.mjs';
import { createTeamService } from './team-service.mjs';
import { createTeamOwnershipService } from './team-ownership-service.mjs';
import { createSsoService } from './sso-service.mjs';
import { createSsoSettings } from './sso-settings.mjs';
import { createKanbanService, KanbanError } from './kanban-service.mjs';
import { ALL_BOARDS } from './public/shared/kanban-boards.js';
import { createViewsService, ViewError } from './views-service.mjs';
import { createProgressService, ProgressError } from './progress-service.mjs';
import { buildSequence, createSequenceService } from './sequence-service.mjs';
import { ConstraintError, createConstraintService } from './constraint-service.mjs';
import { ActivityError, createActivityService } from './activity-service.mjs';
import { createEventsService } from './events-service.mjs';
import { createStandingDecisionService, StandingDecisionError } from './standing-decision-service.mjs';
import { createFailureLimiter, positiveInteger } from './rate-limit.mjs';
import { createNoteService } from './note-service.mjs';
import { createTodoService } from './todo-service.mjs';
import { createOkrService, OkrError } from './okr-service.mjs';
import { readFile } from 'node:fs/promises';

// The docs page reads these two files and nothing else; no part of the request reaches the filesystem.
const DOCS = Object.freeze({
  api: new URL('./docs/api.md', import.meta.url),
  mcp: new URL('./mcp/README.md', import.meta.url),
});

// Lookup filters from the query string; absent parameters are left out.
// Requests that never change projects, the board or teams; every other committed write is published.
const UNPUBLISHED_PATHS = ['/api/auth/', '/api/users', '/api/admin/', '/api/api-token', '/api/events', '/api/todos', '/api/notes', '/api/memory', '/api/progress'];
const isPublishedWrite = (req, res, url) => !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && res.statusCode < 300
  && !UNPUBLISHED_PATHS.some((path) => url.pathname.startsWith(path));

function lookupParams(url, names) {
  return Object.fromEntries(names.filter((name) => url.searchParams.has(name)).map((name) => [name, url.searchParams.get(name)]));
}

export function createApi(db, { apiToken = process.env.API_TOKEN, tokenFailuresPerMinute = process.env.TOKEN_AUTH_FAILURES_PER_MINUTE, lastBackupAt = () => undefined } = {}) {
  const tokenFailures = createFailureLimiter({ limit: positiveInteger(tokenFailuresPerMinute, 10) });
  const loginFailures = createFailureLimiter({ limit: positiveInteger(process.env.LOGIN_FAILURES_PER_MINUTE, 5) });
  const loginAddressFailures = createFailureLimiter({ limit: positiveInteger(process.env.LOGIN_IP_FAILURES_PER_MINUTE, 20) });
  const ssoSettings = createSsoSettings(db);
  let ssoConfig = ssoSettings.load();
  const auth = createAuthService(db, { signupAllowed: () => ssoConfig.signupAllowed === true, secureCookies: () => ssoConfig.publicUrl?.startsWith('https:') });
  let sso = createSsoService(db, auth, ssoConfig);
  const planning = createPlanningService(db);
  const projects = createProjectService(db);
  const teams = createTeamService(db);
  const ownership = createTeamOwnershipService(db);
  const kanban = createKanbanService(db);
  const views = createViewsService(db);
  const progress = createProgressService(db);
  const sequence = createSequenceService(db, kanban);
  const constraints = createConstraintService(db);
  const notes = createNoteService(db);
  const todos = createTodoService(db);
  const okrs = createOkrService(db);
  const activity = createActivityService(db);
  const standingDecisions = createStandingDecisionService(db);
  const events = createEventsService({ projects, kanban, teams, sequence, constraints, ownership, standingDecisions });
  const dataApi = createDataApi(db, projects, { apiToken });
  const requireUser = (req) => { const user = auth.userForRequest(req); if (!user) throw new AuthError(401, 'Authentication is required.'); return user; };
  const requireAdmin = (req) => { const user = requireUser(req); if (user.role !== 'admin') throw new AuthError(403, 'Admin access is required.'); return user; };
  const teamIdForName = (name) => db.prepare('SELECT id FROM teams WHERE name = ? COLLATE NOCASE').get(name)?.id;
  const canManageTeam = (user, teamId) => user.role === 'admin' || (user.role === 'team_manager' && user.teamIds.includes(teamId));
  const canEditTeamBoard = (user, teamId) => user.role === 'admin' || user.teamIds.includes(teamId);
  const requireTeamManager = (user, teamId) => { if (!canManageTeam(user, teamId)) throw new AuthError(403, 'Team manager access is required.'); };
  const requireBoardMember = (user, teamId) => { if (!canEditTeamBoard(user, teamId)) throw new AuthError(403, 'Team membership is required.'); };

  async function handle(req, res, url) {
    try {
      if (url.pathname === '/todos.html' || url.pathname === '/notes.html') {
        res.setHeader('cache-control', 'no-store');
        if (auth.disabled || !auth.userForRequest(req)) {
          res.writeHead(302, { location: `/login.html?returnTo=${encodeURIComponent(url.pathname)}` });
          res.end();
          return true;
        }
        return false;
      }
      const personal = url.pathname.match(/^\/api\/(todos|notes)(?:\/(.*))?$/);
      if (personal) {
        const service = personal[1] === 'notes' ? notes : todos;
        res.setHeader('cache-control', 'no-store');
        const user = requireUser(req);
        if (auth.disabled || !user.id) throw new AuthError(401, 'Sign in to use your personal workspace.');
        // A draft in an old tab must never be saved to a newly signed-in account.
        if (service === notes && req.headers['x-notes-owner'] && req.headers['x-notes-owner'] !== String(user.id)) {
          throw new AuthError(409, 'Account changed. Reload your notes.');
        }
        const limit = service === notes ? 310_000 : undefined;
        const id = personal[2];
        if (id !== undefined && !/^[A-Za-z0-9-]+$/.test(id)) return json(res, 404, { error: 'Not found.' }), true;
        if (req.method === 'GET' && !id) return json(res, 200, service.list(user.id)), true;
        if (req.method === 'POST' && !id) return json(res, 201, service.create(user.id, await readJson(req, limit))), true;
        if (service === todos && req.method === 'POST' && id === 'clear-completed') {
          todos.clearCompleted(user.id, (await readJson(req))?.ids);
          res.writeHead(204);
          res.end();
          return true;
        }
        if (req.method === 'PUT' && id) return json(res, 200, service.update(user.id, id, await readJson(req, limit))), true;
        if (req.method === 'DELETE' && id) { service.delete(user.id, id); res.writeHead(204); res.end(); return true; }
        return json(res, 405, { error: 'Method not allowed.' }), true;
      }
      // Too many unknown bearer tokens from one address within a minute locks that address out of token auth.
      const bearer = url.pathname.startsWith('/api/') && /^Bearer /i.test(String(req.headers.authorization || ''));
      const clientIp = req.socket.remoteAddress || '';
      if (bearer) {
        const retryAfter = tokenFailures.retryAfter(clientIp);
        if (retryAfter) {
          res.setHeader('retry-after', String(retryAfter));
          return json(res, 429, { error: 'Too many failed API token attempts. Try again later.' }), true;
        }
      }
      const bearerAccess = bearer ? apiTokenAccess(db, req, { apiToken }) : null;
      if (bearer && !bearerAccess) tokenFailures.fail(clientIp);
      const memory = url.pathname.match(/^\/api\/memory(?:\/([A-Za-z0-9-]+))?$/);
      if (memory) {
        res.setHeader('cache-control', 'no-store');
        if (!bearerAccess) throw new AuthError(401, 'A valid bearer token is required.');
        const owner = bearerAccess.createdBy?.id;
        if (auth.disabled || !bearerAccess.tokenId || !owner) throw new AuthError(403, 'Memory requires a named token created by a signed-in user.');
        const id = memory[1];
        if (req.method === 'GET') {
          const result = id ? notes.getMemory(owner, id) : notes.searchMemory(owner, url.searchParams.get('q') ?? '');
          return json(res, 200, result), true;
        }
        if (bearerAccess.scope !== 'write') throw new AuthError(403, 'This API token is read-only.');
        if (req.method === 'POST' && !id) {
          const input = await readJson(req, 310_000);
          return json(res, 201, notes.create(owner, { ...input, agentMemory: true })), true;
        }
        if (req.method === 'PUT' && id) {
          return json(res, 200, notes.update(owner, id, await readJson(req, 310_000), { memoryOnly: true })), true;
        }
        return json(res, 405, { error: 'Method not allowed.' }), true;
      }
      if (url.pathname === '/api/token/self') {
        if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed.' }), true;
        if (!bearerAccess) {
          res.setHeader('www-authenticate', 'Bearer realm="Northstar API"');
          return json(res, 401, { error: 'A valid bearer token is required.' }), true;
        }
        res.setHeader('cache-control', 'no-store');
        const { name, scope, createdBy } = bearerAccess;
        return json(res, 200, { name, scope, createdBy }), true;
      }
      const kanbanPath = url.pathname === '/api/kanban' || url.pathname.startsWith('/api/kanban/');
      if (kanbanPath) res.setHeader('cache-control', 'no-store');
      if (url.pathname === '/api/admin/sso') {
        requireAdmin(req);
        res.setHeader('cache-control', 'no-store');
        if (req.method === 'GET') return json(res, 200, ssoSettings.view()), true;
        if (req.method === 'PUT') {
          ssoConfig = ssoSettings.save(await readJson(req, 500_000));
          sso = createSsoService(db, auth, ssoConfig);
          return json(res, 200, ssoSettings.view()), true;
        }
        return json(res, 405, { error: 'Method not allowed.' }), true;
      }
      if (await sso.handle(req, res, url)) return true;
      if (url.pathname === '/api/auth/status' && req.method === 'GET') return json(res, 200, { setupRequired: auth.setupRequired(), authenticated: Boolean(auth.userForRequest(req)), ssoProviders: sso.providers(), signupAllowed: auth.signupAllowed() }), true;
      if (url.pathname === '/api/auth/setup' && req.method === 'POST') return json(res, 201, auth.setup(await readJson(req), req, res)), true;
      if (url.pathname === '/api/auth/signup' && req.method === 'POST') return json(res, 201, auth.signup(await readJson(req), req, res)), true;
      if (url.pathname === '/api/auth/login' && req.method === 'POST') {
        // Failed passwords are limited per address and username, and per address across usernames.
        const input = await readJson(req);
        const userKey = `${clientIp}\n${String(input.username || '').trim().toLowerCase()}`;
        const retryAfter = Math.max(loginFailures.retryAfter(userKey), loginAddressFailures.retryAfter(clientIp));
        if (retryAfter) {
          res.setHeader('retry-after', String(retryAfter));
          return json(res, 429, { error: 'Too many failed sign-in attempts. Try again later.' }), true;
        }
        try {
          const user = auth.login(input, req, res);
          loginFailures.reset(userKey);
          return json(res, 200, user), true;
        } catch (error) {
          if (error instanceof AuthError && error.status === 401) { loginFailures.fail(userKey); loginAddressFailures.fail(clientIp); }
          throw error;
        }
      }
      if (url.pathname === '/api/auth/logout' && req.method === 'POST') { auth.logout(req, res); return json(res, 200, { ok: true }), true; }
      if (url.pathname === '/api/auth/me' && req.method === 'GET') return json(res, 200, requireUser(req)), true;
      if (url.pathname.startsWith('/api/docs/')) {
        requireUser(req);
        const name = url.pathname.slice('/api/docs/'.length);
        if (!Object.hasOwn(DOCS, name)) return json(res, 404, { error: 'Document not found.' }), true;
        if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed.' }), true;
        res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' });
        res.end(await readFile(DOCS[name], 'utf8'));
        return true;
      }

      const usersMatch = url.pathname.match(/^\/api\/users(?:\/(\d+))?$/);
      if (usersMatch) {
        const currentUser = requireUser(req);
        const id = usersMatch[1] ? Number(usersMatch[1]) : null;
        if (req.method === 'GET' && !id && ['admin', 'team_manager'].includes(currentUser.role)) return json(res, 200, auth.listUsers()), true;
        if (currentUser.role !== 'admin') throw new AuthError(403, 'Admin access is required.');
        if (req.method === 'POST' && !id) return json(res, 201, auth.createUser(await readJson(req))), true;
        if (req.method === 'PUT' && id) return json(res, 200, auth.updateUser(id, await readJson(req), currentUser)), true;
        if (req.method === 'DELETE' && id) { auth.deleteUser(id, currentUser); res.writeHead(204); res.end(); return true; }
        return json(res, 405, { error: 'Method not allowed.' }), true;
      }

      // Planning-room URLs are scoped capability links for invited participants.
      const sessionMatch = url.pathname.match(/^\/api\/sessions\/([A-Za-z0-9_-]+)(?:\/(votes|reveal|decide))?$/);
      if (sessionMatch) {
        const [, token, action] = sessionMatch;
        const session = planning.find(token);
        if (!session) return json(res, 404, { error: 'Planning room not found.' }), true;
        if (!session.guest_access) requireUser(req);
        if (req.method === 'GET' && !action) return json(res, 200, planning.payload(token, String(url.searchParams.get('voterToken') || '').slice(0, 80))), true;
        if (req.method === 'POST' && action) {
          const input = await readJson(req);
          const result = action === 'votes' ? planning.vote(session, token, input) : action === 'reveal' ? planning.reveal(session, token, input) : planning.decide(session, token, input);
          return json(res, 200, result), true;
        }
        return json(res, 405, { error: 'Method not allowed.' }), true;
      }

      const sessionUser = auth.userForRequest(req);
      const projectsPath = /^\/api\/projects(?:\/(?:\d+(?:\/moves|\/promote)?|upsert))?$/.test(url.pathname);
      const teamsPath = /^\/api\/(?:teams(?:\/\d+(?:\/ownership(?:\/\d+)?)?)?|capacity)$/.test(url.pathname);
      const viewsPath = /^\/api\/views(?:\/\d+)?$/.test(url.pathname);
      const progressPath = url.pathname === '/api/progress' || url.pathname.startsWith('/api/progress/');
      const sequencePath = ['/api/sequence', '/api/sequence/runs', '/api/sequence/settings'].includes(url.pathname);
      const constraintsPath = /^\/api\/constraints(?:\/upsert|\/\d+(?:\/stage)?)?$/.test(url.pathname);
      const standingDecisionsMatch = url.pathname.match(/^\/api\/standing-decisions(?:\/(propose)|\/(\d+)(?:\/(answer|undo))?)?$/);
      const tokenPath = kanbanPath || projectsPath || teamsPath || viewsPath || progressPath || sequencePath || constraintsPath || standingDecisionsMatch || ['/api/activity', '/api/events', '/api/version'].includes(url.pathname);
      const tokenAccess = tokenPath ? bearerAccess : null;
      if (tokenAccess?.scope === 'read' && req.method !== 'GET') throw new AuthError(403, 'This API token is read-only.');
      // Tokens belong to no team: a write token acts as an admin, a read token as a read-only viewer.
      const tokenUser = tokenAccess ? { id: 0, username: tokenAccess.name, role: tokenAccess.scope === 'write' ? 'admin' : 'read_only', teamIds: [] } : null;
      const user = tokenUser || sessionUser;
      if (await dataApi(req, res, url, sessionUser)) return true;
      if (!url.pathname.startsWith('/api/')) return false;
      if (tokenPath) {
        if (!user) {
          res.setHeader('www-authenticate', `Bearer realm="Northstar ${kanbanPath ? 'kanban' : 'projects'} API"`);
          throw new AuthError(401, 'Authentication is required.');
        }
      } else requireUser(req);
      const requireUserAdmin = () => { if (user.role !== 'admin') throw new AuthError(403, 'Admin access is required.'); };
      const okrMatch = url.pathname.match(/^\/api\/okrs(?:\/(options|\d+)(?:\/(key-results)(?:\/(\d+)(?:\/(projects|tasks)(?:\/(\d+))?)?)?)?)?$/);
      if (okrMatch) {
        res.setHeader('cache-control', 'no-store');
        const [, first, section, resultId, linkType, linkedId] = okrMatch;
        if (req.method === 'GET' && !first) return json(res, 200, okrs.list(user)), true;
        if (req.method === 'GET' && first === 'options') return json(res, 200, okrs.options(user)), true;
        if (user.role === 'read_only') throw new AuthError(403, 'Editing OKRs requires a team manager or admin account.');
        if (req.method === 'POST' && !first) return json(res, 201, { id: okrs.createObjective(await readJson(req)) }), true;
        if (req.method === 'PUT' && first && !section) { okrs.updateObjective(first, await readJson(req)); return json(res, 200, { ok: true }), true; }
        if (req.method === 'DELETE' && first && !section) { okrs.deleteObjective(first); res.writeHead(204); res.end(); return true; }
        if (req.method === 'POST' && section && !resultId) return json(res, 201, { id: okrs.createResult(first, await readJson(req)) }), true;
        if (req.method === 'PUT' && resultId && !linkType) { okrs.updateResult(first, resultId, await readJson(req)); return json(res, 200, { ok: true }), true; }
        if (req.method === 'DELETE' && resultId && !linkType) { okrs.deleteResult(first, resultId); res.writeHead(204); res.end(); return true; }
        if (req.method === 'POST' && linkType && !linkedId) { okrs.link(first, resultId, linkType, (await readJson(req)).id, user); return json(res, 201, { ok: true }), true; }
        if (req.method === 'DELETE' && linkType && linkedId) { okrs.unlink(first, resultId, linkType, linkedId, user); res.writeHead(204); res.end(); return true; }
        return json(res, 405, { error: 'Method not allowed.' }), true;
      }
      if (progressPath) {
        res.setHeader('cache-control', 'no-store');
        // Anyone signed in (or any token) reads progress; writes take an admin or a write token.
        const write = () => { requireUserAdmin(); return { actor: user.username }; };
        const range = () => ({ from: url.searchParams.get('from') ?? undefined, to: url.searchParams.get('to') ?? undefined });
        const path = url.pathname.slice('/api/progress'.length);
        const reportMatch = path.match(/^\/reports\/([^/]+)$/);
        const defMatch = path.match(/^\/metric-defs\/([^/]+)$/);
        const milestoneMatch = path.match(/^\/milestones\/(\d+)$/);
        if (path === '/metrics') {
          if (req.method === 'GET') return json(res, 200, progress.listMetrics({ ...range(), keys: url.searchParams.get('keys') ?? undefined })), true;
          if (req.method === 'PUT') { const options = write(); return json(res, 200, progress.recordMetrics(await readJson(req, 500_000), options)), true; }
        } else if (path === '/metric-defs') {
          if (req.method === 'GET') return json(res, 200, progress.listDefs()), true;
        } else if (defMatch) {
          if (req.method === 'DELETE') { const options = write(); return json(res, 200, progress.removeMetric(decodeURIComponent(defMatch[1]), options)), true; }
          if (req.method === 'PUT') {
            const options = write();
            const result = progress.defineMetric(decodeURIComponent(defMatch[1]), await readJson(req), options);
            return json(res, result.created ? 201 : 200, result), true;
          }
        } else if (path === '/reports') {
          if (req.method === 'GET') return json(res, 200, progress.listReports(range())), true;
        } else if (reportMatch) {
          const date = decodeURIComponent(reportMatch[1]);
          if (req.method === 'GET') return json(res, 200, progress.getReport(date)), true;
          if (req.method === 'PUT') {
            const options = write();
            const result = progress.upsertReport(date, await readJson(req, 500_000), options);
            return json(res, result.created ? 201 : 200, result), true;
          }
        } else if (path === '/milestones') {
          if (req.method === 'GET') return json(res, 200, progress.listMilestones({ ...range(), metricKey: url.searchParams.get('metricKey') || undefined })), true;
          if (req.method === 'PUT') {
            const options = write();
            const result = progress.addMilestone(await readJson(req), options);
            return json(res, result.created ? 201 : 200, result), true;
          }
        } else if (milestoneMatch) {
          if (req.method === 'DELETE') { const options = write(); progress.deleteMilestone(Number(milestoneMatch[1]), options); res.writeHead(204); res.end(); return true; }
        } else if (path === '/settings') {
          if (req.method === 'GET') return json(res, 200, progress.settings()), true;
          if (req.method === 'PUT') { write(); return json(res, 200, progress.saveSettings(await readJson(req))), true; }
        } else if (path === '/needs-you') {
          // The count and first three cards of the board column chosen in the settings, in board order.
          if (req.method === 'GET') {
            const { teamId, columnId } = progress.settings().needsYou;
            const column = columnId ? db.prepare('SELECT k.name AS columnName, t.name AS teamName FROM kanban_columns k JOIN teams t ON t.id = k.team_id WHERE k.id = ?').get(columnId) : null;
            if (!column) return json(res, 200, { configured: false, count: 0, items: [] }), true;
            const cards = kanban.list({ includeHidden: user.role === 'admin' || canManageTeam(user, teamId), teamId }).cards.filter((card) => card.columnId === columnId);
            const items = cards.slice(0, 3).map(({ id, title, assignee, externalUrl, nextStep }) => ({ id, title, assignee, externalUrl, nextStep }));
            return json(res, 200, { configured: true, teamId, columnId, ...column, count: cards.length, items }), true;
          }
        } else if (path === '/export') {
          if (req.method === 'GET') return json(res, 200, progress.export()), true;
        } else return json(res, 404, { error: 'Not found.' }), true;
        return json(res, 405, { error: 'Method not allowed.' }), true;
      }
      if (viewsPath) {
        // A view belongs to a person: the signed-in user, or the user who created the API token.
        const ownerId = tokenAccess ? tokenAccess.createdBy?.id : user.id;
        if (!ownerId) throw new ViewError(400, 'Saved views need a user: use a session or an API token created by a user.');
        const viewId = Number(url.pathname.split('/')[3]) || null;
        if (req.method === 'GET' && !viewId) return json(res, 200, views.list(ownerId)), true;
        if (req.method === 'GET' && viewId) return json(res, 200, views.get(ownerId, viewId)), true;
        if (req.method === 'POST' && !viewId) return json(res, 201, views.create(ownerId, await readJson(req))), true;
        if (req.method === 'PUT' && viewId) return json(res, 200, views.update(ownerId, viewId, await readJson(req))), true;
        if (req.method === 'DELETE' && viewId) { views.delete(ownerId, viewId); res.writeHead(204); res.end(); return true; }
        return json(res, 405, { error: 'Method not allowed.' }), true;
      }
      // ?teamId=all reads every board at once; card calls then use each card's own team.
      // Kanban boards belong to teams. A request names its board with ?teamId; without it, list and
      // column calls use the first team's board, and card calls use the card's own team.
      const allBoards = url.searchParams.get('teamId') === ALL_BOARDS;
      const requestedTeamId = Number(url.searchParams.get('teamId')) || null;
      const boardTeamId = requestedTeamId || db.prepare('SELECT id FROM teams ORDER BY id LIMIT 1').get()?.id;
      if (kanbanPath && !db.prepare('SELECT 1 FROM teams WHERE id = ?').get(boardTeamId)) throw new KanbanError(404, 'Team board not found.');
      const teamForCard = (cardId) => requestedTeamId || db.prepare('SELECT team_id AS teamId FROM kanban_cards WHERE id = ?').get(cardId)?.teamId || boardTeamId;
      const teamForColumn = (columnId) => requestedTeamId || db.prepare('SELECT team_id AS teamId FROM kanban_columns WHERE id = ?').get(Number(columnId))?.teamId || boardTeamId;
      const canSeeHiddenOn = (teamId) => user.role === 'admin' || canManageTeam(user, teamId);
      const requireKanbanManager = () => requireTeamManager(user, boardTeamId);
      const requireVisibleCard = (id, teamId) => kanban.getCard(id, { includeHidden: canSeeHiddenOn(teamId), teamId });
      const refuseHiddenProject = (input, teamId) => {
        if (!canSeeHiddenOn(teamId) && input.projectId && projects.isHidden(Number(input.projectId))) throw new KanbanError(404, 'Project not found.');
      };

      if (url.pathname === '/api/events') {
        if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed.' }), true;
        events.subscribe(req, res, { includeHidden: user.role === 'admin', lastEventId: req.headers['last-event-id'] });
        return true;
      }
      if (url.pathname === '/api/version') {
        if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed.' }), true;
        res.setHeader('cache-control', 'no-store');
        return json(res, 200, { version: events.version(user.role === 'admin'), lastBackupAt: lastBackupAt() }), true;
      }
      if (url.pathname === '/api/activity') {
        if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed.' }), true;
        res.setHeader('cache-control', 'no-store');
        const query = { since: url.searchParams.get('since') ?? undefined, limit: url.searchParams.get('limit') ?? undefined };
        return json(res, 200, activity.list(query, { includeHidden: user.role === 'admin' })), true;
      }
      // The sequence reads every board the viewer can see; a run writes cards as a card update would.
      if (url.pathname === '/api/sequence') {
        if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed.' }), true;
        res.setHeader('cache-control', 'no-store');
        const visibleTeams = teams.list({ includeHidden: user.role === 'admin' }).map(({ id, name }) => ({ id, name, includeHidden: canSeeHiddenOn(id) }));
        const board = kanban.listAll({ teams: visibleTeams, archived: 'include' });
        const columnNames = new Map(board.columns.map((column) => [column.key, column.name]));
        const cards = board.cards.map((card) => ({ ...card, columnName: columnNames.get(card.columnKey) ?? '' }));
        const [latest = null, previous = null] = sequence.latestRuns();
        const mine = ['1', 'true'].includes(url.searchParams.get('mine') ?? '');
        return json(res, 200, { ...buildSequence({ cards, latest, previous, viewer: user.username, mine }), designUrl: sequence.settings().designUrl }), true;
      }
      // The constraint register: anyone signed in (or any token) reads it; writes take an admin or a
      // write token, as Progress does. Linked cards are the ones the viewer can see.
      if (constraintsPath) {
        res.setHeader('cache-control', 'no-store');
        const path = url.pathname.slice('/api/constraints'.length);
        const stageMatch = path.match(/^\/(\d+)\/stage$/);
        const idMatch = path.match(/^\/(\d+)$/);
        if (path === '') {
          if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed.' }), true;
          const visibleTeams = teams.list({ includeHidden: user.role === 'admin' }).map(({ id, name }) => ({ id, name, includeHidden: canSeeHiddenOn(id) }));
          const board = kanban.listAll({ teams: visibleTeams, archived: 'include' });
          const columnNames = new Map(board.columns.map((column) => [column.key, column.name]));
          const cards = board.cards.map((card) => ({ ...card, columnName: columnNames.get(card.columnKey) ?? '' }));
          return json(res, 200, constraints.register({ cards })), true;
        }
        if (idMatch) {
          if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed.' }), true;
          return json(res, 200, constraints.get(Number(idMatch[1]))), true;
        }
        if (path === '/upsert') {
          if (req.method !== 'PUT') return json(res, 405, { error: 'Method not allowed.' }), true;
          requireUserAdmin();
          const result = constraints.upsert(await readJson(req), { actor: user.username });
          return json(res, result.created ? 201 : 200, result), true;
        }
        if (stageMatch) {
          if (req.method !== 'PUT') return json(res, 405, { error: 'Method not allowed.' }), true;
          requireUserAdmin();
          return json(res, 200, constraints.setStage(Number(stageMatch[1]), await readJson(req), { actor: user.username })), true;
        }
      }
      // Standing decisions: anyone signed in (or any token) reads them; an admin or a write token proposes
      // one. A signed-in person answers with a click; a token can only record an answer given in chat.
      if (standingDecisionsMatch) {
        res.setHeader('cache-control', 'no-store');
        const [, propose, idText, action] = standingDecisionsMatch;
        const id = Number(idText);
        if (req.method !== (propose || action ? 'PUT' : 'GET')) return json(res, 405, { error: 'Method not allowed.' }), true;
        if (propose) {
          requireUserAdmin();
          const result = standingDecisions.propose(await readJson(req), { actor: user.username });
          return json(res, result.created ? 201 : 200, result), true;
        }
        if (!action) return json(res, 200, idText ? standingDecisions.get(id) : { decisions: standingDecisions.list(lookupParams(url, ['state', 'topic', 'words'])) }), true;
        if (user.role === 'read_only') throw new AuthError(403, 'A read-only account cannot answer.');
        if (action === 'undo' && tokenAccess) throw new AuthError(403, 'Only a signed-in person can undo an answer.');
        return json(res, 200, standingDecisions[action](id, await readJson(req), { actor: user.username, person: !tokenAccess })), true;
      }
      if (url.pathname === '/api/sequence/settings') {
        res.setHeader('cache-control', 'no-store');
        if (req.method === 'GET') return json(res, 200, sequence.settings()), true;
        if (req.method === 'PUT') { requireUserAdmin(); return json(res, 200, sequence.saveSettings(await readJson(req))), true; }
        return json(res, 405, { error: 'Method not allowed.' }), true;
      }
      if (url.pathname === '/api/sequence/runs') {
        if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed.' }), true;
        const input = await readJson(req, 500_000);
        const result = sequence.recordRun(input, { canEdit: (card) => { requireBoardMember(user, card.teamId); requireVisibleCard(card.id, card.teamId); } });
        return json(res, 201, result), true;
      }
      if (url.pathname === '/api/kanban') {
        const archived = url.searchParams.get('archived') ?? undefined;
        if (req.method === 'GET' && allBoards) {
          const visibleTeams = teams.list({ includeHidden: user.role === 'admin' }).map(({ id, name }) => ({ id, name, includeHidden: canSeeHiddenOn(id) }));
          return json(res, 200, kanban.listAll({ teams: visibleTeams, archived })), true;
        }
        if (req.method === 'GET') return json(res, 200, kanban.list({ includeHidden: canSeeHiddenOn(boardTeamId), teamId: boardTeamId, archived })), true;
        return json(res, 405, { error: 'Method not allowed.' }), true;
      }
      if (url.pathname === '/api/kanban/report') {
        if (req.method === 'GET') return json(res, 200, kanban.report({ includeHidden: canSeeHiddenOn(boardTeamId), teamId: boardTeamId })), true;
        return json(res, 405, { error: 'Method not allowed.' }), true;
      }
      if (url.pathname === '/api/kanban/projects') {
        if (req.method === 'GET' && allBoards) {
          const names = new Map(teams.list().map((team) => [team.name.toLocaleLowerCase(), team.id]));
          return json(res, 200, projects.list({ includeHidden: true })
            .filter((p) => names.has(p.team.toLocaleLowerCase()) && (!p.hiddenFromReadOnly || canSeeHiddenOn(names.get(p.team.toLocaleLowerCase()))))
            .map(({ id, projectId, name, status, archived, team }) => ({ id, projectId, name, status, archived, team }))), true;
        }
        if (req.method === 'GET') { const teamName = db.prepare('SELECT name FROM teams WHERE id = ?').get(boardTeamId).name; return json(res, 200, projects.list({ includeHidden: user.role === 'admin' || canManageTeam(user, boardTeamId) }).filter((p) => p.team.toLocaleLowerCase() === teamName.toLocaleLowerCase()).map(({ id, projectId, name, status, archived, team }) => ({ id, projectId, name, status, archived, team }))), true; }
        return json(res, 405, { error: 'Method not allowed.' }), true;
      }
      const columnMatch = url.pathname.match(/^\/api\/kanban\/columns(?:\/(\d+))?$/);
      if (columnMatch) {
        requireKanbanManager();
        const id = columnMatch[1] ? Number(columnMatch[1]) : null;
        if (req.method === 'POST' && !id) return json(res, 201, kanban.createColumn({ ...await readJson(req), teamId: boardTeamId })), true;
        if (req.method === 'PUT' && id) return json(res, 200, kanban.updateColumn(id, { ...await readJson(req), teamId: boardTeamId })), true;
        if (req.method === 'DELETE' && id) { kanban.deleteColumn(id, boardTeamId); res.writeHead(204); res.end(); return true; }
        return json(res, 405, { error: 'Method not allowed.' }), true;
      }
      const cardMatch = url.pathname.match(/^\/api\/kanban\/cards(?:\/(\d+))?$/);
      const historyMatch = url.pathname.match(/^\/api\/kanban\/cards\/(\d+)\/history$/);
      if (historyMatch) {
        if (req.method === 'GET') { const teamId = teamForCard(Number(historyMatch[1])); return json(res, 200, kanban.history(Number(historyMatch[1]), { includeHidden: canSeeHiddenOn(teamId), teamId })), true; }
        return json(res, 405, { error: 'Method not allowed.' }), true;
      }
      const noteMatch = url.pathname.match(/^\/api\/kanban\/cards\/(\d+)\/notes(?:\/(\d+))?$/);
      if (noteMatch) {
        const cardId = Number(noteMatch[1]);
        const noteId = noteMatch[2] ? Number(noteMatch[2]) : null;
        const noteTeamId = teamForCard(cardId);
        if (req.method === 'GET' && !noteId) return json(res, 200, kanban.listNotes(cardId, { includeHidden: canSeeHiddenOn(noteTeamId), teamId: noteTeamId })), true;
        requireBoardMember(user, noteTeamId);
        requireVisibleCard(cardId, noteTeamId);
        if (req.method === 'POST' && !noteId) return json(res, 201, kanban.createNote(cardId, { ...await readJson(req), teamId: noteTeamId })), true;
        if (req.method === 'DELETE' && noteId) { kanban.deleteNote(cardId, noteId, noteTeamId); res.writeHead(204); res.end(); return true; }
        return json(res, 405, { error: 'Method not allowed.' }), true;
      }
      if (url.pathname === '/api/kanban/cards/upsert') {
        requireUserAdmin();
        if (req.method !== 'PUT') return json(res, 405, { error: 'Method not allowed.' }), true;
        const result = kanban.upsertCard(await readJson(req), { key: url.searchParams.get('key') ?? 'externalUrl', actor: user.username });
        return json(res, result.created ? 201 : 200, result), true;
      }
      if (url.pathname === '/api/kanban/cards/ranks') {
        if (req.method !== 'PUT') return json(res, 405, { error: 'Method not allowed.' }), true;
        const input = await readJson(req);
        // Each card is checked as a single-card update would be: board member of its team, card visible.
        const ranks = kanban.setRanks(input?.ranks, { canEdit: (item) => { requireBoardMember(user, item.teamId); requireVisibleCard(item.id, item.teamId); } });
        return json(res, 200, { ranks }), true;
      }
      if (cardMatch) {
        const id = cardMatch[1] ? Number(cardMatch[1]) : null;
        if (req.method === 'GET' && id) { const teamId = teamForCard(id); return json(res, 200, kanban.getCard(id, { includeHidden: canSeeHiddenOn(teamId), teamId })), true; }
        if (req.method === 'GET') return json(res, 200, kanban.findCards({ ...lookupParams(url, ['key', 'externalUrl', 'projectId', 'decision', 'tag', 'source', 'archived', 'sort']), includeHidden: user.role === 'admin' })), true;
        if (req.method === 'POST' && !id) {
          const input = await readJson(req);
          const teamId = teamForColumn(input?.columnId);
          requireBoardMember(user, teamId);
          refuseHiddenProject(input, teamId);
          return json(res, 201, kanban.createCard({ ...input, teamId })), true;
        }
        const cardTeamId = id ? teamForCard(id) : boardTeamId;
        requireBoardMember(user, cardTeamId);
        if (id) requireVisibleCard(id, cardTeamId);
        if (req.method === 'PUT' && id) {
          const input = await readJson(req);
          refuseHiddenProject(input, cardTeamId);
          return json(res, 200, kanban.updateCard(id, { ...input, teamId: cardTeamId }, { actor: user.username })), true;
        }
        if (req.method === 'DELETE' && id) { kanban.deleteCard(id, cardTeamId); res.writeHead(204); res.end(); return true; }
        return json(res, 405, { error: 'Method not allowed.' }), true;
      }

      if (url.pathname === '/api/capacity') {
        if (req.method === 'GET') return json(res, 200, projects.capacity({ includeHidden:user.role === 'admin' })), true;
        requireUserAdmin();
        if (req.method !== 'PUT') return json(res, 405, { error: 'Method not allowed.' }), true;
        return json(res, 200, projects.setCapacity(await readJson(req))), true;
      }

      const ownershipMatch = url.pathname.match(/^\/api\/teams\/(\d+)\/ownership(?:\/(\d+))?$/);
      if (ownershipMatch) {
        res.setHeader('cache-control', 'no-store');
        const teamId = Number(ownershipMatch[1]);
        const itemId = ownershipMatch[2] ? Number(ownershipMatch[2]) : null;
        if (req.method === 'GET' && !itemId) return json(res, 200, ownership.list(teamId)), true;
        requireTeamManager(user, teamId);
        if (req.method === 'POST' && !itemId) return json(res, 201, ownership.create(teamId, await readJson(req))), true;
        if (req.method === 'PUT' && itemId) {
          const input = await readJson(req);
          if (input.teamId !== undefined && input.teamId !== teamId) requireTeamManager(user, input.teamId);
          return json(res, 200, ownership.update(teamId, itemId, input)), true;
        }
        if (req.method === 'DELETE' && itemId) { ownership.delete(teamId, itemId); res.writeHead(204); res.end(); return true; }
        return json(res, 405, { error: 'Method not allowed.' }), true;
      }

      const membersMatch = url.pathname.match(/^\/api\/teams\/(\d+)\/members(?:\/(\d+))?$/);
      if (membersMatch) {
        const teamId = Number(membersMatch[1]);
        const memberId = membersMatch[2] ? Number(membersMatch[2]) : null;
        if (req.method === 'GET' && !memberId) return json(res, 200, teams.members(teamId)), true;
        requireTeamManager(user, teamId);
        if (req.method === 'POST' && !memberId) return json(res, 201, teams.addMember(teamId, Number((await readJson(req)).userId))), true;
        if (req.method === 'DELETE' && memberId) { teams.removeMember(teamId, memberId); res.writeHead(204); res.end(); return true; }
        return json(res, 405, { error: 'Method not allowed.' }), true;
      }

      const teamMatch = url.pathname.match(/^\/api\/teams(?:\/(\d+))?$/);
      if (teamMatch) {
        const id = teamMatch[1] ? Number(teamMatch[1]) : null;
        if (req.method === 'GET' && !id) return json(res, 200, teams.list({ includeHidden:user.role === 'admin' })), true;
        // Creating and deleting teams stays with admins (or a write token); a team's manager may rename it or set its capacity.
        if (req.method === 'POST' || req.method === 'DELETE') requireUserAdmin();
        else requireTeamManager(user, id);
        if (req.method === 'POST' && !id) return json(res, 201, teams.create(await readJson(req))), true;
        if (req.method === 'PUT' && id) return json(res, 200, teams.update(id, await readJson(req))), true;
        if (req.method === 'DELETE' && id) { teams.delete(id); res.writeHead(204); res.end(); return true; }
        return json(res, 405, { error: 'Method not allowed.' }), true;
      }

      if (url.pathname === '/api/planning-sessions') {
        requireAdmin(req);
        if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed.' }), true;
        const input = await readJson(req);
        return json(res, 201, planning.create(Array.isArray(input.projectIds) ? input.projectIds : [], { guestAccess:input.guestAccess !== false })), true;
      }
      const createSessionMatch = url.pathname.match(/^\/api\/projects\/(\d+)\/sessions$/);
      if (createSessionMatch) {
        requireAdmin(req);
        if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed.' }), true;
        const projectId = Number(createSessionMatch[1]);
        const input = await readJson(req);
        return json(res, 201, planning.create(Array.isArray(input.projectIds) ? [projectId, ...input.projectIds] : [projectId], { guestAccess:input.guestAccess !== false })), true;
      }

      const movesMatch = url.pathname.match(/^\/api\/projects\/(\d+)\/moves$/);
      if (movesMatch) {
        if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed.' }), true;
        const projectId = Number(movesMatch[1]);
        if (user.role !== 'admin' && projects.isHidden(projectId)) {
          const project = db.prepare('SELECT team FROM projects WHERE id = ?').get(projectId);
          if (!project || !canManageTeam(user, teamIdForName(project.team))) return json(res, 404, { error: 'Project not found.' }), true;
        }
        return json(res, 200, projects.moves(projectId)), true;
      }

      if (url.pathname === '/api/projects/upsert') {
        requireUserAdmin();
        if (req.method !== 'PUT') return json(res, 405, { error: 'Method not allowed.' }), true;
        const result = projects.upsert(url.searchParams.get('key'), await readJson(req), { actor: user.username });
        return json(res, result.created ? 201 : 200, result), true;
      }

      const promoteMatch = url.pathname.match(/^\/api\/projects\/(\d+)\/promote$/);
      if (promoteMatch) {
        if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed.' }), true;
        const promoteId = Number(promoteMatch[1]);
        const current = db.prepare('SELECT team FROM projects WHERE id = ?').get(promoteId);
        if (!current) throw new ProjectError(404, 'Project not found.');
        if (user.role !== 'admin') requireTeamManager(user, teamIdForName(current.team));
        return json(res, 200, projects.promote(promoteId, { actor: user.username })), true;
      }
      const match = url.pathname.match(/^\/api\/projects(?:\/(\d+))?$/);
      if (!match) return false;
      const id = match[1] ? Number(match[1]) : null;
      if (req.method === 'GET' && !id) {
        const visible = projects.list({ ...lookupParams(url, ['projectId', 'externalUrl']), includeHidden: true }).filter((project) => user.role === 'admin' || !project.hiddenFromReadOnly || canManageTeam(user, teamIdForName(project.team)));
        if (!hasTableParams(url.searchParams)) return json(res, 200, visible), true;
        // The projects table's own sort and filter parameters (public/shared/project-table.js).
        const table = paramsToState(url.searchParams);
        return json(res, 200, sortProjects(applyFilters(visible, table.filters, table.query), table.sort.length ? table.sort : DEFAULT_SORT)), true;
      }
      if (req.method === 'POST' && !id) {
        if (user.role === 'read_only') throw new AuthError(403, 'Team manager access is required.');
        const input = await readJson(req);
        if (user.role !== 'admin') requireTeamManager(user, teamIdForName(input.team));
        return json(res, 201, projects.create(input)), true;
      }
      if (req.method === 'PUT' && id) {
        const current = db.prepare('SELECT team FROM projects WHERE id = ?').get(id);
        if (!current) throw new ProjectError(404, 'Project not found.');
        const input = await readJson(req);
        if (user.role !== 'admin') {
          requireTeamManager(user, teamIdForName(current.team));
          if (input.team !== undefined) requireTeamManager(user, teamIdForName(input.team));
        }
        return json(res, 200, projects.update(id, input, { actor: user.username })), true;
      }
      if (req.method === 'DELETE' && id) {
        const current = db.prepare('SELECT team FROM projects WHERE id = ?').get(id);
        if (!current) throw new ProjectError(404, 'Project not found.');
        requireTeamManager(user, teamIdForName(current.team));
        projects.delete(id); res.writeHead(204); res.end(); return true;
      }
      return json(res, 405, { error: 'Method not allowed.' }), true;
    } catch (error) {
      const status = error instanceof PlanningError || error instanceof ProjectError || error instanceof AuthError || error instanceof KanbanError || error instanceof ActivityError || error instanceof OkrError || error instanceof ViewError || error instanceof ProgressError || error instanceof ConstraintError || error instanceof StandingDecisionError ? error.status : 400;
      const details = error instanceof PlanningError ? error.data : {};
      json(res, status, { error: error instanceof Error ? error.message : 'Request failed.', ...details });
      return true;
    }
  }

  async function api(req, res, url) {
    const handled = await handle(req, res, url);
    if (handled && isPublishedWrite(req, res, url)) events.publish();
    return handled;
  }
  api.close = () => events.close();
  return api;
}
