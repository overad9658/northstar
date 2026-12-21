const rank = { high: 0, medium: 1, low: 2 };

export function taskSections(tasks) {
  // Stable sorting preserves the saved order within each priority.
  const active = tasks.filter((task) => !task.completed).sort((a, b) => rank[a.priority] - rank[b.priority]);
  return { active, done: tasks.filter((task) => task.completed) };
}
