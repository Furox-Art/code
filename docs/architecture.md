# Architecture: module map and data flow

Status: descriptive, current as of the Round-3 work. This document describes the code that exists in the repo and the decisions recorded in `docs/adr/` (ADR-101 to ADR-126). Where a module is planned but not wired, this document says so.

This work is docs only. It does not edit `app/server/index.ts`, `app/server/guard.ts`, `app/server/provider.ts` (the provider lives in `packages/core/src/provider.ts`), or `gate.ts`, and it does not edit `ci.yml`. `app/server/index.ts` is owned by another team, and it is the owner-controlled wiring point for the server. The routes-agent factory is not yet wired into `index.ts`; that wiring is the other team's work.

## 1. Layers at a glance

| Layer | Location | Role |
| --- | --- | --- |
| Core logic | `packages/core/src/` | Pure state machines, policy, gate, and I/O adapters for files, git, commands and network |
| Server | `app/server/` | Loopback HTTP surfaces: the main chat server, the approval origin, and the request guard |
| Web | `app/web/` | Pure view-model (`model.js`) and the static UI shell (sibling item) |
| Launcher | `bin/` | Argument parsing (`args.ts`) and the CLI entry point (`flisk-code.ts`) |

The app runs as a local web app and CLI bound to 127.0.0.1 (ADR-101). There are no Electron or Tauri shells in scope.

## 2. Module map: `packages/core/src`

Modules are grouped by responsibility. Every module has a matching `*.test.ts` (or `tools/*.test.ts`) beside it.

### 2.1 Pure decision and state modules (no I/O)

- `gate.ts`: the permission gate. Maps a tool class (`read`, `write`, `shell`) to `auto`, `card` or `deny`. The mode (`ask` or `autopilot`, ADR-126) is not an input: it only decides who answers a `card`. Gate is pure (ADR-103).
- `modes.ts`: the tool list and the task taint model T1 to T5 (ADR-115). Provides `schemasFor` (the schema list sent to the model), taint state (`CLEAN`, `afterResult`, `clearTaint`) and `decideCall`, which combines the gate with taint to produce the final decision for one call.
- `policy.ts`: provider egress guardrails (ADR-120, ADR-107). Output token clamp, response-model check, base-URL check, per-task token budget (`newBudget`, `charge`, `remaining`). These are client-side guardrails; gateway caps are the real limits.
- `goal.ts`: a pure goal state machine. Each transition returns a new `Goal` and never mutates its input. Invalid transitions throw `GoalError` with a stable code. A verify command is stored as an argv array only.
- `paths.ts`: path containment inside the project root, the secrets path deny list, and best-effort redaction (ADR-117).
- `net.ts`: SSRF guard for `web_fetch` (ADR-113). Pure URL and IP checks, plus a resolve-then-pin helper. Fails closed.
- `claude-code.ts`: the adapter for Claude (this computer): command line, environment allowlist and the verdict on each tool call (ADR-125). `app/server/claude-agent.ts` runs the program and `app/server/agent-hook.ts` takes its hook calls.
- `env.ts`: the child-process environment allowlist (`PATH`, `LANG`, `TERM`, `TMPDIR`). Other variables, including provider keys and `GH_TOKEN`, are not passed to children.

### 2.2 Session orchestration

- `session.ts`: the task session orchestrator. Holds messages, task-scoped taint (ADR-115), the per-task token ceiling (via `policy.ts`), and a promise-based approval queue (the ADR-105 shape). Tool execution and model calls are injected ports, so this module has no I/O imports. It defines the `Executor` port, `PendingApproval`, `RunResult`, and the errors `ApprovalExpired` and `TokenCeilingExhausted`.

### 2.3 Tools

- `tools/registry.ts`: maps each executable tool name to its `ToolDef` class (from `modes.ts`) and to a runner that parses model-supplied arguments and calls the existing adapter. Gating is not done here. Tools with no runner (for example `git_write`) are absent, and the executor refuses them.
- `tools/executor.ts`: dispatches one emitted call by name through the registry. It reads `decideCall` against the live taint on every call. A `card` decision has already been approved by `Session.run` before the executor is reached. Every failure becomes a result; nothing throws out of the executor.
- Tool adapters, one file each:
  - `read-file.ts`, `list-dir.ts`, `search.ts` (read class, auto)
  - `git-read.ts` (read class, wraps `git.ts`)
  - `write-file.ts`, `edit-file.ts` (write class; card; Autopilot answers it, ADR-126)
  - `run-command.ts` (shell class, carded; argv, `shell:false`, ADR-114)
  - `web-fetch.ts` (carded web class, ADR-113)

### 2.4 Journal and undo

- `journal.ts`: the sole writer of the pre-image journal and of the decision log (ADR-118). Writes are atomic. `journaledWrite` records the pre-image before a write, and `undo` and `recover` restore from it. `UndoRefused` is raised when a file changed after the write. Decision lines are appended through `appendDecision` and read through `readDecisions`.
- `undo.ts`: builds the user-facing view of a task's changes (`listChanges`, `lineDiff`, `ChangeSummary`) and runs `undoTask` on top of the journal's undo. Undo is file-only.

### 2.5 Command, git and provider

- `command.ts`: validates an argv command (`validateCommand`, `CommandDenied`) and runs it (`runCommand`). Argv only, no shell, interpreter `-c` and `-e` denied, cwd fixed to the project root, process-group kill on cancel (ADR-114). The residual for approved commands is recorded in ADR-119.
- `git.ts`: the only read path from the agent to git (ADR-116). A closed argv builder, forced config that stops repo-controlled execution, and a refusal when the repo's own config sets an execution key. Write operations go through the same wrapper and are carded.
- `provider.ts`: OpenAI-compatible chat client for flisk-inference (`chat`, no streaming, up to 1024 output tokens). Sends the paste-key as a Bearer token only from this module (ADR-107, ADR-120). The key never reaches the UI.
- `keystore.ts`: the paste-key file, mode 0600, atomic write (ADR-106). `loadKey`, `saveKey`, and `redact`. The key is never logged or returned by the server.

## 3. Module map: `app/server`

- `index.ts`: owner-controlled wiring. Binds to 127.0.0.1, creates the per-launch token, and mounts the routes. Today it serves `/api/status`, `/api/key`, `/api/chat`, and `/`, behind `guard`. It does not import `routes-agent.ts`. This file is owned by another team and is not edited by this work.
- `guard.ts`: loopback request guard. Exact Host, exact Origin when present, and the per-launch token (ADR-121). Owned by another team; not edited by this work.
- `routes-agent.ts`: the route handler factory for `/api/tasks`, `/api/tasks/:id/messages`, `/api/approvals`, and `/api/undo`. Every dependency is an injected narrow port, so this module does not import the executor and does not touch the filesystem. It is mounted behind `guard()` by the caller. It is not yet wired into `index.ts`, which is the other team's work. Approval decisions are not made here; they happen on the approval origin (ADR-105).
- `approval.ts`: the approval route on the second loopback origin (ADR-105). It is the only minter of approvals. Each approval has a 128-bit id, is bound to the SHA-256 of the canonical payload, is single-use, and expires after 10 minutes. The approval origin ignores cookies; its only credential is the per-launch secret in `X-Approval-Nonce`. The loop and tool modules must not import it.

Test files `routes.test.ts`, `routes-agent.test.ts`, and `approval.test.ts` sit beside their modules. The guard's unit tests are in `hostile.test.ts`.

## 4. Module map: `app/web`

- `model.js`: the pure UI view-model (backlog 7, part 1). Maps session, approval, change-summary, and goal data into render-ready plain objects. Exports `sidebarTasks`, `transcriptRows`, `argsSummary`, `approvalCards`, `changeSummaryCard`, `undoCard`, `gitPanel`, `goalCard`, plus `truncate`, `plural`, and `PREVIEW_MAX`. It has no DOM access and no HTML strings. Inputs are read, never mutated.
- Static UI shell: the HTML, CSS, and rendering code that places `model.js` output on the page. It is the sibling item and is not described further here.

## 5. Module map: `bin`

- `args.ts`: pure argument parsing for the launcher. No I/O and no process access. Exports `parseArgs` and `USAGE`. Port `0` asks the OS for a free ephemeral port on each launch. The browser opens only with `--open`.
- `flisk-code.ts`: the launcher. Calls `start()` from `app/server/index.ts`, prints the launch URL, and never prints or logs the bearer token.

## 6. Data flow

### 6.1 A user message, end to end

1. The user sends a message from the static UI shell through the server. The request passes `guard()` (Host, Origin, token) and reaches the agent routes (`routes-agent.ts`, once wired).
2. The route calls into the `Session` (`session.ts`), which appends the message and runs one step.
3. The session asks the provider (`provider.ts`) for the next reply, with the tool schema list from `schemasFor`. The output token count is clamped by `policy.ts` and charged to the task budget.
4. For each tool call the model emits, the executor (`tools/executor.ts`) calls `decideCall` (`modes.ts`), which reads the gate (`gate.ts`) against the live taint. In Autopilot the server answers a `card` itself (ADR-126). The result is `auto`, `card`, or `deny`.
   - `deny` returns a refusal result to the model.
   - `auto` runs immediately through the registry (`tools/registry.ts`) to the tool adapter.
   - `card` creates a `PendingApproval` in the session queue. The card shows the exact arguments, for run_command the argv and cwd, and for web_fetch the URL.
5. Approval for a card happens only on the approval origin (`approval.ts`, ADR-105). The user's decision mints a single-use approval bound to the call's payload hash. `Session.run` resolves the pending approval, and only then does the executor run the tool. Expired approvals reject with `ApprovalExpired`. The loop receives only `approved` or `denied` for each call.
6. The tool adapter does its I/O under the path, net, command, or git guards (`paths.ts`, `net.ts`, `command.ts`, `git.ts`). A write goes through `journal.ts`, which records the pre-image first.
7. Every call returns a result to the session, never a thrown exception. `afterResult` in `modes.ts` updates task taint (T1 to T5). Taint clears only through an explicit user action, which is logged, or by starting a new task. The model cannot clear it.
8. Decisions are appended to the decision log through `journal.ts` (`appendDecision`), by the main process.
9. The session returns a `RunResult`. The server serializes it, and `app/web/model.js` maps it into transcript rows, the approval queue cards, the change summary, and the goal card for the UI.

### 6.2 Approval queue

- The session holds pending approvals in a promise-based queue (ADR-105 shape).
- The approval origin (`approval.ts`) is a separate loopback origin with its own secret. The UI for approvals is served there, so approval decisions do not travel through the chat origin. The card is built with Astryx like the rest of the app (`app/astryx/approvals.tsx`, its own bundle `app/web/approvals.js` from `scripts/build-astryx.mjs`); the few run-time style rules Astryx injects pass the approval origin's CSP by hash (`ASTRYX_STYLE_HASHES`), never `unsafe-inline`.
- Entries expire after 10 minutes. Expired entries are reported as `expired`, and the call is not run.

### 6.3 Undo

- The change summary comes from `undo.ts` (`listChanges`, `lineDiff`), which reads the journal.
- `undoTask` restores pre-images through `journal.undo`. It refuses if the file changed since the write (`UndoRefused`), and it deletes files the agent created. Undo is file-only; commands and git operations carded as not undoable are marked as such.

### 6.4 Goal

- `goal.ts` holds the goal state machine. Its transitions are pure.
- A verify step stores an argv array. It runs through `command.ts` under the same rules as `run_command`, and its result is recorded with `recordVerify`.
- Goal spend is charged through `policy.ts`.

## 7. Boundaries and invariants

- Pure modules (`gate`, `modes`, `policy`, `goal`, `session` ports, `net` checks, `args`, `model.js`) do no I/O. Their tests run without network or filesystem effects.
- The approval minter is reachable only from `approval.ts`. Import rules forbid `packages/core` loop and tool modules from reaching it. This is a code boundary inside one process; the residual is recorded in ADR-105.
- The provider key is read by `keystore.ts` and sent only by `provider.ts`. It is never logged, returned, or rendered.
- Commands run as argv with `shell:false`, a fixed cwd, and an env allowlist. Approved commands can still reach same-user secrets until an OS sandbox exists (ADR-119).
- Git reads and writes use the single wrapper in `git.ts` (ADR-116).
- Journal writes are atomic and made only by `journal.ts` (ADR-118).
- The server binds to 127.0.0.1 with Host and Origin checks, a per-launch token, and cookie exchange (ADR-121). The launch token is never placed in a URL or query string.

## 8. ADR index

| ADR | Topic | Where it lands |
| --- | --- | --- |
| 101 | Local web app and CLI on 127.0.0.1 | `bin/`, `app/server/index.ts` |
| 102 | Budgets in `budget.json`, maintainer-gated | `budget/`, `scripts/check-budget.mjs` |
| 103 | Two tool classes and a pure gate | `gate.ts` |
| 104 | Plan mode read-only schema (superseded by 126) | none |
| 126 | Co-pilot and Autopilot | `approval.ts`, `agent-runtime.ts` |
| 105 | Approval UI on a second origin | `approval.ts`, `session.ts` |
| 106 | Paste-key in a 0600 file | `keystore.ts` |
| 107 | Inference contract, Workers AI shim | `provider.ts`, `policy.ts` |
| 108 | Connectors deferred, no app-held tokens | not in MVP code |
| 109 | M5 approval and login model | future milestone |
| 110 | Repo visibility and distribution | release process |
| 111 | Node LTS and Vitest, no Bun in the app | see open question in section 9 |
| 112 | No skills in MVP | not in MVP code |
| 113 | `web_fetch` pinned DNS and deny ranges | `net.ts`, `tools/web-fetch.ts` |
| 114 | `run_command` argv, no PTY | `command.ts`, `tools/run-command.ts` |
| 115 | Autonomous auto writes and taint T1 to T5 | `modes.ts`, `session.ts` |
| 116 | Git helper wrapper and refusal list | `git.ts`, `tools/git-read.ts` |
| 117 | Secrets path deny list and redaction | `paths.ts` |
| 118 | Decision log and journal | `journal.ts`, `undo.ts` |
| 119 | Same-user secrets residual for approved commands | `command.ts` |
| 120 | Egress and model routing, no silent fallback | `provider.ts`, `policy.ts` |
| 121 | Host, Origin and cookie exchange | `guard.ts`, `index.ts` |
| 122 | Optional Playwright egress driver for image-egress test | test tooling |

## 9. Open questions

- Runtime: ADR-111 records "Node LTS, Vitest, no Bun in the app", but this repo runs `bun test` and has no Vitest in its test scripts. Which of these is current needs an owner decision, and this document does not resolve it.
- Wiring: `routes-agent.ts` is not mounted in `index.ts`. The mount point, and the order relative to `guard()`, are the other team's decision.
- UI shell: the static shell is the sibling item. Only `app/web/model.js` is in the tree at the time of writing, so the shell's file names and render entry point are not yet fixed here.
- Launcher and server: `flisk-code.ts` depends on `index.ts` exports (`start`). If the other team changes that signature, this section of the doc needs an update.
