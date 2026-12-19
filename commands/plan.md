---
description: Plan a job as an Agent Deck swarm (no workers deployed yet)
agent: plan
---

Plan the following job for an Agent Deck swarm.

Goal: $ARGUMENTS

You are planning only — do not deploy workers, edit project files, or start long-running
commands yet.

1. If the `swarm` tool is available, call `swarm { action: "status" }` to see the current
   board and workers. If Agent Deck is not running, ignore the error and continue planning.
2. Restate the goal and the definition of done in one or two sentences.
3. Break the work into independent worker briefs. For each worker give:
   - `name` — short, lowercase, kebab-case (e.g. `parser`, `api-tests`);
   - `role` — one of `feature`, `fix`, `review`, `tests`, `docs`, `refactor`, `research`,
     `ui`;
   - `brief` — self-contained: what it owns, what it must not touch, and how done is
     verified (workers start fresh and see only their brief);
   - `isolate` — true when workers edit files in parallel or the folder is a git repo.
4. Call out shared files, ordering constraints and the main risks.
5. Finish with the exact next prompt the build session should run:
   `/teamwork <goal>` (or the equivalent `swarm { action: "add", ... }` calls).

Keep the plan compact and actionable. Do not post to the board or create agents.
