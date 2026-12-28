import { randomUUID } from 'node:crypto';
import { AuthError } from './auth-service.mjs';
import { searchNotes } from './public/note-search.js';

function validate(input) {
  if (typeof input?.title !== 'string' || !input.title.trim() || input.title.trim().length > 200) {
    throw new AuthError(400, 'Enter a title of up to 200 characters.');
  }
  if (input.agentMemory !== undefined && typeof input.agentMemory !== 'boolean') {
    throw new AuthError(400, 'Agent memory must be a boolean.');
  }
  if (input.body !== undefined && (typeof input.body !== 'string' || input.body.length > 50000)) {
    throw new AuthError(400, 'Note text must be at most 50,000 characters.');
  }
}

export function createNoteService(db) {
  const fields = 'id, title, body, updated_at AS updatedAt, agent_memory AS agentMemory';
  const asNote = (row) => ({ ...row, agentMemory: Boolean(row.agentMemory) });
  const memoryFilter = ' AND agent_memory = 1';
  function get(userId, id, memoryOnly = false) {
    const row = db.prepare(`SELECT ${fields} FROM personal_notes WHERE user_id = ? AND id = ?${memoryOnly ? memoryFilter : ''}`).get(userId, id);
    if (!row) throw new AuthError(404, 'Note not found.');
    return asNote(row);
  }
  return {
    list(userId) {
      return db.prepare(`SELECT ${fields} FROM personal_notes WHERE user_id = ? ORDER BY updated_at DESC, id DESC`).all(userId).map(asNote);
    },
    getMemory(userId, id) {
      return get(userId, id, true);
    },
    searchMemory(userId, query) {
      const rows = db.prepare(`SELECT ${fields} FROM personal_notes WHERE user_id = ? AND agent_memory = 1 ORDER BY updated_at DESC, id DESC`).all(userId);
      return searchNotes(rows, query).map(({ note, excerpt }) => ({
        id: note.id, title: note.title, updatedAt: note.updatedAt, excerpt,
      }));
    },
    create(userId, input) {
      validate(input);
      const id = randomUUID();
      db.prepare('INSERT INTO personal_notes (id, user_id, title, body, updated_at, agent_memory) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, userId, input.title.trim(), input.body ?? '', new Date().toISOString(), Number(input.agentMemory ?? false));
      return get(userId, id);
    },
    update(userId, id, input, { memoryOnly = false } = {}) {
      const current = get(userId, id, memoryOnly);
      validate(input);
      const memory = memoryOnly || (input.agentMemory ?? current.agentMemory);
      const result = db.prepare(`UPDATE personal_notes SET title = ?, body = ?, updated_at = ?, agent_memory = ?
        WHERE user_id = ? AND id = ?${memoryOnly ? memoryFilter : ''}`)
        .run(input.title.trim(), input.body ?? current.body, new Date().toISOString(), Number(memory), userId, id);
      if (!result.changes) throw new AuthError(404, 'Note not found.');
      return get(userId, id, memoryOnly);
    },
    delete(userId, id) {
      if (!db.prepare('DELETE FROM personal_notes WHERE user_id = ? AND id = ?').run(userId, id).changes) {
        throw new AuthError(404, 'Note not found.');
      }
    },
  };
}
