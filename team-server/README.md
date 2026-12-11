# Lumi team server + manager dashboard

The manager's side of Lumi Coach. Plain Node (no build step), runs on its own.

```sh
npm install          # once (only dependency: typescript, used to strip types on load)
npm start            # http://127.0.0.1:8787
npm test
```

Options (environment variables):

| Variable | Default | What it does |
| --- | --- | --- |
| `PORT` | 8787 | |
| `HOST` | 127.0.0.1 | `0.0.0.0` to let Lumi on another laptop reach it |
| `TEAM_DATA` | `data/store.json` | live tickets and events |
| `TEAM_REPO` | – | path of the repo on this machine, so ticket previews read the code and git (also settable in the dashboard) |

## Standalone copy of the engine, and how to merge it into the IDE repo

`engine/` holds a **copy** of seven decision-engine files from the Lumi IDE
(`clicky-ide/src/vs/workbench/contrib/clicky/common/clickyAdaptive{Optimizer,Params,State,Inference,Python,Types,Team}.ts`).
They have no VS Code dependencies. The dashboard uses them to preview the mode a ticket will start in,
to replay the seeded team, and to type the events the IDE sends.

`src/engine.ts` is the **only** file that imports from `engine/`. To merge into a repo that has the IDE:

1. Put this folder at the repo root as `team-server/`.
2. In `src/engine.ts`, point the imports at the IDE's own files, for example
   `'../engine/clickyAdaptiveOptimizer.ts'` becomes
   `'../../<ide-folder>/src/vs/workbench/contrib/<companion>/common/clickyAdaptiveOptimizer.ts'`.
3. Delete `engine/`. Run `npm test`: if the IDE's engine has changed names or fields, the type errors
   and test failures show where.

Until then the copy keeps the dashboard working, but it will not follow changes in the IDE's engine.

### What the IDE side has to do

The dashboard only gets live data from an IDE that speaks this HTTP contract (types in
`engine/clickyAdaptiveTeam.ts`; the reference client is the Lumi IDE's `browser/clickyTeamClient.ts`):

| Call | When |
| --- | --- |
| `GET /api/tickets?assignee=<name>&status=open,in_progress` | list the engineer's assigned tickets |
| `POST /api/engineers` `{ name }` | say hello once (name = git `user.name`) |
| `GET /api/engineers/<name>/skills` | load the engineer's mastery records |
| `GET /api/team/budget` | learning budget left and λ |
| `POST /api/events` `ITeamEvent` | `start`, `decision`, `test`, `hint`, `override`, `audit`, `merge`, `end` |

A ticket shows as merged and skill growth moves only on a `merge` event with `mastery` before/after.

## What the manager does

1. **Tickets tab.** Create a ticket: title, assignee, files. Everything else is optional: deadline,
   P0, story points, concept tags, risk, familiarity, skill, test command. The preview shows the
   mode Lumi will start in (Teach / Partial · Light / Medium / Heavy / Do), a*, why, and where
   each input came from (`set by manager`, `inferred from code`, `git blame`, `track record`,
   `cold start`, `deadline − now`, `sprint budget`).
2. The engineer runs **Lumi Coach: Start Ticket…** in Lumi IDE. Their tickets are listed as
   "assigned by your manager". Lumi completes the inputs from their own checkout (code, git blame
   and history, their mastery record, the clock) and decides the mode.
3. As they work, Lumi pushes events (start, mode changes, test runs, hints, overrides, audits,
   merge with mastery before/after). The dashboard refreshes every 5 seconds.
4. Open any ticket and set its **learning rate**: Slow, Steady or Fast. The level stays what the
   rules chose. Slow teaches one idea at a time; Fast gives the whole step in one pass. Lumi
   picks the new rate up on its next breath, including mid-task.

## The four questions

| Tab | Answers with |
| --- | --- |
| 1 · Skill growth | Per-engineer mastery per concept tag over time (BKT with forgetting); team coverage heatmap; hint depth on repeat concepts; unassisted debug rate; audit pass rate; mastery gain by starting mode |
| 2 · AI necessity | Deterministic vs LLM split; number of optimizer decisions; guard redactions; a worked decision with its inputs, provenance and J(a) terms |
| 3 · Data visibility | What the manager sees vs what only the engineer sees; the privacy floor; the raw manager API record for one engineer |
| 4 · Failure handling | Cold start with zero setup; circuit-breaker escalations; Force Do by reason; deferred learning/review cards; audits |

**Visibility rule (our choice):** per engineer, the manager sees only skill growth. Hints, failed
runs, overrides, Do share and audit results exist only as team aggregates, hidden when fewer than
`k` engineers contribute (privacy floor, set in the top bar; 1 is for a one-person demo).
`test/privacy.test.ts` walks the manager API output to keep it that way.

**Seeded team:** five simulated engineers over ~5 weeks, produced by the real engine (not
hand-written numbers). "Live only" in the top bar hides them; "Reset live data" in Sprint settings
clears your own tickets and events.

## Deviations from the PRD (say so if asked)

- **Inference for missing inputs** (`clickyAdaptiveInference.ts`): concept tags, core/edge regions,
  the three risk factors and size are heuristics on paths, function names and code keywords, plus
  test gap and git churn. Transparent, not learned.
- **Urgency shift** (`MEASURED_PARAMS.urgencyShift = 1.5`): with the PRD formula, a tightening
  deadline makes a* jump from ~0.3 straight to 1.0, skipping Partial-Mid/Heavy (J(a) is bimodal).
  For measured tickets only, the ZPD target slides up by `1.5 · u · headroom`,
  `u = 1 − T_dead/T_human`. The §6 presets keep `CALIBRATED_PARAMS`, so their numbers are unchanged.
- **PR review revisions** need a code-host connector; only the seeded history has them.
