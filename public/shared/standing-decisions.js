// Standing decisions vocabulary, shared by the server and the page. Only `holds` counts.
export const DECISION_STATES = Object.freeze(['waiting', 'holds', 'not_quite', 'thought', 'no_longer_holds', 'replaced']);
export const STATE_LABELS = Object.freeze({
  waiting: 'Waiting for you', holds: 'Holds', not_quite: 'Not quite', thought: 'Just a thought', no_longer_holds: 'No longer holds', replaced: 'Replaced',
});
// The answers a person can give in each state. In any other state there is nothing to answer.
export const ANSWERS = Object.freeze({ waiting: ['holds', 'not_quite', 'thought'], holds: ['no_longer_holds'] });

// True when every word of the search is somewhere in the decision, in any case and any order.
export function matchesWords(decision, search) {
  const text = [decision.reading, decision.words, decision.question, decision.topic].join('\n').toLocaleLowerCase();
  return String(search ?? '').toLocaleLowerCase().split(/\s+/).every((word) => text.includes(word));
}
