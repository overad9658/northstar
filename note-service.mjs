import { randomUUID } from 'node:crypto';
import { AuthError } from './auth-service.mjs';

function validate(input) {
  if (typeof input?.title !== 'string' || !input.title.trim() || input.title.trim().length > 200) {
    throw new AuthError(400, 'Enter a title of up to 200 characters.');
  }
  if (input.body !== undefined && (typeof input.body !== 'string' || input.body.length > 50000)) {
    throw new AuthError(400, 'Note text must be at most 50,000 characters.');
  }
}

export function createNoteService(db) {
  const fields = 'id, title, body, updated_at AS updatedAt';
  function get(userId, id) {
    const row = db.prepare(`SELECT ${fields} FROM personal_notes WHERE user_id = ? AND id = ?`).get(userId, id);
    if (!row) throw new AuthError(404, 'Note not found.');
    return row;
  }
  return {
    list(userId) {
      return db.prepare(`SELECT ${fields} FROM personal_notes WHERE user_id = ? ORDER BY updated_at DESC, id DESC`).all(userId);
    },
    create(userId, input) {
      validate(input);
      const id = randomUUID();
      db.prepare('INSERT INTO personal_notes (id, user_id, title, body, updated_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, userId, input.title.trim(), input.body ?? '', new Date().toISOString());
      return get(userId, id);
    },
    update(userId, id, input) {
      const current = get(userId, id);
      validate(input);
      db.prepare('UPDATE personal_notes SET title = ?, body = ?, updated_at = ? WHERE user_id = ? AND id = ?')
        .run(input.title.trim(), input.body ?? current.body, new Date().toISOString(), userId, id);
      return get(userId, id);
    },
    delete(userId, id) {
      if (!db.prepare('DELETE FROM personal_notes WHERE user_id = ? AND id = ?').run(userId, id).changes) {
        throw new AuthError(404, 'Note not found.');
      }
    },
  };
}
