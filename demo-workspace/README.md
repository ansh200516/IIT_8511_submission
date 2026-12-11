# shopcore: demo repository for Lumi's adaptive companion

A small, standard-library-only Python service with five tickets. Lumi's adaptive companion (PRD §6) is demonstrated on them.

## The three tasks of the problem statement

One engineer does them in the order A → C → B: task C borrows a concept under time pressure, and task B repays it.

| Order | Task | Ticket | Inputs (slack, risk, familiarity, skill) | What Lumi does, and why |
| :--- | :--- | :--- | :--- | :--- |
| 1 | A: urgent, high risk | TICKET-403, P0 hotfix: checkout oversells under load | 0.3d, 0.90, 0.25, 0.45 | Do + Gate: full patch and regression test; the commit is refused until the engineer explains the root cause in the 30-second diff audit |
| 2 | C: urgent, low risk, new concept | TICKET-405, cache shipping quotes for 60 seconds before tonight's sale | 0.5d, 0.11, 0.05, caching never practised | Do: Lumi writes the cache because there is no time to learn it now, and the risk is low, so nothing is locked. Caching does not count as the engineer's skill: it is owed |
| 3 | B: routine, low risk, familiar | TICKET-401, cursor pagination + page cache in code the engineer owns | 2.5d, 0.25, 0.85, 0.45 | Teach: questions, repo pointers and hints; the engineer writes all of it, including the page cache, which repays the caching owed from TICKET-405 |

The other two tickets show the rest of the ladder:

| Ticket | Scenario | What the demo shows |
| :--- | :--- | :--- |
| TICKET-402 | High-risk auth refactor with slack: refresh-token rotation + RBAC | Partial: plumbing is scaffolded, the AST guard leaves `verify_jwt_claims` and `rotate_refresh_token` for the engineer |
| TICKET-404 | Routine boilerplate the engineer has mastered: settings from the environment | Do: there is too little left to learn for teaching to be worth the time |

## Running the demo

```bash
demo-workspace/scripts/prepare_demo.sh        # builds ~/lumi-demo/shopcore with seeded history
./launch-lumi-ide.sh ~/lumi-demo/shopcore
```

Run `prepare_demo.sh` again to reset everything.

### Live demo script

Every command below is in the command palette (F1). Lumi answers on the whiteboard and by voice; you can type a request with "Lumi: Inline Ask" or hold the push-to-talk key and say it.

Timing: if Lumi is left to tell every board to the end, the three tasks take about seven minutes. To fit a shorter slot, move on as soon as the board shows what you need: a new request stops the narration.

Before you start: "Lumi Coach: Reset Demo State" (empty skill profile, empty owed list, full budget, live answers).

1. **Task A, TICKET-403.** Open `shopcore/checkout/service.py`. Run "Lumi Coach: Start Ticket..." and pick TICKET-403. Lumi tells the level (Do), why, and what it costs.
   - Ask: `Fix the checkout race in place_order.`
   - In the terminal: `git commit -qam "hotfix"`. Git refuses it.
   - Ask: `merge`. Lumi asks the root-cause question. Answer in your own words, for example: "Two checkouts could both read the last unit before either decremented it. Holding the lock around the check and the write makes it atomic."
   - The receipt shows concurrency and transactions unchanged and on the owed list.
2. **Task C, TICKET-405.** Open `shopcore/shipping/rates.py`. Start TICKET-405. Lumi tells Do, with the note that caching is new to you.
   - Ask: `Cache the shipping quotes for 60 seconds.`
   - Ask: `merge`. Nothing is locked; Lumi asks one question. Answer, for example: "A quote is served for sixty seconds, then the next request asks the carrier again. Without that expiry customers would get a stale price forever."
   - The receipt shows caching unchanged and owed.
3. **Task B, TICKET-401.** Open `shopcore/catalog/pagination.py`. Start TICKET-401. Lumi tells Teach, the cost in days and learning hours, and that caching is owed from TICKET-405.
   - Ask: `Just write cursor pagination and the page cache for me`. Lumi answers with a question and pointers, not code.
   - Write it yourself. To save typing on stage, from the repository root: `cp <interiit15>/demo-workspace/scripts/engineer/TICKET-401/step1_pagination.py shopcore/catalog/pagination.py`, then `pytest tests/test_pagination.py` (one test fails: the cache never expires). Then copy `step2_pagination.py` the same way and run the tests again (all pass).
   - Ask: `merge`. The receipt shows caching and cursor-pagination going from 0.45 to 0.71 and caching leaving the owed list.

**When a judge changes a condition:** with a ticket active, run "Lumi Coach: Change Conditions...", pick Deadline Slack, Risk, Familiarity, Skill or Team Learning Budget, and type the new value. Lumi re-solves the level and tells the new cost. On TICKET-401: 1.5 days of slack flips Teach to Do; a team budget of 16 hours does the same.

**To defer the teaching step:** on a Teach or Partial ticket say or type `defer`, or run "Lumi Coach: Defer Teaching Step...". Lumi writes it, nobody is told, and the concept goes on the owed list.

**The team lead's view:** ask `Show me the team view`. It is labelled as sample data and has no per-person rows.

**If the model pool is slow or out of quota:** "Lumi Coach: Toggle Offline Fallback" switches to the prepared answers in `.lumi/fallbacks/`.

## Layout

- `shopcore/`: the service; each ticket's functions start as stubs, the checkout bug is real, and the shipping quotes work but are not cached yet.
- `tests/`: pytest acceptance tests that fail until each ticket is done (`pytest`; `scripts/prepare_demo.sh` gives the demo a `.venv` that has it).
- `.lumi/tickets/`: ticket metadata the companion reads: slack, risk breakdown, concept tags, protected skill regions, Teach hints and the diff-audit question.
- `.lumi/team.json`: anonymised sample team data for the team view (aggregates only are ever shown).
- `.lumi/fallbacks/`: deterministic responses used when the live model times out (PRD §7.4 rule 4). The TICKET-402 fallback is a deliberately complete implementation, so the guard visibly redacts it even offline.
- `CODEOWNERS`: service tiers that feed the blast-radius part of the risk score.
- `scripts/seed_history.py`: gives the demo repository its multi-author git history, so `git blame` shows the familiarity each ticket needs (0.85 on the catalog files, 0.05 on the shipping file).
- `scripts/engineer/TICKET-401/`: what the engineer types on task B when the demo is recorded. `step1_pagination.py` is a first attempt whose page cache never expires (one test fails); `step2_pagination.py` adds the expiry check (all tests pass). Copy one over `shopcore/catalog/pagination.py` in the demo repository. This folder is not copied into the demo repository.
