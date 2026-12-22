import { randomUUID } from 'node:crypto';
import { AuthError } from './auth-service.mjs';
import { transaction } from './database.mjs';

export function createTodoService(db) {
  const fields = 'id, title, completed, priority, notes, position, created_at AS createdAt, updated_at AS updatedAt';
  const list = (userId) => db.prepare(`SELECT ${fields} FROM personal_todos WHERE user_id = ? ORDER BY position, created_at DESC, id DESC`).all(userId).map(view);
  const view = (row) => ({ ...row, completed: Boolean(row.completed) });
  function get(userId, id) {
    const row = db.prepare(`SELECT ${fields} FROM personal_todos WHERE user_id = ? AND id = ?`).get(userId, id);
    if (!row) throw new AuthError(404, 'To-do not found.');
    return view(row);
  }
  function saveOrder(userId, tasks) {
    const update = db.prepare('UPDATE personal_todos SET position = ? WHERE user_id = ? AND id = ?');
    tasks.forEach((task, position) => {
      if (task.position !== position) update.run(position, userId, task.id);
    });
  }
  function validate(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new AuthError(400, 'Expected a to-do object.');
    if (input.title !== undefined && (typeof input.title !== 'string' || !input.title.trim() || input.title.trim().length > 200)) {
      throw new AuthError(400, 'Title must be between 1 and 200 characters.');
    }
    if (input.completed !== undefined && typeof input.completed !== 'boolean') throw new AuthError(400, 'Completed must be true or false.');
    if (input.priority !== undefined && !['low', 'medium', 'high'].includes(input.priority)) throw new AuthError(400, 'Priority must be low, medium or high.');
    if (input.notes !== undefined && (typeof input.notes !== 'string' || input.notes.length > 4000)) throw new AuthError(400, 'Notes must be at most 4000 characters.');
    if (input.relativeTo !== undefined && (typeof input.relativeTo !== 'string' || !input.relativeTo || !['before', 'after'].includes(input.placement) || input.move !== undefined)) {
      throw new AuthError(400, 'Choose a task and a placement of before or after.');
    }
    if (input.move !== undefined && !['up', 'down'].includes(input.move)) throw new AuthError(400, 'Move must be up or down.');
  }
  return {
    list,
    create(userId, input) {
      validate(input);
      if (input.title === undefined) throw new AuthError(400, 'Title is required.');
      const id = randomUUID();
      return transaction(db, () => {
        const position = db.prepare('SELECT MIN(position) AS first FROM personal_todos WHERE user_id = ?').get(userId).first;
        db.prepare('INSERT INTO personal_todos (id, user_id, title, completed, priority, notes, position) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(id, userId, input.title.trim(), input.completed ? 1 : 0, input.priority ?? 'medium', input.notes ?? '', (position ?? 1) - 1);
        return get(userId, id);
      }, { lockKey: `todos:${userId}` });
    },
    update(userId, id, input) {
      validate(input);
      return transaction(db, () => {
        const current = get(userId, id);
        db.prepare('UPDATE personal_todos SET title = ?, completed = ?, priority = ?, notes = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ? AND id = ?')
          .run(input.title === undefined ? current.title : input.title.trim(), (input.completed ?? current.completed) ? 1 : 0, input.priority ?? current.priority, input.notes ?? current.notes, userId, id);
        if (input.relativeTo !== undefined) {
          const moved = get(userId, id);
          const target = get(userId, input.relativeTo);
          if (moved.completed || target.completed || moved.priority !== target.priority || moved.id === target.id) {
            throw new AuthError(409, 'Move an in-progress task next to another task of the same priority.');
          }
          const tasks = list(userId).filter((task) => task.id !== id);
          const index = tasks.findIndex((task) => task.id === target.id);
          tasks.splice(index + (input.placement === 'after' ? 1 : 0), 0, moved);
          saveOrder(userId, tasks);
        } else if (input.move) {
          const tasks = list(userId);
          const index = tasks.findIndex((task) => task.id === id);
          const target = index + (input.move === 'up' ? -1 : 1);
          if (target >= 0 && target < tasks.length) {
            [tasks[index], tasks[target]] = [tasks[target], tasks[index]];
            saveOrder(userId, tasks);
          }
        }
        return get(userId, id);
      }, { lockKey: `todos:${userId}` });
    },
    clearCompleted(userId, ids) {
      if (!Array.isArray(ids) || !ids.length || ids.some((id) => typeof id !== 'string')) {
        throw new AuthError(400, 'Completed task IDs are required.');
      }
      const placeholders = ids.map(() => '?').join(', ');
      db.prepare(`DELETE FROM personal_todos WHERE user_id = ? AND completed = 1 AND id IN (${placeholders})`).run(userId, ...ids);
    },
    delete(userId, id) {
      if (!db.prepare('DELETE FROM personal_todos WHERE user_id = ? AND id = ?').run(userId, id).changes) throw new AuthError(404, 'To-do not found.');
    },
  };
}
