# The Decisions page

What a person decided, in their exact words. Agents work from what people tell them, and a summary
drifts: after a few retellings it says something nobody decided. So the page keeps the words apart
from the agent's reading of them, and nothing counts until the person confirms it.

| Where the eye goes | The reader asks | The page answers with |
| --- | --- | --- |
| Waiting for you, at the top | What needs my answer? | One card per decision: the agent's one-line reading, the exact words in quotation marks, the question they answered, who said it and when. If it would replace an older decision, that one is beside it. |
| Holds | What counts right now? | One line per decision, by topic. It opens to the words and to who confirmed it; an answer given in chat is quoted. |
| Not quite, Thoughts, Earlier | What happened to the rest? | Folded lists: what went back to the agent, what never counted, and what no longer holds or was replaced, and by what. |
| Find words | Did I ever say something about this? | Every decision that has all the words, in its reading, words, question or topic. |

## Answers

| Answer | What happens |
| --- | --- |
| **Holds** | It counts from now on. The decision it replaces, if any, moves to Earlier. |
| **Not quite** | It goes back to the agent, with a note on what is off if you type one. A better reading makes it wait again; the words stay the same. |
| **Just a thought** | It is kept under Thoughts and never counts. |
| **No longer holds** | On one that holds: it moves to Earlier. |
| **Undo** | Takes back the last answer. It is offered right after each click, and later on an opened line under Not quite, Thoughts or Earlier. |

If someone else answered first, or the server refuses, nothing is overwritten: the line at the bottom
says why and the page shows what is stored now. Anyone signed in who is not read-only can answer, and
the page says who did. A read-only user sees everything and no buttons.

## Rules the server keeps

1. The words, the question, who said it, when, and the source never change after saving.
2. The agent's reading, the topic and the link to an older decision change only while the decision
   waits or came back as not quite.
3. A person answers with a click. An API token can only pass on an answer given in chat, with the
   exact words and the time, and the page shows both. The answer must be later than the last change
   to the decision, so an old yes never confirms a line the person has not seen.
4. Every change is kept: who, when, from what to what.

The server cannot know whether a quoted answer was really given. It keeps the quote, the time and the
name of the token, so the person can see it and undo it. With sign-in turned off
(`AUTH_DISABLED=true`) every caller without a token counts as the person, so rule 3 needs sign-in on.

## Data

The page reads `GET /api/standing-decisions` and refreshes on `standing_decisions` change events; the
main menu shows the number waiting. Agents use the MCP tools `list_standing_decisions`,
`propose_standing_decision` and `answer_standing_decision`; see the API and MCP docs. A card's
`decision`, which picks one of that card's options, is a different thing.
