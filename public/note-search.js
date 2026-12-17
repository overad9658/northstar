// Keep queries in the browser and show the matching passage even in long notes.
export function searchNotes(notes, query) {
  const term = query.trim().toLowerCase();
  const results = [];
  for (const note of notes) {
    const index = term ? note.body.toLowerCase().indexOf(term) : 0;
    if (index < 0 && !note.title.toLowerCase().includes(term)) continue;
    const start = Math.max(0, index - 28);
    const excerpt = note.body.slice(start, start + 110).trim();
    results.push({ note, excerpt: (start ? '…' : '') + excerpt });
  }
  return results;
}
