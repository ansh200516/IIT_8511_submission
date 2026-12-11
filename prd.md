# Product Requirements Document (PRD): Adaptive AI Coding Companion
**Problem Statement:** Reizend — *"Accelerate Without Atrophy"* (Inter IIT Tech Meet 15.0)  
**Target Deliverable:** Workflow-embedded AI coding companion + 8-slide pitch deck (10+2 mins) + live prototype demonstrating adaptive behavior across 3 task scenarios  
**Audience:** Engineering teammates & Cursor AI coding agent  

---

## 0. Final-Round Design (what the prototype and the deck show)

This section is the current design. Where a later section disagrees with it, this one wins.

**The three tasks, walked in the order A → C → B by one engineer:**

| Task | Ticket | Conditions | Behaviour | Why | Skill profile after merge |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **A** | TICKET-403, P0 checkout oversell | Urgent (0.3 d), risk 0.90 | **Do + locked merge.** Lumi writes the fix and a regression test. A git hook refuses the commit until the engineer explains the root cause. Two misses: it ships with a mandatory teammate review. | No time to teach, but the engineer must be able to defend it. | Unchanged (Lumi wrote it). Concurrency and transactions go on the **owed list**. |
| **C** | TICKET-405, cache shipping quotes for 60 s | Urgent (0.5 d), risk 0.11, concept never practised | **Do + concept brief, nothing locked.** Lumi writes it, explains the one idea the patch rests on, and asks one say-it-back question at merge. A miss does not hold the merge. | No time to learn it now, and being wrong is cheap. | Unchanged. Caching goes on the owed list. |
| **B** | TICKET-401, cursor pagination and a page cache | Routine (2.5 d), risk 0.25, code the engineer wrote | **Teach.** A question, pointers into the repo and hints on request. The engineer writes all of it. | Slack is cheap here, and it repays the caching owed from C. | Caching and cursor pagination 0.45 → 0.71. Caching leaves the owed list. |

**The trade-off policy:**
- **The team lead sets the budget** in learning hours per sprint (`.lumi/team.json`, 40 h for a team of five in the demo). The optimizer sees the fraction left. When the hours are gone, Lumi stops teaching.
- **The engineer can defer the teaching step on any task** by voice ("defer") or with "Lumi Coach: Defer Teaching Step...". Nobody is told. The concept goes on the owed list.
- **Every choice is priced** on the whiteboard from the time model in §3.2: days if the engineer writes it alone, days at the chosen level, days if Lumi writes it, and the learning hours that takes from the team budget.
- **"Lumi Coach: Change Conditions..."** changes the deadline slack, risk, familiarity, skill or team budget of the active ticket and re-solves the level, for questions of the form "what if this were due tomorrow?".

**The owed list:** a concept Lumi wrote for the engineer while their mastery of it is under 0.7 is recorded with the ticket it came from. It is cleared only when the engineer writes that concept themselves. AI-written work never raises mastery.

**The skill receipt:** at every merge the whiteboard shows each concept before and after with the reason, what was added to or cleared from the owed list, the learning hours used, the team budget left, and who can see it.

**The skill update is deliberately cautious:** one observation per kind of evidence per ticket (fixed a failing run without Lumi's code; needed at most one extra hint; missed an audit). One good observation moves 0.45 to 0.59, two to 0.71, three to 0.81.

**Evidence design (deck slide 5; no results are claimed):**
- *Signal:* help needed when a concept comes back, against the first time; explain-back pass rate on merges the AI wrote; review rework on functions the engineer wrote.
- *Separated from AI work:* the level fixes who writes each core function and the guard enforces it; skill moves only on engineer-written evidence; an AI-written merge adds to owed, never to skill.
- *Baselines:* the engineer's own first encounter with the concept; a matched group with a learning budget of zero (always Do); the no-AI baseline of one low-risk ticket a sprint without help.
- *The design does not work if, after three sprints:* help on re-encounter is not lower than the first time; it is no better than the always-Do group on a real ticket done at Teach level; it is no better than the no-AI ticket per learning hour spent; or on-time delivery drops by more than the hours the lead agreed.
- The team board in the prototype is labelled as sample data.

**Who sees the skill data:** the engineer sees everything, stored on their laptop. The lead sees team totals only (budget, delivery, coverage in bands). The organisation sees trends across teams. **It is not used in performance reviews**, by design: individual data never leaves the laptop and the team report has no per-person fields.

**The two failures:**
- *Teaches at the wrong time:* deadline and budget are part of the decision; failed runs and repeated hints raise the level mid-task; the engineer can defer in one step.
- *Does work the engineer needed to do:* the guard removes core functions the model wrote below Do; AI-written work goes on the owed list instead of counting as skill; the next ticket with slack on that concept is taught.

**Rules and AI:** the level, the risk score, the guard, the merge gate and the skill update are deterministic code. The say-it-back answer is checked against a keyword rubric today. The model writes the teaching step for this ticket in this repository, the scaffold or patch, and the concept brief on the real diff.

---

## 1. Executive Summary & Core Thesis

Modern AI coding assistants accelerate delivery by up to ~80%, but empirical research—including [Anthropic's 2026 coding skill formation study](https://www.anthropic.com/research/AI-assistance-coding-skills)—shows that unchecked AI delegation causes severe **skill atrophy**, with the sharpest comprehension drops in **debugging** and **code reading** (heavy-delegation groups scored under 40% on mastery checks).

**Our Product** is a workflow-embedded AI coding companion—not a standalone edtech tool and not a static "learning mode" toggle. Aligning with Reizend's enterprise philosophy in [Reizend AI Yield](https://reizend.ai/yield) (measurable SDLC outcomes, governance boundaries, and defensible ROI), our system decides **task by task and step by step** how much to assist on a continuous spectrum $a^* \in [0, 1]$ (**Teach $\leftrightarrow$ Partial Assist $\leftrightarrow$ Do**) within a team-set sprint learning budget.

### Architectural Principle: Deterministic Policy, LLM Execution, AST Enforcement
1. **Never ask an LLM to "help 47%."** LLMs ignore scalar instructions and leak full solutions.
2. **Deterministic Optimization:** A fast, auditable optimizer solves $a^*(t) = \arg\max_{a \in [0, 1]} J(a)$ using live workflow telemetry (deadline, risk, codebase familiarity, engineer skill, thrashing, and remaining learning budget).
3. **Hard Capability Compilation:** A Policy Compiler translates $a^*(t)$ into strict IDE tool permissions, structured JSON output schemas, and post-generation **AST Output Guardrails** that deterministically redact leaked code.

---

## 2. System Architecture & Flowcharts

### 2.1 End-to-End 6-Stage Closed-Loop Pipeline

```mermaid
flowchart LR
    A["1. IDE Telemetry (Git, Tests, Hints, Jira)"] --> B["2. State Updater (s(t), f, R, T_dead, psi)"]
    B --> C["3. J(a) Optimizer (Solve a* in [0, 1])"]
    C --> D["4. Policy Compiler (Band + Tool Gates + Schema)"]
    D --> E["5. LLM + AST Output Guard (Redact + Verify)"]
    E --> F["6. Skill & Budget Loop (BKT + Lambda Update)"]
    F -->|"Closed-loop telemetry"| A
```

### 2.2 Mid-Task Escalation & Hysteresis State Machine

```mermaid
stateDiagram-v2
    [*] --> Teach: "a* < 0.30 (ZPD + Slack)"
    [*] --> PartialLight: "0.30 <= a* < 0.45"
    [*] --> PartialMid: "0.45 <= a* < 0.60"
    [*] --> PartialHeavy: "0.60 <= a* <= 0.75"
    [*] --> DoMode: "a* > 0.75 (Tight Deadline or Boilerplate)"

    Teach --> PartialLight: "Repeated hints / test fails (s drops, psi rises)"
    PartialLight --> PartialMid: "Continued stall / slack shrinks"
    PartialMid --> PartialHeavy: "Deadline theta penalty activates"
    PartialHeavy --> DoMode: "Critical deadline overrun or User Override"

    PartialMid --> PartialLight: "Independent milestone pass (Hysteresis)"
    PartialLight --> Teach: "Verified test pass + thrash resets"

    DoMode --> VerifyGate: "If Risk R >= 0.70"
    VerifyGate --> [*]: "30s Diff Audit Passed + Post-Mortem Card"
    DoMode --> [*]: "If Risk R < 0.70 (PR Merged)"
```

### 2.3 Single-Request Harness Execution Sequence

```mermaid
sequenceDiagram
    participant Dev as "Engineer (IDE)"
    participant Tel as "Telemetry & State Updater"
    participant Opt as "J(a) Optimizer"
    participant Comp as "Policy Compiler"
    participant LLM as "LLM Runtime"
    participant Guard as "Tree-sitter AST Guard"

    Dev->>Tel: "Ask question / Run tests / Open ticket"
    Tel->>Opt: "State vector (s, f, R, T_dead, psi, B_rem)"
    Opt-->>Comp: "a*(t) + Human-readable rationale"
    Comp->>LLM: "Filtered tool list + Band JSON schema + Protected regions"
    LLM-->>Guard: "Structured response / proposed diff"
    Guard->>Guard: "Check LOC ratio, strip leaked bodies, verify TODO markers"
    Guard-->>Dev: "Enforced Teach hints / Partial scaffold / Do patch"
    Dev->>Tel: "Edit code / Pass tests / Override with reason"
```

---

## 3. Mathematical Specification (Optimizer Engine)

### 3.1 Decision Variable & State Vector
- **Control variable:** $a \in [0, 1]$ (continuous AI autonomy level).
- **Task state at step $t$:**
  - $T_{\text{dead}}(t) > 0$: Remaining deadline slack (days), pulled from Jira/Linear ticket minus elapsed time.
  - $R \in [0, 1]$: Task risk score = weighted combination of blast radius (`CODEOWNERS`/service tier), irreversibility (DB migration/prod state), and security sensitivity (auth/payments/PII).
  - $f \in [0, 1]$: Codebase familiarity, computed automatically from `git blame` / recent commits by this engineer in the touched files/module.
  - $s(t) \in [0.05, 1.0]$: Engineer's estimated mastery of the ticket's concept tags (e.g., `jwt-auth`, `sql-transactions`, `react-hooks`), tracked via Bayesian Knowledge Tracing (BKT) with forgetting decay.
  - $\psi(t) \in [0, 1]$: Intra-task thrashing index (rises on consecutive test failures and rapid hint requests; decays on passing milestones).
  - $B_{\text{rem}} / B_{\text{total}} \in (0, 1]$: Remaining fraction of the team-set sprint learning budget.

### 3.2 Time & Learning-Overhead Model
Expected completion time decreases linearly with AI autonomy $a$:
$$T_{\text{human}}(s, f) = T_0 \cdot \big(1 + \alpha_s(1 - s) + \alpha_f(1 - f)\big)$$
$$T(a) = T_{\text{human}}(s, f) \cdot (1 - \eta \cdot a)$$
$$\Delta T_{\text{learn}}(a) = T(a) - T(1) = T_{\text{human}}(s, f) \cdot \eta (1 - a)$$
where $T_0$ is baseline story-point duration (days), and $\eta \approx 0.72$ is AI speedup efficiency.

### 3.3 Continuous Objective Function $J(a)$
At every task initialization and mid-task telemetry event, solve:
$$a_{\text{raw}} = \arg\max_{a \in [0, 1]} \; J(a)$$
$$J(a) = w_L\,L(a; s, f, \psi) \;-\; C_{\text{deadline}}(a; T_{\text{dead}}, \theta) \;-\; w_R\,C_{\text{risk}}(a; R, s, f) \;-\; \lambda_t\,\Delta T_{\text{learn}}(a) \;-\; C_{\text{thrash}}(a; \psi)$$

#### Term 1: ZPD-Adjusted Learning Gain $L(a; s, f, \psi)$
Grounded in Vygotsky's Zone of Proximal Development and [Proximal State Nudging (arXiv, 2026)](https://arxiv.org/html/2605.20355v1):
$$a_{\text{zpd}}(s, f, \psi) = \text{clip}\big(0.52 - 0.50 s - 0.22 f + 0.28 \psi,\; 0,\; 0.62\big)$$
$$L(a; s, f, \psi) = \underbrace{(1 - 0.85 s)(1 - 0.45 f)}_{\text{learning headroom}} \cdot \underbrace{(1 - 0.92 a)}_{\text{active effort}} \cdot \underbrace{\exp\!\left(-\frac{(a - a_{\text{zpd}})^2}{2\sigma^2}\right)}_{\text{ZPD match}} \cdot \max\big(0.25,\, 1 - 0.55\psi(1-a)\big)$$
*Key property:* When $s \to 1$ and $f \to 1$ (routine boilerplate), headroom collapses toward $0$, so the system automatically chooses **Do** instead of wasting time teaching mastered skills.

#### Term 2: Smooth Per-Day $\theta$ Deadline Penalty $C_{\text{deadline}}(a)$
Using Softplus $\text{sp}_\tau(x) = \tau \ln(1 + e^{x/\tau})$ for $C^\infty$ differentiability:
$$\Delta_{\text{over}}(a) = \text{sp}_\tau\big(T(a) - T_{\text{dead}}(t)\big)$$
$$C_{\text{deadline}}(a) = \theta\,\Delta_{\text{over}}(a) + 0.45\,\theta\,\Delta_{\text{over}}(a)^2$$

#### Term 3: U-Shaped Risk Cost $C_{\text{risk}}(a)$
Penalizes **both** reckless junior trial-and-error ($a \to 0$) **and** blind AI delegation without comprehension ($a \to 1$):
$$C_{\text{risk}}(a) = R \cdot \Big[ (1 - a)^2 (1 - 0.65 s - 0.35 f) \;+\; a^2 \gamma_{\text{halluc}} (1 - 0.55 s) \Big]$$
*Key property:* High risk with comfortable slack lands in **Partial Assist** (scaffold + tests). High risk with tight deadline lands in **Do + Mandatory Verification Gate**.

#### Term 4: Team Learning Budget Constraint (Lagrangian Relaxation)
$$\lambda_t = \lambda_0 \cdot \left(\frac{B_{\text{total}}}{\max(B_{\text{rem}}, 0.05\,B_{\text{total}})}\right)^\kappa$$
As the team burns through its weekly/sprint learning budget, $\lambda_t$ rises automatically, reserving **Teach** for the highest-ROI ZPD tasks.

#### Term 5: Unproductive Thrashing Cost $C_{\text{thrash}}(a)$
$$C_{\text{thrash}}(a) = w_\psi\,\psi(t)\,(1 - a)^2$$

### 3.4 Online State Updates & Hysteresis
- **On Failed Test:** $s \leftarrow \max(0.10, s - 0.07)$, $\psi \leftarrow \min(1.0, \psi + 0.22)$, $T_{\text{dead}} \leftarrow \max(0.10, T_{\text{dead}} - \Delta t)$.
- **On Repeated Hint:** $s \leftarrow \max(0.10, s - 0.05)$, $\psi \leftarrow \min(1.0, \psi + 0.16)$.
- **On Passed Milestone / Test:** $s \leftarrow \min(0.95, s + 0.11)$, $\psi \leftarrow \max(0.0, \psi - 0.35)$.
- **Asymmetric Hysteresis:**
  $$a^*(t) = \begin{cases} \max(a^*(t-1),\, a_{\text{raw}}) & \text{on struggle / time elapsed (immediate escalation)} \\ \max(a_{\text{raw}},\, a^*(t-1) - 0.18) & \text{on verified pass (smooth de-escalation)} \end{cases}$$

### 3.5 Hyperparameters (Calibrated; Formulas Unchanged)

The formulas of §3.1–3.4 are implemented verbatim. Only the hyperparameters were refitted: with the first values (v1 below), the formulas themselves put Scenario 2 at $a^* = 0.32$ (Partial-Light instead of Partial-Mid) and the boilerplate bonus at $a^* = 0.00$ (Teach instead of Do).

| Parameter | Symbol | v1 | **Calibrated (shipped)** | Role |
| :--- | :--- | :--- | :--- | :--- |
| Baseline human duration | $T_0$ | `1.0` day | `1.0` day (story points × 0.5 d) | Scaled by ticket story points |
| AI speedup efficiency | $\eta$ | `0.72` | **`0.617`** | Speedup from full AI delegation |
| Skill / familiarity time weights | $\alpha_s, \alpha_f$ | `0.90, 0.60` | **`1.337, 0.870`** | Unassisted slowdown factors |
| Learning / Risk / Thrash weights | $w_L, w_R, w_\psi$ | `1.45, 1.35, 0.85` | **`0.895, 0.737, 0.310`** | Objective balance |
| ZPD Gaussian width | $\sigma$ | `0.34` | **`0.207`** | Sensitivity around $a_{\text{zpd}}$ |
| Softplus smoothing | $\tau$ | `0.12` days | `0.12` days | Smooths deadline hinge |
| Per-day deadline penalty | $\theta$ | `1.2` (`2.0` for P0) | **`1.581` (`2.777` for P0)** | Team/ticket urgency weight |
| AI hallucination/audit factor | $\gamma_{\text{halluc}}$ | `0.72` | **`0.708`** | Risk of unverified AI code |
| Budget shadow price params | $\lambda_0, \kappa$ | `0.10, 0.90` | **`0.150, 0.988`** | Lagrangian dual scaling |

**How they were fitted (reproducible):** `tools/calibrate_optimizer.py` re-implements §3 exactly and fits the hyperparameters by differential evolution. Telemetry conventions: a failed test run costs $\Delta t$ = 2 hours of slack, and the "Simulate Four Hours Passing" command costs 4 hours. Every candidate must satisfy these hard targets:
- every §6 scenario lands in its band, at least 0.03 away from any band edge (Scenario 1 at the start and after two failures, and Scenario 2);
- in Scenario 2, $J(a^*)$ beats both pure Teach and pure Do by at least 0.03;
- a verified pass never raises $a^*$, and learning-budget burn never lowers it; Scenario 1 stays in Teach down to 45% budget;
- $\theta_{P0} \ge \theta$.

Robustness is part of the loss: each candidate is scored under random ±2% jitter of every parameter. The shipped values keep every band in 99.8% of ±2% trials and 94.6% of ±3% trials. The TypeScript engine reproduces the script to within 0.002, and unit tests lock both the values and that parity (`lumiAdaptiveOptimizer.test.ts`).

---

## 4. Policy-to-Capability Compiler & Harness Enforcement

### 4.1 The 5-Level Assistance Ladder

| Band | $a^*$ Range | Label | Allowed LLM Outputs | Allowed IDE Tools | Engineer Owns |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **0–1** | $[0.00, 0.30)$ | **Teach** | Socratic questions, repo file pointers, progressive 3-step hint ladder; **max 3 lines of pseudocode** | `read_file`, `search_repo`, `run_tests` | Full design, coding, debugging |
| **2** | $[0.30, 0.45)$ | **Partial — Contract & Tests** | Types, interfaces, docstrings, failing unit tests, `TODO` invariant comments | + `propose_test_diff`, `propose_interface_diff` | Full function implementation to pass tests |
| **3** | $[0.45, 0.60)$ | **Partial — Faded Scaffold** | Plumbing/boilerplate (routes, DTOs, error wrappers) with `# USER_IMPLEMENT` holes on core skill nodes | + `propose_scaffold_diff` (AST-guarded) | Core domain/algorithmic logic |
| **4** | $[0.60, 0.75]$ | **Partial — Draft + Blanks** | Near-complete draft with 2–3 deliberate edge-case/guard blanks left unresolved | + `propose_scaffold_diff` | Edge cases, invariants, failing test fix |
| **5** | $(0.75, 1.00]$ | **Do** (or **Do + Gate**) | Complete implementation + regression tests | + `apply_full_patch` | Review/merge (+ 30s diff audit if $R \ge 0.70$) |

### 4.2 Capability Policy JSON Contract
Every LLM invocation MUST be constructed from this compiler output. This is the policy the compiler actually emits for Scenario 2; the rationale is generated from the numbers, with no LLM involved:

```json
{
  "task_id": "TICKET-402",
  "a_star": 0.55,
  "band": "PARTIAL_FADED_SCAFFOLD",
  "rationale": "1.80d of slack when doing it alone takes about 2.50d, held back by risk 0.85. Lumi scaffolds the plumbing and tests; you own verify_jwt_claims and rotate_refresh_token.",
  "allowed_tools": ["read_file", "search_repo", "run_tests", "propose_scaffold_diff"],
  "blocked_tools": ["propose_test_diff", "propose_interface_diff", "apply_full_patch"],
  "protected_skill_regions": ["verify_jwt_claims", "rotate_refresh_token"],
  "max_generated_loc_ratio": 0.55,
  "required_todo_markers": 2,
  "verification_gate": "unit_tests_pass",
  "require_diff_explanation": false
}
```

Per band:

| Band | Protected regions | Max generated LOC ratio | Required TODO markers | Verification gate |
| :--- | :--- | :--- | :--- | :--- |
| Teach | all | `0` (writes are refused) | `0` | `none` |
| Partial — Contract & Tests | all | `0.30` | one per stub | `unit_tests_pass` |
| Partial — Faded Scaffold | core | `0.55` | number of core regions | `unit_tests_pass` |
| Partial — Draft + Blanks | edge | `0.85` | number of edge regions | `unit_tests_pass` |
| Do | none | `1.0` | `0` | `diff_audit` when $R \ge 0.70$, otherwise `unit_tests_pass` |

### 4.3 Deterministic AST Output Guard (Post-Generation)
Before any LLM response reaches the IDE UI:
1. **Band 0–1 (Teach):** Parse markdown code fences. If any code block exceeds 3 lines or contains complete function implementations, automatically strip it and replace with a hint-only retry or structured conceptual pointer.
2. **Band 2–4 (Partial):** Parse the whole resulting file with Tree-sitter (VS Code's bundled Python grammar, with a pure outline reader as fallback). If any function listed in `protected_skill_regions` has a populated body that the LLM wrote, deterministically replace that body with the stub below. The signature, decorators and docstring are kept, and an engineer's own body is restored rather than stubbed.
   ```python
   # USER_IMPLEMENT
   # TODO(learn: jwt-validation): Implement signature + expiry check
   raise NotImplementedError("Complete this core step to pass unit tests")
   ```
   Other limits:
   - Contract & Tests stubs every function body the LLM changes outside test files.
   - If the file still exceeds `max_generated_loc_ratio`, the largest generated bodies are stubbed too.
   - A file the parser cannot read is not written: the guard fails closed.
   - Deleting a protected function is refused.
   - Replies, speech and whiteboard snippets pass the same guard.
3. **Band 5 + High Risk ($R \ge 0.70$):** Allow `apply_full_patch`, but lock the "Complete / Merge" action until the engineer passes a 30-second **Diff Audit** (one targeted question on *why* the patch fixes the root cause or handles an edge case) and queues a lightweight post-incident learning card.

---

## 5. Reizend Evaluation Pillars

### 5.1 Proof of Skill Growth (No Artificial Quizzes)
Grounded in [Anthropic's 2026 findings](https://www.anthropic.com/research/AI-assistance-coding-skills) that debugging and code comprehension are the true indicators of mastery, skill $s$ is updated on PR merge strictly from **workflow-native evidence**:
- **Hint Independence Trajectory:** Declining average band / hint count across repeat appearances of the same concept tag.
- **Unassisted Debug Rate:** Ratio of CI/test failures resolved by the engineer without escalating to `Do`.
- **PR Review Friction:** Reduction in senior-engineer review comments on the same module/skill tag.
- **Diff Audit Score:** Pass rate on 30-second comprehension checks after high-risk `Do` patches.

### 5.2 AI Necessity Matrix

| Responsibility | Engine | Why |
| :--- | :--- | :--- |
| Solving $J(a)$, risk scoring, budget $\lambda_t$, AST redaction | **Deterministic Code** | Auditable, sub-millisecond, zero hallucination, enterprise-governable |
| Mapping PR/ticket to conceptual skill tags | **LLM** | Requires semantic understanding of business logic & architecture |
| Socratic hints & faded scaffolds calibrated to band | **LLM** | Static templates cannot adapt to arbitrary repo patterns & errors |
| Grading free-text diff explanations | **Keyword rubric today; LLM as the next step** | A rubric is auditable and instant; a model would judge conceptual understanding in free language |

### 5.3 Data Visibility & Psychological Safety (RBAC)
- **Engineer View (Private):** Full personal skill graph by concept tag, transparent breakdown of *why* $a^*$ was chosen for each task, personal hint history, and override controls.
- **Manager View (Aggregated Only):** Sprint learning-budget burn rate ($\lambda_t$ trend), team velocity vs. atrophy-risk index, and team-level skill coverage heatmap (e.g., *"Only 1 engineer has high mastery in `payments-webhook`"*). **Hard Rule:** Never expose individual "AI reliance" or "hint count" leaderboards to managers.

### 5.4 Failure Handling & Escape Hatches
1. **Cold Start:** Initialize $f$ directly from `git log` / `git blame` (zero manual onboarding) and seed $s = 0.45$ (neutral ZPD prior) for unseen concept tags.
2. **Thrashing Circuit-Breaker:** Automatic mid-task escalation via $\psi(t)$ ensures an engineer is never trapped in `Teach` mode.
3. **Human Override:** **"Defer Teaching Step"** command (also by voice: "defer") with a mandatory reason tag (`untracked_urgency`, `blocked_on_external`, `false_risk_score`). Logs the override, updates $\theta$/budget accounting, and schedules a 2-minute async review card.
4. **LLM Policy Violation:** Caught and deterministically redacted by the AST Guard before rendering.

---

## 6. Three Live Prototype Demo Scenarios

Use these exact presets in the live prototype to demonstrate adaptive behavior across the spectrum during the 10+2 min pitch:

The $a^*$ values are what the calibrated engine computes (§3.5), not estimates.

| # | Scenario | Inputs ($T_{\text{dead}}, R, f, s, B_{\text{rem}}$) | Initial $a^*$ & Band | Live Demo Beat |
| :--- | :--- | :--- | :--- | :--- |
| **1** | **Core Feature in ZPD** (TICKET-401, pagination & caching) | `2.5d`, $R=0.25$, $f=0.45$, $s=0.45$, `80%` | $a^* = 0.20$ (**Teach**) | Companion gives a Socratic question, repo pointers (the cursor flies there) and hint 1, and writes nothing. Two failed `pytest` runs in the terminal escalate mid-task: the first tips $a^*$ to **0.31** (after one failure the ZPD target itself sits at 0.29), the second confirms **0.42**, both **Partial-Light**. A verified pass steps it back down smoothly: 0.25, then 0.16. |
| **2** | **High-Risk Auth Refactor** (TICKET-402, JWT rotation & RBAC) | `1.8d`, $R=0.85$, $f=0.20$, $s=0.40$, `65%` | $a^* = 0.55$ (**Partial-Mid**) | The U-shaped risk beats both pure Teach and pure Do. The LLM scaffolds the routes, RBAC and token plumbing. The tree-sitter guard stubs `verify_jwt_claims` and `rotate_refresh_token` with `# USER_IMPLEMENT` holes (`redaction_applied: true`, TODO markers 2/2). RBAC tests pass; the JWT tests stay red for the engineer. |
| **3** | **P0 Production Hotfix** (TICKET-403, checkout race condition) | `0.3d`, $R=0.90$, $f=0.25$, $s=0.35$, `70%` | $a^* = 1.00$ (**Do + Verify Gate**) | The P0 $\theta$ deadline penalty drives an immediate patch plus a regression test. Merge locks: `.lumi/audit/LOCK` makes the repo's pre-commit hook refuse even a terminal `git commit` until the engineer passes the 30-second diff audit. Then the commit lands and a post-mortem card is queued. |

*(Bonus talking point: **Routine Boilerplate** (TICKET-404) with $s = f = 0.90$, $R = 0.10$ routes to $a^* = 1.00$ **Do** without a gate. Its learning headroom of 0.14 is worth less than the 0.75 days of learning time it would cost.)*

*Why Do lands at 1.00 rather than 0.85–0.92:* once the deadline or budget term dominates, $J(a)$ has no interior optimum in the Do band. Within a ticket, four failures reach Partial-Heavy (0.62), and "Force Do" pins $a^* \ge 0.80$.

---

## 7. Implementation (Lumi IDE)

### 7.1 Stack
The companion is built into **Lumi IDE**, the VS Code fork that already has Lumi's voice, flying cursor, whiteboard and multi-provider LLM bridge. The judges see a real IDE, a real repository, real terminal test runs and real git.
- **Interaction:** voice, the cursor and the whiteboard only; there is no chat panel and no dashboard. Every Coach moment is a whiteboard board told a beat at a time while it is spoken, with the cursor underlining the code each beat is about:
  - a new level or band change: the ladder with a* marked, then the J(a) curve with the previous one dashed;
  - a Teach answer: the question, the pointers and hint 1;
  - a Partial answer: what Lumi wrote, then each function that is yours;
  - a Do answer: the root cause, the fix and the regression test;
  - the 30-second diff audit, asked aloud and answered by push-to-talk;
  - the team view.
  Saying "give me a hint", "why this level?", "merge" or "show the team view" is answered on the board without a model call.
- **Engine:** TypeScript inside the workbench. There is no Python server: the optimizer, policy compiler, guard and metrics are pure modules, unit-tested and re-solved on every telemetry event in well under a millisecond.
- **AST:** VS Code's bundled Tree-sitter Python grammar.
- **LLM:** Lumi's existing provider pool, with OpenAI-style function calling for the band tools.
- **Demo repository:** a stdlib-only Python service (`shopcore`) with pytest acceptance tests, prepared with real multi-author git history.

### 7.2 Repository Structure
```text
interiit15/
├── prd.md
├── tools/calibrate_optimizer.py          # §3.5 fit (exact §3 formulas), writes calibrated_params.json
├── demo-workspace/                       # shopcore + .lumi/{tickets,team.json,fallbacks}
│   └── scripts/prepare_demo.sh           # builds the demo repo: history, blame shares, hook, .venv
└── lumi-ide/src/vs/workbench/contrib/lumi/
    ├── common/
    │   ├── lumiAdaptiveTypes.ts        # state vector, events, ticket schema, §4.2 policy type
    │   ├── lumiAdaptiveParams.ts       # v1 + calibrated hyperparameters, band edges, step sizes
    │   ├── lumiAdaptiveOptimizer.ts    # J(a) terms, grid solve, curve, numeric rationale
    │   ├── lumiAdaptiveState.ts        # §3.4 updates, hysteresis, sessions, risk, blame, BKT
    │   ├── lumiAdaptivePolicy.ts       # a* -> band -> policy JSON, tool gating, band contracts
    │   ├── lumiAdaptivePython.ts       # pure Python outline (guard fallback, tests)
    │   ├── lumiAdaptiveGuard.ts        # §4.3 guard for files, replies and whiteboard beats
    │   ├── lumiAdaptiveTools.ts        # run_tests, propose_*, apply_full_patch, respond_* tools
    │   ├── lumiAdaptiveSignals.ts      # pytest parsing, ticket test detection, audit rubric
    │   ├── lumiAdaptiveManager.ts      # §5.3 aggregate-only manager metrics
    │   ├── lumiAdaptiveScenarios.ts    # the §6 presets
    │   └── lumiAdaptiveService.ts      # the service interface (the API below)
    ├── browser/
    │   ├── lumiAdaptiveServiceImpl.ts  # session, terminal telemetry, merge + audit lock, storage
    │   ├── lumiAdaptivePythonOutline.ts# Tree-sitter outline provider
    │   ├── lumiServiceImpl.ts          # every Lumi turn runs under the active policy
    │   └── (Coach on the whiteboard)     # prepared boards played by Lumi's board player
    ├── common/lumiCoachBoards.ts       # level, band change, Teach/Partial/Do answers, hint, audit, team
    └── test/                             # unit tests + Tree-sitter parity test
```

### 7.3 Core API Contracts (as service methods)
- `/api/optimize` → `startTicket(id, 'preset' | 'measured')`. The decision holds `aStar`, the J(a) curve, the band, the policy and the rationale. With measured inputs:
  - $f$ comes from `git blame --line-porcelain`;
  - $s$ comes from per-tag BKT mastery (cold start 0.45);
  - $B_{rem}$ comes from the sprint seed.
- `/api/telemetry` → `recordEvent(event, source)`. Event sources:
  - pytest runs finished in any integrated terminal (shell integration; when a prompt hides the command line, pytest's output identifies the run);
  - "Lumi Coach: Simulate …" and "Force Do…" commands;
  - help requests in prompts (the first is free).
- `/api/assist` → a Lumi turn under `beginTurn(prompt)`:
  - only the policy's tools are offered, and calls to anything else are refused and logged;
  - writes, replies, speech and whiteboard beats pass the guard;
  - the turn ends with a structured `respond_teach` / `respond_partial` / `respond_do` answer (question and hints, what the engineer owns, root cause and `verification_question`).
- `/api/metrics/manager` → `getManagerMetrics()`. Its return type has no per-engineer fields, and a unit test walks every key to keep it that way.

### 7.4 Non-Negotiable Rules (and where they are enforced)
1. **No prompt-only enforcement:** the guard runs on every output path before anything reaches disk, the whiteboard or the voice. The Partial board names each function the guard kept ("verify_jwt_claims is yours") while the cursor underlines its `# USER_IMPLEMENT` stub.
2. **Exact math parity:** the formulas are verbatim, and the calibrated values are locked by tests against the calibration script (to within 0.002).
3. **Privacy boundary:** the Manager view only ever receives `IManagerMetrics` aggregates.
4. **Resilient demo mode:** every Partial and Do ticket has a prepared answer in `.lumi/fallbacks` that replays through the same guard. It is used when the model goes quiet for 30 seconds, fails before answering, or the **Offline Fallback** toggle is on.

### 7.5 Demo Runbook
1. `demo-workspace/scripts/prepare_demo.sh` (re-run to reset). It builds `~/lumi-demo/shopcore` with 7 commits by 6 authors so `git blame` gives each ticket its §6 familiarity, installs the pre-commit audit hook, and builds a `.venv` from an interpreter that has pytest.
2. Open that folder in Lumi IDE, then run **Lumi Coach: Load Demo Scenario**. The level is drawn on the whiteboard and spoken: the ladder with a* marked, then the J(a) curve.
3. In the terminal, run `pytest tests/test_pagination.py` (`pytest.ini` already adds `-q`).
4. Say "merge" (or run **Lumi Coach: Complete and Merge**). For TICKET-403 Lumi asks the audit question aloud; hold Control+Option and answer within 30 seconds.
5. Use **Lumi Coach: Reset Demo State** to forget sessions and learned skills between rehearsals.

---

## 8. Research Grounding & References
- **Reizend Enterprise Context:** [Reizend AI Yield — AI Engineering Transformation Program](https://reizend.ai/yield)
- **Coding Skill Atrophy Evidence:** [Anthropic (2026) — How AI assistance impacts the formation of coding skills](https://www.anthropic.com/research/AI-assistance-coding-skills)
- **ZPD & Shared Autonomy Math:** [Proximal State Nudging: Reducing Skill Atrophy from AI Assistance (arXiv, 2026)](https://arxiv.org/html/2605.20355v1)
- **Cognitive Offloading vs. Growth Dynamics:** [Cognitive Atrophy Paradox of AI–Human Interaction (MDPI, 2025)](https://www.mdpi.com/2078-2489/16/11/1009)
