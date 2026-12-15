# Super-Orchestrator: a command centre for projects, feature workspaces and an agent team

## Context

The Orchestrator answers every agent from one inbox, and the orchestrator agent drives tiles. Work is still
organised by terminal: nothing in tring says "these four tiles are the payments bugfix, the tester is waiting on
the developer, and two of six tasks are done". Goal (owner): with **Settings → Workflow → Super-Orchestrator**
on, the Orchestrator becomes a command centre. You see every project and every feature workspace. You open one
and get its Kanban board, its terminals and its activity. Agents work as a team on the board's tasks, leave each
other comments, and ask you for the decisions that matter. With the setting off, nothing changes.

The owner's flow: "I get a real ticket, give it to the Super-Orchestrator, it creates a workspace (a tab) with
its own tasks — backend, frontend, security… — and a team of agents works them, using ralph / OMC team skills
where useful."

What already exists and is reused (no second terminal, agent, card or persistence system):

| Need | Already there |
| --- | --- |
| Projects | `ProjectManager` tabs (`projects.json`), `ProjectInfo` in the `state` message |
| Terminals | `Session` / `SessionManager`, `FocusTerminal`, thumbnails, `focus`/`input`/`resize` messages |
| Agent state | hooks → `routeHook` (`hook-route.ts`): `SessionStatus`, `promptedAt`/`stoppedAt`, `agentCwd`, `claude` conversation, open inbox cards, `exitCode` |
| Where an agent works | `realGit.place()` (`git-worktrees.ts`): repo, branch, worktree |
| Approvals | `Inbox` + `InboxPanel` cards (permission, question, reply, workflow, feature), held hook requests, `AutoAnswerer` |
| Tickets | multi-PR `Ticket` / `TicketView` (`workflow/`) |
| Starting agents | orchestrator tools `create_session` (worktree from `branch`/`base`), `send_prompt` safety rules, `typePrompt` |
| MCP relay | `tring-mcp` (`mcp-cli.ts`), `--api orchestrator|stack` |
| Persistence | JSON under `configDir()`, `writeAtomic` |
| Settings | `WorkflowSettings` (`workflow.json`, `GET/POST /api/workflow`, `workflowSection()`) |
| Transcripts | `readTranscript()` (`transcript.ts`) |
| Uncommitted diff | `gitDiff()` (`git-diff.ts`) |
| PRs | `Forge` (`workflow/forge.ts`), `Ticket.prs[].prUrl` |

## Decisions (2026-12-14, grill-me with the owner)

- **Q1 Takeover**: full command centre. With the setting on, the Orchestrator view covers ring and centre;
  closing it brings the normal ring back. The Terminals view reuses the real `FocusTerminal`.
- **Q2 Workspaces**: derived + tickets + manual. Discovery groups each tab's tiles by repo + branch (from
  `agentCwd`, else cwd, through `place()`); each multi-PR ticket is a workspace; the user can create, rename,
  attach and detach. Stored in `workspaces.json`.
- **Q3 Who writes the board**: the user, the orchestrator agent and every tile agent: a team that comments,
  hands over and asks for decisions. Every change records its `Actor`.
- **Q4 Phone**: a usable stacked view: overview, board as one column at a time with *Move to…* instead of drag,
  agents, approvals.
- **Q5 Tile access**: a one-click user-scope MCP server `tring-team` (Settings button, like *Install hooks*).
  It identifies the tile by `TRING_SESSION_ID`, lists no tools outside tring, uninstalls cleanly.
- **Q6 Decisions**: `request_decision` makes a Decision card in the global approval queue (push on the phone),
  linked to the task. The agent may keep working. The answer is posted as a comment and typed into the asking
  tile when it is next idle, with `send_prompt`'s safety rules.
- **Q7 Comms**: pull plus mention push. Agents read the board and threads with tools. An `@mention` of a tile or
  role, or a task assigned to it, is typed into that tile when idle.
- **Q8 Engine**: a new light team flow, not the multi-PR stack engine. The orchestrator calls
  `start_workspace` (tab + workspace + worktrees), proposes tasks, you approve once, then it `assign_task`s
  role agents. Agents may use ralph / `team` / other OMC skills. The multi-PR engine is untouched; its tickets
  appear as read-only workspaces.
- **Q9 Git**: one feature branch + worktree per repo per workspace, shared by that repo's agents. Nothing is
  pushed without the user's click (existing hooks and permission prompts stay in force).
- **Q10 Approval**: the task plan is approved once (an *Approve plan* card). After that the orchestrator may
  spawn and assign agents freely within the workspace's agent limit (default: Settings' `maxAgents`, 4).

## 1. Setting

`WorkflowSettings.superOrchestrator: boolean` (default false), in `workflow.json` so phone and desktop agree.
Settings → Workflow shows it as a toggle with a hint; below it, the `tring-team` MCP status with
*Install* / *Uninstall*. **Off means off**: no `team` broadcasts (one `{enabled:false}` state at most), `team`
messages refused, no team tools listed (orchestrator or tiles), `TRING.md` unchanged, the UI unchanged.

## 2. Data (`shared/src/team.ts`)

Types: `Workspace`, `TeamTask`, `TeamComment`, `TeamDecision`, `WorkspaceNote`, `ActivityEvent`, `AgentView`,
`WorkspaceView`, `TeamState`, `WorkspaceGit`, `TeamOp`. Managed vs reported is a type-level split: a task's
`column` is only ever changed by an `Actor`; an agent's progress is `TaskReport` (what it said), shown apart.

Persistence: `<configDir>/team.json` `{version:1, workspaces, tasks, comments, decisions, notes, activity}`
(atomic, 0600; activity capped at 2000, comments per workspace unbounded but sent capped at the latest 500).
Workspace memory is also rendered to `<configDir>/workspaces/<id>/CONTEXT.md` (outside every repo, rewritten on
change) so an agent can read it as a file: brief, requirements, plan, decisions, discoveries, handovers, tasks.

## 3. Discovery (pure, `server/src/team/discover.ts`)

Input: projects with sessions, each session's git place (`repo`, `branch`, `worktree`) or null, tickets, stored
workspaces. Output: `WorkspaceView[]`.
- Each tab is a project. For each tab, each tile not already covered by a stored workspace's `tiles` is grouped
  into a `derived` workspace with id `d-<hash(derivedKey)>`, by the first that applies:
  1. Its ticket key (`CHV-1234`): from its name, its conversation's title, its linked worktree's branch, its first
     prompt (key `<tab>|#<KEY>`; named by the tile name carrying the key, else such a branch, else the key). A
     `team` or `manual` workspace with that `ticketKey` (not done or archived) takes the tile instead.
  2. The linked worktree it works in: the one its agent is in, else the one whose files it has edited most (its
     transcript), so an agent started in a main checkout that edits a worktree by its paths is that worktree's (key
     `<tab>|<repo>|<branch>`, named after the branch; a detached one by folder).
  3. Otherwise a workspace of its own (key `<tab>|@<slot>`, named after the tile).
  A main checkout's branch never groups tiles: tiles merely started in the same checkout are not that branch's work.
  A tile's own stored workspace (`<tab>|@<slot>`) goes with it when its key or worktree becomes known later (its first
  prompt is read after it starts), so its tasks are not left behind on a duplicate.
  A workspace stored under the old `<tab>|<repo>|<branch>` key is taken over by the tiles of the ticket its branch
  names; a stored derived workspace with no tiles and nothing on the board (and not renamed) is not shown.
- A stored workspace's `tiles` and `detached` adjust membership. A stored `derived` workspace keeps its tasks
  even when its tiles close (shown with 0 terminals).
- Each multi-PR ticket is a `ticket` workspace (projectId = ticket tab), its tiles = the ticket tab's tiles.
- A workspace whose tab is gone keeps `projectId: null`, its tasks, and shows "tab closed"; renamed tabs just
  show the new name (keyed by id). Nothing is hardcoded: every name comes from state.
- Git places are cached per cwd and refreshed every 10 s (and on SessionStart/PostToolUse of a git command),
  never on the hot path.

## 4. Agent views (pure, `server/src/team/agents.ts`)

One `AgentView` per live session from: `Session.info()`, `claude` conversation, `promptedAt`/`stoppedAt`/
`tracker.since`, open inbox cards (`waiting` = the oldest open card's kind; decision cards count), `exitCode`
(non-zero → `error`), `PostToolUseFailure` hook's last error (kept on the session, cleared on next prompt), model
from the transcript's last assistant message (`message.model`, cached by transcript mtime). `role` and
`workspaceId` / `taskIds` come from the board. Nothing is invented: an unknown model is `null`.

## 5. Server (`server/src/team/`)

- `store.ts`: `TeamStore` load/save/atomic write.
- `board.ts`: pure operations: `apply(state, op, actor, now, newId)` → new state + activity events, with
  validation (unknown ids, columns, priorities, an empty title, ticket workspaces are read-only for tasks? no —
  tasks may be added to any workspace). Order maintenance on move. Mentions parsed from comment text.
- `team.ts`: `Team` service: holds store, recomputes `TeamState` (debounced 100 ms) on `pm.onChange`, session
  status, inbox changes, ticket changes, git refresh; broadcasts `team` to authed clients only when
  `superOrchestrator` is on. Delivers mentions, assignments and decision answers to idle tiles (`deliver.ts`):
  queue per tile; delivered when the tile is a Claude tile, not busy, has no open permission/question card, at
  least 1.5 s since output; bracketed paste + `\r` via the existing `typePrompt`. A closed tile's messages wait
  (shown "pending delivery").
- WS: `{type:'team', op}` → `Team.apply(op, {kind:'user', label:'you'})`; errors as `error` message.
- Inbox: decisions → `kind: 'decision'` cards (options as actions, plus *Answer…* needsText);
  plan approval → `kind: 'team'` card with *Approve plan* / *Change…*; `action` messages on these item ids go to
  `Team`. Notifier treats both like question cards (push on phone).
- HTTP: `GET /api/team/workspaces/:id/git` → `WorkspaceGit` (log -10, `rev-list --left-right --count` vs
  upstream or base, `gitDiff` summary, PR url from ticket or forge when available). `GET/POST /api/team/mcp`
  (status / install / uninstall).
- Hook route: record `PostToolUseFailure` error text and git commits (PostToolUse of Bash `git commit` → a
  `commit` activity in that tile's workspace; a branch change between refreshes → `branch-changed`).

## 6. Team MCP (`--api team`)

`tring-mcp --api team` (same relay) talks to `GET /api/team/tools`, `POST /api/team/call` with the session's
`TRING_TOKEN` and header `x-tring-session: $TRING_SESSION_ID`. With no `TRING_SESSION_ID`/`TRING_URL` the relay
answers `tools/list` with `[]` (Claude outside tring unaffected). The daemon lists no tools while the setting is
off or the session is unknown. The actor is `agent` with that session's id and tile name.

Install: `tring team-mcp install|uninstall|status` and `POST /api/team/mcp`, running
`claude mcp add --scope user tring-team -- node <dist>/tring-mcp.js --api team` (and `claude mcp remove
--scope user tring-team`), never editing `~/.claude.json` by hand.

Tools (tile agent):

| Tool | Does |
| --- | --- |
| `team_context` | This tile's workspace, its role, the brief, memory notes, the board (tasks with keys), open decisions, the latest comments, and instructions. Pre-read before working. |
| `list_tasks {column?}` / `get_task {task}` | Tasks; one task with its comments. |
| `create_task {title, description?, priority?, role?}` | A new backlog task. |
| `update_task {task, column?, title?, description?, blocked_reason?}` | Moves / edits; moving to `blocked` needs a reason. |
| `claim_task {task}` | Assigns it to the caller, moves backlog → in-progress. |
| `report_progress {task, note, percent?}` | Sets the task's `TaskReport` (reported, shown apart). |
| `comment {task?, text}` | A comment; `@role` / `@slot-N` / `@orchestrator` / `@user` mentions are delivered. |
| `request_decision {question, options?, context?, task?}` | A Decision card; returns its id; answer arrives later as a prompt and a comment. |
| `add_note {kind, text, task?}` | Workspace memory (requirement, plan, decision, discovery, handover, note). |
| `handover {task, to_role?, summary}` | A handover note, the task back to backlog (or to the role), unassigned. |

Orchestrator agent (in `orchestrator-tools.ts`, only while the setting is on): all of the above with a
`workspace` argument, plus `list_workspaces`, `start_workspace {name, ticket_key?, brief, repos:[{path, base?}],
branch?}` (creates a tab, a `team` workspace in phase `planning`, a worktree per repo on one feature branch via
the existing worktree code; asks the user like `create_session`), `propose_plan {workspace, tasks:[...]}`
(creates backlog tasks, phase `awaiting-approval`, the *Approve plan* card), `assign_task {task, role?, prompt?,
model?}` (refused before approval and beyond `maxAgents` live agents; opens a tile in the workspace tab in the
repo's worktree with `claude` and a role brief, records `assignee` and role, types the brief when ready like
`create_session`), `answer_comment`. `TRING.md` gets a "Super-Orchestrator" section only while on: how to run a
ticket as a team (start_workspace → propose_plan → wait for approval → assign_task per role; prefer the
`ralph` / `team` OMC skills inside a tile when installed; never push without the user).

Role brief (typed into an assigned tile): workspace, ticket text, its task, its role's duties, "call
`team_context` first; keep your task's column true; report progress; comment and @mention instead of guessing;
`request_decision` for anything only the user can decide; add notes for discoveries and handovers; never push or
open PRs unless the user asked".

## 7. UI (`web/src/super/`)

Mounted when the setting is on and the Orchestrator is open (`tring.orchestrator`). It covers `#ring`'s area;
the tab bar stays. Layout (desktop): a left rail (Projects → workspaces, search, filters), a main area, a right
rail (Agents + Approvals, resizable with `split.ts`-style handles, widths in localStorage). Breadcrumb always
visible: `Super-Orchestrator › <project> › <workspace> › Board|Terminals|Activity|Context`.

- **Overview**: workspace cards grouped by project: name, source badge, repo + branch (mono), terminals,
  active agents, status dot (shared status colours), task progress `done/total` bar, approvals / errors chips.
  Search (name, branch, repo, task titles) and filters (status, has approvals, source). *New workspace*.
- **Workspace → Board**: five columns; compact cards (key, title, priority, role, assignee chip with live status
  dot, reported progress bar labelled "reported", timestamps on hover, open-terminal button). Pointer-event drag
  and drop between and within columns (no library); keyboard: Enter opens, `M` move menu. *Add task* per column.
  Task drawer: edit title/description/priority/role, assign (live tiles in the workspace), move, block with reason,
  comments thread with @mentions and the comment box, decisions, report, timestamps, created by. Header: progress,
  approvals, workspace status, agents strip.
- **Terminals**: thumbnails of the workspace's tiles (`thumbnail.ts`); selecting one mounts the real
  `FocusTerminal` large (the same instance main.ts uses, re-parented, or the existing focus flow). Back to the
  board keeps the board's scroll and drawer state.
- **Activity**: the workspace's events newest first, kinds with icons and actors; filter by kind.
- **Context**: memory notes by kind (add / view), brief, git panel (`WorkspaceGit`: branch, ahead/behind,
  commits, uncommitted files, PR link). Fetched on open and every 15 s while visible.
- **Agents (global)**: every agent: project, workspace, task, role, model, status, waiting, error, last
  activity; click → its workspace's Terminals with that tile selected.
- **Approvals (global)**: the existing `InboxPanel` reused as the queue (permission, question, reply, decision,
  team cards) so every safety mechanism stays as is.
- Visual: theme.css tokens (dark, `--emerald`/`--deep` accents, `--mono`), thin borders, dense rows, a soft
  pulse on busy dots only (`prefers-reduced-motion` respected).
- **Phone**: one column of stacked sections: overview, workspace with a column switcher (chips) and *Move to…*
  menus, agents, approvals; Terminals opens the normal phone focus.

## 8. Limits and non-goals

- No dependency graphs, auto dependency resolution or workflow automation beyond the agents' own tools.
- Subagents are not tracked (Claude Code's `SubagentStop` carries no identity tring can use today); shown as not
  available rather than guessed.
- Model is known only when the transcript says so; plain shells show "—".
- Agents outside Claude Code get no team tools (Codex etc.), but still appear with reported status.
- tring never infers task progress or completion from terminal output.

## 9. Tests

Pure: discovery (grouping, attach/detach, closed tab, ticket mirror), board ops (every op, ordering, validation,
actors, mentions), agent views (waiting, error, model), delivery queue (idle gating, pending while closed),
CONTEXT.md rendering, settings merge (off by default), team tool permissions (off → no tools; unknown session),
plan approval gate and agent limit for `assign_task`. Server integration: `team` WS op round trip;
`/api/team/call` as a tile; decision card action → answer → delivery. Web: pure view-models (overview filter,
board columns, drag index maths, breadcrumb, phone column switcher). Off means off: no `team` message, tools
lists unchanged. Manual: browser run with two tabs, a derived workspace, a manual task dragged across columns, a
decision answered from the queue.

## As built (2026-12-14)

Module map:

| Module | Does |
| --- | --- |
| `server/src/team/board.ts` | Pure board ops: `apply(state, op, actor, now, newId, ctx)`; `TeamOp` plus the tools' `AgentOp`s (`claimTask`, `reportProgress`, `requestDecision`, `withdrawDecision`, `handover`, `proposePlan`, `startWorkspace`, `logActivity`, `markDelivered`); `TEAM_OPS` is what a screen may send |
| `server/src/team/store.ts` | `team.json` and each stored workspace's `CONTEXT.md` |
| `server/src/team/discover.ts` | Pure discovery and the workspace card figures (`summarize`) |
| `server/src/team/agents.ts` | Pure `AgentView`s; the transcript's model, cached by size and mtime |
| `server/src/team/git.ts` | A tile's git place (with origin's default branch) and `WorkspaceGit` |
| `server/src/team/team.ts` | The `Team` service: recompute, broadcast, cards, hooks, git refresh; `DeliveryQueue` |
| `server/src/team/deliver.ts` | `Deliverer`: the per-tile delivery queues |
| `server/src/team/tools.ts` | The tile tools (`TileTools`) and the board tools the orchestrator gets with `workspace` |
| `server/src/team/orchestrate.ts` | `TeamFlow`: `list_workspaces`, `start_workspace`, `propose_plan`, `assign_task` |
| `server/src/team/brief.ts` | The role brief, pure |
| `server/src/team/mcp-install.ts` | `claude mcp get/add/remove --scope user tring-team` |
| `web/src/super/*` | `super-view.ts` (mount), `board-view.ts`, `workspace-views.ts`; pure view-models `overview-model.ts`, `board-model.ts`, `nav-model.ts`, `agents-model.ts` |

Deviations from the design above:

- `apply` takes a sixth `ctx` (`tile(sessionId)`, `discovered(id)`, `maxAgents`): ops name live tiles, and a
  discovered workspace is stored the first time something changes it.
- `Team.run(op, actor, {deliver})` returns the whole result (new state, events, created id); `assign_task` passes
  `deliver: false` because its brief already says everything.
- Extra activity kinds: `workspace-updated`, `workspace-deleted`, `decision-withdrawn`. `Workspace` gains
  `taskSeq` (a deleted task's key is never reused) and `renamed` (a derived workspace you named stops following
  its branch or tab name).
- Persistence is `team.json` (§2), not `workspaces.json` (Q2).
- Decision and plan cards have no tile (`sessionId ''`), like a ticket's cards, so prompts and exits do not drop
  them; an agent's `waiting: 'decision'` comes from the board. Ids: `team-decision:<id>`, `team-plan:<workspaceId>`.
  The first sync after a restart is not announced again.
- A derived workspace is named after its branch unless that is origin's default branch (`origin/HEAD`); no
  branch names are built in. A ticket tab's tiles belong to the ticket's workspace only.
- *Change…* on the plan card puts the workspace back in planning and comments `@orchestrator` with your words.
- `assign_task` types the brief with create_session's ready wait; when Claude Code is not ready in time the brief
  is queued for delivery instead.
- No `agent-started` / `agent-stopped` / `agent-exited` activity is emitted yet.

Limitations:

- Subagents are not tracked. The model is known only when the transcript says so.
- Agents other than Claude Code get no team tools, and delivery waits for an idle Claude Code tile (no open
  permission or question card, 1.5 s quiet); a closed tile's queue waits for its slot to reopen with the same
  conversation. Queues are not kept across a restart.
- `start_workspace` and `assign_task` are covered by stub tests only; they have not yet been run with a real
  Claude Code in this change.

Known issues, left for a separate fix (in `orchestrator-tools.ts` before this change): `squash` uses `/s+/g`
where `/\s+/g` was meant, and `resolve` matches `/^asleep:(.+):(d+)$/` where `(\d+)` was meant.
