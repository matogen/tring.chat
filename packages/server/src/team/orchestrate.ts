import path from 'node:path'
import type { ProjectInfo } from '@tring/shared/protocol'
import { TASK_PRIORITIES, type Actor, type TaskPriority, type WorkspaceRepo, type WorkspaceView } from '@tring/shared/team'
import { TAB_NAME_MAX, ToolError, type PromptOutcome, type ToolDef, type ToolSession } from '../orchestrator-tools.ts'
import { branchSlug } from '../git-worktrees.ts'
import { findTask, onUnfinishedWork } from './board.ts'
import { roleBrief } from './brief.ts'
import { findMember, memberLabel } from './roster.ts'
import type { TilePlace } from './discover.ts'
import { teamPlace } from './git.ts'
import { TEAM_OFF, type DeliveryQueue, type Team } from './team.ts'
import { ORCHESTRATOR_BOARD_TOOLS, runBoardTool, str, WORKSPACE } from './tools.ts'

/**
 * The orchestrator agent's team flow (spec §6, Q8–Q10): start a workspace
 * for a ticket (a tab, one feature branch and worktree per repo), propose its
 * task plan, wait for the user to approve it once, then assign tasks to role
 * agents it opens in the workspace's tab. Listed only while the
 * Super-Orchestrator is on.
 */

const ORCHESTRATOR: Actor = { kind: 'orchestrator', label: 'orchestrator' }
/**
 * A Workspace Orchestrator (workspace-agents.ts) acts as an orchestrator, so
 * it may open its workspace's tiles (board.ts spawnedTile). `scoped`: it acts
 * for the user, so its changes are news to the team lead as the user's are,
 * and the answers to its decisions and comments go back to it (team.ts).
 */
export const WORKSPACE_ORCHESTRATOR: Actor = { kind: 'orchestrator', label: 'workspace orchestrator', scoped: true }

/** What a Workspace Orchestrator may call: its workspace's board and agents, never another's or a new one. */
const SCOPED_BOARD = ['workspace_context', 'list_tasks', 'get_task', 'create_task', 'update_task', 'comment', 'request_decision', 'add_note', 'answer_comment']
const SCOPED_FLOW = ['propose_plan', 'assign_task']

/** A tool as a Workspace Orchestrator sees it: no `workspace` argument, its own is implied. */
function unscoped(t: ToolDef): ToolDef {
  const schema = t.inputSchema as { properties: Record<string, unknown>; required?: string[] }
  const { workspace: _workspace, ...properties } = schema.properties
  const required = (schema.required ?? []).filter((r) => r !== 'workspace')
  const { required: _required, ...rest } = schema
  return {
    name: t.name,
    description: t.description.replace(/\ba workspace's\b/i, 'this workspace\'s'),
    inputSchema: { ...rest, properties, ...(required.length ? { required } : {}) },
  }
}

export const TEAM_FLOW_TOOLS: ToolDef[] = [
  {
    name: 'list_workspaces',
    description: 'Every Super-Orchestrator workspace: its project tab, source, phase, repos and branch, task counts, agents, approvals and errors.',
    inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Only this project tab (name or id).' } }, additionalProperties: false },
  },
  {
    name: 'start_workspace',
    description: 'Start a team workspace for a ticket: opens a tab, makes one feature branch with a git worktree per repository (from `base`, default develop when there is one, else origin\'s default branch), and a workspace in planning. Next: propose_plan.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'A short name, e.g. the ticket title.' },
        ticket_key: { type: 'string' },
        brief: { type: 'string', description: 'The ticket\'s full text, or what the user asked for. Every agent reads it.' },
        repos: {
          type: 'array', minItems: 1,
          items: { type: 'object', properties: { path: { type: 'string', description: 'The repository\'s main checkout.' }, base: { type: 'string' } }, required: ['path'], additionalProperties: false },
        },
        branch: { type: 'string', description: 'The feature branch; default feature/<ticket key or name>.' },
      },
      required: ['name', 'brief', 'repos'],
      additionalProperties: false,
    },
  },
  {
    name: 'propose_plan',
    description: 'Propose a workspace\'s tasks: they are added to its backlog and the user gets one "Approve plan" card. Assign nothing until it is approved.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: WORKSPACE,
        tasks: {
          type: 'array', minItems: 1,
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' }, description: { type: 'string' }, role: { type: 'string' }, priority: { type: 'string', enum: [...TASK_PRIORITIES] },
              member: { type: 'string', description: 'The roster member you suggest takes it, by name; the user approves the plan as usual.' },
            },
            required: ['title'], additionalProperties: false,
          },
        },
      },
      required: ['workspace', 'tasks'],
      additionalProperties: false,
    },
  },
  {
    name: 'assign_task',
    description: 'Give a task to an agent: opens a tile running Claude Code in the workspace\'s tab, in the repository\'s worktree, records it as the assignee with its role, and types its role brief once it is ready. With `member`, a roster member takes it: one whose agent is idle gets it in its own tile; otherwise a tile is opened for it, under its name. Refused before the plan is approved and when the workspace already runs its agent limit.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: WORKSPACE,
        task: { type: 'string', description: 'A task key such as "T3", or a task id.' },
        member: { type: 'string', description: 'A roster member by name ("Maya"): it takes the task, in its role.' },
        role: { type: 'string', description: 'developer, tester, code-reviewer, security-reviewer, architect, researcher or another label; default the member\'s, else the task\'s role.' },
        repo: { type: 'string', description: 'Which of the workspace\'s repositories to work in; default the first.' },
        model: { type: 'string', description: 'A Claude model for this agent (claude --model).' },
        prompt: { type: 'string', description: 'Extra instructions for this agent, added to its brief.' },
      },
      required: ['workspace', 'task'],
      additionalProperties: false,
    },
  },
]

export interface TeamFlowDeps {
  team: Team
  pm: {
    list(): ProjectInfo[]
    createProject(name: string, root: string, activate?: boolean): string
    create(projectId: string, spec: { cwd: string; command: string; name: string | null }): ToolSession | null
    findSession(id: string): ToolSession | undefined
  }
  /** The worktree for a branch (OrchestratorTools.worktreeFor): the one it is checked out in, or a new one. */
  worktree(repoDir: string, branch: string, base: string): Promise<{ dir: string; note: string }>
  /** What a new branch starts from in this repo: develop, else origin's default branch. */
  baseOf(repoDir: string): Promise<string>
  /** Types `text` once Claude Code in `s` is ready (create_session's wait), confirmed; not typed when it never was, and why. */
  promptWhenReady(s: ToolSession, text: string, signal?: AbortSignal): Promise<PromptOutcome>
  /** Where a brief goes when the tile was not ready in time: typed once it is. */
  deliver?: DeliveryQueue
  place?(dir: string): Promise<TilePlace | null>
}

export class TeamFlow {
  constructor(private readonly d: TeamFlowDeps) {}

  enabled(): boolean {
    return this.d.team.enabled
  }

  tools(): ToolDef[] {
    return [...TEAM_FLOW_TOOLS, ...ORCHESTRATOR_BOARD_TOOLS]
  }

  has(name: string): boolean {
    return this.tools().some((t) => t.name === name)
  }

  /** A Workspace Orchestrator's board tools: the orchestrator's own for one workspace, with no `workspace` to name. */
  scopedTools(): ToolDef[] {
    return this.tools().filter((t) => this.scopedHas(t.name)).map(unscoped)
  }

  scopedHas(name: string): boolean {
    return SCOPED_BOARD.includes(name) || SCOPED_FLOW.includes(name)
  }

  /**
   * A Workspace Orchestrator's call: always on `workspaceId`. A `workspace`
   * it names anyway must be that one, and a comment it answers must be in it,
   * so it cannot reach another workspace by id, name or comment.
   */
  async callScoped(workspaceId: string, name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
    if (!this.enabled()) throw new ToolError(TEAM_OFF)
    const ws = this.views().find((w) => w.id === workspaceId)
    if (!ws) throw new ToolError('this workspace no longer exists')
    if (!this.scopedHas(name)) throw new ToolError(`${name} is not a Workspace Orchestrator tool: it works on ${ws.name} only`)
    const named = str(args['workspace'])?.toLowerCase()
    if (named && named !== ws.id.toLowerCase() && named !== ws.name.toLowerCase() && named !== ws.ticketKey?.toLowerCase()) {
      throw new ToolError(`this conversation is ${ws.name}'s only; another workspace is the Super-Orchestrator's`)
    }
    if (name === 'answer_comment') {
      const c = this.d.team.board().comments.find((x) => x.id === str(args['comment']))
      if (!c || c.workspaceId !== ws.id) throw new ToolError(`no comment ${String(args['comment'] ?? '')} in ${ws.name}`)
    }
    return this.call(name, { ...args, workspace: ws.id }, signal, WORKSPACE_ORCHESTRATOR)
  }

  /** One of `workspaceId`'s tiles by id, slot ("3", "slot-3", "<tab>/3") or name; never a tile outside it. */
  sessionIn(workspaceId: string, ref: unknown): ToolSession {
    const r = str(ref)
    if (!r) throw new ToolError('session is required')
    const ws = this.views().find((w) => w.id === workspaceId)
    if (!ws) throw new ToolError('this workspace no longer exists')
    const mine = ws.sessionIds.map((id) => this.d.pm.findSession(id)).filter((s): s is ToolSession => !!s)
    const slot = /^(?:.*\/|slot-?)?(\d+)$/i.exec(r)
    const low = r.replace(/^@/, '').toLowerCase()
    const s = mine.find((x) => x.id === r) ??
      (slot ? mine.find((x) => x.slot === Number(slot[1])) : undefined) ??
      mine.find((x) => x.name?.toLowerCase() === low)
    if (!s) {
      throw new ToolError(`no tile "${r}" in ${ws.name}; its tiles: ${mine.map((x) => `${x.name ?? 'unnamed'} (slot ${x.slot})`).join(', ') || 'none'}`)
    }
    return s
  }

  async call(name: string, args: Record<string, unknown>, signal?: AbortSignal, actor: Actor = ORCHESTRATOR): Promise<string> {
    if (!this.enabled()) throw new ToolError(TEAM_OFF)
    switch (name) {
      case 'list_workspaces': return this.listWorkspaces(str(args['project']))
      case 'start_workspace': return this.startWorkspace(args)
      case 'propose_plan': return this.proposePlan(args, actor)
      case 'assign_task': return this.assignTask(args, signal, actor)
      case 'answer_comment': {
        // A comment is found by its id alone; its workspace comes with it.
        const c = this.d.team.board().comments.find((x) => x.id === str(args['comment']))
        if (!c) throw new ToolError(`no comment ${String(args['comment'] ?? '')}`)
        return runBoardTool(this.d.team, name, args, { actor, workspaceId: c.workspaceId })
      }
    }
    if (!ORCHESTRATOR_BOARD_TOOLS.some((t) => t.name === name)) throw new ToolError(`unknown tool ${name}`)
    return runBoardTool(this.d.team, name, args, { actor, workspaceId: this.workspace(args['workspace']).id })
  }

  private views(): WorkspaceView[] {
    return this.d.team.state()?.workspaces ?? []
  }

  /** By id, name or ticket key (any case). */
  private workspace(ref: unknown): WorkspaceView {
    const r = str(ref)
    if (!r) throw new ToolError('workspace is required')
    const all = this.views()
    const byId = all.find((w) => w.id === r)
    if (byId) return byId
    const low = r.toLowerCase()
    const named = all.filter((w) => w.name.toLowerCase() === low || w.ticketKey?.toLowerCase() === low)
    if (named.length === 1) return named[0]!
    throw new ToolError(named.length ? `"${r}" names ${named.length} workspaces; use its id from list_workspaces` : `no workspace ${r}; see list_workspaces`)
  }

  private listWorkspaces(project: string | undefined): string {
    const p = project?.toLowerCase()
    const all = this.views().filter((w) => !p || w.projectId === project || w.projectName?.toLowerCase() === p)
    if (!all.length) return 'No workspaces.'
    return all.map((w) => {
      const c = w.counts
      const repos = w.repos.map((r) => `${r.repo}${r.branch ? `@${r.branch}` : ''}`).join(', ')
      return `- **${w.name}** (id ${w.id}) — ${w.source}, ${w.phase}, tab ${w.projectName ?? 'closed'}${repos ? `, ${repos}` : ''}; ` +
        `tasks ${c.backlog} backlog / ${c['in-progress']} in progress / ${c.review} review / ${c.done} done / ${c.blocked} blocked; ` +
        `${w.activeAgents} agents of ${w.maxAgents}; ${w.approvals} approvals; ${w.errors} errors; ${w.status}`
    }).join('\n')
  }

  private async startWorkspace(args: Record<string, unknown>): Promise<string> {
    const name = str(args['name'])
    if (!name) throw new ToolError('name is required')
    const brief = String(args['brief'] ?? '').trim()
    const ticketKey = str(args['ticket_key']) ?? null
    const repos = Array.isArray(args['repos']) ? args['repos'] as Array<Record<string, unknown>> : []
    if (!repos.length) throw new ToolError('repos is required: each repository\'s path')
    const places: Array<{ place: TilePlace; base: string | undefined }> = []
    for (const r of repos) {
      const p = str(r['path'])
      if (!p || !path.isAbsolute(p)) throw new ToolError(`"${String(r['path'] ?? '')}" is not an absolute path`)
      const place = await (this.d.place ?? teamPlace)(p)
      if (!place) throw new ToolError(`${p} is not a git repository`)
      places.push({ place, base: str(r['base']) })
    }
    const branch = str(args['branch']) ?? `feature/${branchSlug(ticketKey ?? name).toLowerCase()}`
    const made: WorkspaceRepo[] = []
    const notes: string[] = []
    for (const { place, base } of places) {
      const from = base ?? await this.d.baseOf(place.root)
      const wt = await this.d.worktree(place.root, branch, from)
      made.push({ repo: place.repo, root: place.root, branch, worktree: wt.dir, baseBranch: from.replace(/^origin\//, '') })
      notes.push(`${place.repo}: ${wt.note}`)
    }
    const tab = (ticketKey && !name.startsWith(ticketKey) ? `${ticketKey} ${name}` : name).slice(0, TAB_NAME_MAX)
    const projectId = this.d.pm.createProject(tab, made[0]!.worktree!, false)
    const r = this.d.team.run({ op: 'startWorkspace', name, projectId, brief, ticketKey, repos: made }, ORCHESTRATOR)
    if (r.error) throw new ToolError(r.error)
    const roster = this.d.team.board().workspaces.find((w) => w.id === r.id)?.roster ?? []
    return `Started workspace "${name}" (id ${r.id}) in a new tab "${tab}", on ${branch}.\n${notes.join('\n')}\n` +
      (roster.length ? `Its team: ${roster.map(memberLabel).join(', ')}. No agent runs until a member is given a task.\n` : '') +
      'Next: propose_plan with its tasks (each may name a member), then wait for the user to approve the plan.'
  }

  private proposePlan(args: Record<string, unknown>, actor: Actor): string {
    const ws = this.workspace(args['workspace'])
    const tasks = (Array.isArray(args['tasks']) ? args['tasks'] as Array<Record<string, unknown>> : []).map((t) => ({
      title: String(t['title'] ?? ''),
      ...(str(t['description']) ? { description: str(t['description'])! } : {}),
      ...(str(t['role']) ? { role: str(t['role'])! } : {}),
      ...(str(t['member']) ? { member: str(t['member'])! } : {}),
      ...(str(t['priority']) ? { priority: str(t['priority']) as TaskPriority } : {}),
    }))
    const r = this.d.team.run({ op: 'proposePlan', workspaceId: ws.id, tasks }, actor)
    if (r.error) throw new ToolError(r.error)
    return `Proposed ${tasks.length} task${tasks.length === 1 ? '' : 's'} for ${ws.name}. The user has an "Approve plan" card; ` +
      'you will be told when it is approved. Assign nothing until then.'
  }

  private async assignTask(args: Record<string, unknown>, signal: AbortSignal | undefined, actor: Actor): Promise<string> {
    const team = this.d.team
    const ws = this.workspace(args['workspace'])
    const ref = str(args['task'])
    const task = ref ? findTask(team.board(), ref, ws.id) : undefined
    if (!task) throw new ToolError(`no task ${ref ?? ''} in ${ws.name}; see list_tasks`)
    const model = str(args['model'])
    if (model && !/^[A-Za-z0-9][\w.:[\]-]*$/.test(model)) throw new ToolError(`"${model}" is not a model name`)
    if (task.column === 'done') throw new ToolError(`${task.key} is done; create a new task for more work`)
    const holder = task.assignee?.sessionId ? this.d.pm.findSession(task.assignee.sessionId) : undefined
    if (holder && holder.tracker.status !== 'exited') {
      throw new ToolError(`${task.key} is assigned to ${task.assignee!.name ?? `slot ${task.assignee!.slot}`}, which is still running; ` +
        'ask the user to unassign it first (or have that agent hand it over)')
    }
    if (ws.phase === 'planning' || ws.phase === 'awaiting-approval') {
      throw new ToolError(`the plan for ${ws.name} is not approved yet: propose_plan, then wait for the user to approve it`)
    }
    if (ws.phase !== 'active') throw new ToolError(`${ws.name} is ${ws.phase}`)
    if (!ws.projectId) throw new ToolError(`${ws.name}'s tab is closed`)
    const live = this.liveAgents(ws)
    if (live >= ws.maxAgents) {
      throw new ToolError(`${ws.name} already runs ${live} agent${live === 1 ? '' : 's'} on unfinished tasks, its limit; wait for one to finish its task (done frees its place), or ask the user to raise the limit`)
    }
    const memberRef = str(args['member'])
    const roster = team.board().workspaces.find((w) => w.id === ws.id)?.roster ?? []
    const member = memberRef ? findMember(roster, memberRef) : undefined
    if (memberRef && !member) throw new ToolError(`${ws.name} has no member ${memberRef}; its team: ${roster.map(memberLabel).join(', ') || 'none'}`)
    // A member whose agent still runs takes the task in its own tile, once it has finished what it held.
    // Its agent as the board knows it (agents.ts): by session or conversation, and only while it is this workspace's.
    const running = member ? team.state()?.agents.find((a) => a.member === member.name && a.workspaceId === ws.id && a.status !== 'exited') : undefined
    const seat = running ? this.d.pm.findSession(running.sessionId) : undefined
    if (member && seat && seat.tracker.status !== 'exited') {
      const open = team.board().tasks.filter((t) => t.member === member.id && t.id !== task.id && t.column !== 'done')
      if (open.length) {
        throw new ToolError(`${member.name} is still on ${open.map((t) => t.key).join(', ')}; give ${task.key} to another member, or wait until ${member.name} has finished`)
      }
      const again = team.run({ op: 'assignTask', taskId: task.id, sessionId: seat.id, memberId: member.id }, actor)
      if (again.error) throw new ToolError(again.error)
      return `Gave ${task.key} to ${memberLabel(member)}, whose agent is idle in slot ${seat.slot}; it is told when it is next free.`
    }
    const repoName = str(args['repo'])
    const repo = repoName ? ws.repos.find((r) => r.repo === repoName) : ws.repos[0]
    if (repoName && !repo) throw new ToolError(`${ws.name} has no repository ${repoName}`)
    const dir = repo ? repo.worktree ?? repo.root : this.d.pm.list().find((p) => p.id === ws.projectId)?.root
    if (!dir) throw new ToolError(`${ws.name} has no repository or tab folder to work in`)
    const role = str(args['role'])?.toLowerCase() ?? member?.role ?? task.role
    const tileName = member ? memberLabel({ name: member.name, role: role ?? member.role }) : `${role ?? 'agent'} ${task.key}`
    const s = this.d.pm.create(ws.projectId, { cwd: dir, command: model ? `claude --model ${model}` : 'claude', name: tileName })
    if (!s) throw new ToolError(`could not open a tile in ${ws.name}'s tab (is it full?)`)

    // The brief says it all, so the assignment itself is not typed again.
    const fail = (e: string | undefined): void => { if (e) throw new ToolError(e) }
    // In the workspace first: only its own agents take its tasks.
    fail(team.run({ op: 'attachTile', workspaceId: ws.id, sessionId: s.id }, actor).error)
    // Its own: deleting the workspace closes this tile (team/remove.ts).
    fail(team.run({ op: 'spawnedTile', workspaceId: ws.id, sessionId: s.id }, actor).error)
    fail(team.run({ op: 'assignTask', taskId: task.id, sessionId: s.id, ...(member ? { memberId: member.id } : {}) }, actor, { deliver: false }).error)
    if (role) {
      fail(team.run({ op: 'setRole', workspaceId: ws.id, sessionId: s.id, role }, actor).error)
      if (!task.role) fail(team.run({ op: 'updateTask', taskId: task.id, role }, actor).error)
    }
    const text = roleBrief({
      workspace: ws.name, ticketKey: ws.ticketKey, brief: ws.brief, task, role, dir, branch: repo?.branch ?? null,
      extra: str(args['prompt']) ?? null, member: member?.name ?? null,
    })
    const started = `Opened slot ${s.slot} (id ${s.id}) in ${ws.projectName ?? 'its tab'} running claude${model ? ` --model ${model}` : ''} in ${dir}, ` +
      `assigned ${task.key}${member ? ` to ${member.name}` : ''}${role ? ` as ${role}` : ''}.`
    const brief = await this.d.promptWhenReady(s, text, signal)
    if (brief.typed) return `${started} Its brief is typed in.${brief.note ? ` ${brief.note}` : ''}`
    this.d.deliver?.enqueue({
      to: { kind: 'tile', sessionId: s.id, tile: { projectId: s.projectId, slot: s.slot, sessionId: s.id, claude: null, name: s.name } },
      why: 'assignment', workspaceId: ws.id, taskId: task.id, text,
    })
    return `${started} Its brief is not typed yet: ${brief.note} It will be typed once Claude Code is ready.`
  }

  /** Agents running in the workspace now, counting tiles assigned a moment ago that discovery has not seen yet. */
  /**
   * The agents that count against the limit: live Claude Code tiles still on
   * unfinished work. One whose every task is done is finished, though its tile
   * is still open (the user may want to read it), so it frees its place.
   */
  private liveAgents(ws: WorkspaceView): number {
    const board = this.d.team.board()
    const stored = board.workspaces.find((w) => w.id === ws.id)
    const ids = new Set(ws.sessionIds)
    for (const t of stored?.tiles ?? []) if (t.sessionId) ids.add(t.sessionId)
    return [...ids].filter((id) => {
      const s = this.d.pm.findSession(id)
      if (!s || s.tracker.status === 'exited' || !(s.claude || /^claude\b/.test(s.command ?? ''))) return false
      const held = board.tasks.filter((t) => t.assignee && t.assignee.projectId === s.projectId && t.assignee.slot === s.slot &&
        (t.assignee.sessionId === s.id || (!!t.assignee.claude && t.assignee.claude === s.claude?.id)))
      return onUnfinishedWork(held)
    }).length
  }
}
