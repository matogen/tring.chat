import { createHash } from 'node:crypto'
import {
  TASK_COLUMNS,
  type AgentView, type TaskColumn, type TeamDecision, type TeamTask, type TileRef, type Workspace, type WorkspaceRepo,
  type WorkspaceView,
} from '@tring/shared/team'
import { sameTile } from './board.ts'

/**
 * Which feature workspaces there are, found from what is running (spec §3).
 *
 * Pure: the tabs and their tiles, each tile's git place (looked up and cached
 * by the Team service, never here), the multi-PR tickets and the stored
 * workspaces go in; workspaces with their live tiles come out. Every name
 * comes from that input — a tab's, a repository's, a branch's, a ticket's.
 */

/** Where a tile works, as the Team service's git cache says. */
export interface TilePlace {
  /** Repository name (its common git dir's folder). */
  repo: string
  /** The main checkout. */
  root: string
  branch: string | null
  /** The checkout the tile is in, when it is a linked worktree. */
  worktree: string | null
  /** The remote's default branch (origin/HEAD), when known. */
  defaultBranch: string | null
}

export interface DiscoverTile {
  id: string
  slot: number
  name: string | null
  /** The Claude conversation running in it. */
  claude: string | null
  place: TilePlace | null
}

export interface DiscoverProject {
  id: string
  name: string
  sessions: DiscoverTile[]
}

/** A multi-PR ticket, as discovery reads it. */
export interface TicketInput {
  id: string
  key: string | null
  localKey: string
  title: string
  text: string
  projectId: string | null
  repos: Array<{ repo: string; root: string; baseBranch: string; prUrl: string | null; prState: string | null }>
}

export interface DiscoverInput {
  projects: DiscoverProject[]
  tickets: TicketInput[]
  stored: Workspace[]
  /** For workspaces made up on the spot (derived, ticket). */
  now: number
  maxAgents: number
}

/** One workspace and the live tiles in it. */
export interface Found {
  workspace: Workspace
  projectName: string | null
  sessionIds: string[]
  /** Whether it is in team.json (or only found). */
  stored: boolean
}

const SYSTEM = { kind: 'system' as const, label: 'tring' }

/** A short stable id for a derived or ticket workspace. */
export function hashId(prefix: string, key: string): string {
  return `${prefix}-${createHash('sha1').update(key).digest('hex').slice(0, 12)}`
}

export function discover(input: DiscoverInput): Found[] {
  const projects = new Map(input.projects.map((p) => [p.id, p]))
  const out: Found[] = []
  const emitted = new Set<string>()
  const ticketTabs = new Set(input.tickets.map((t) => t.projectId).filter((x): x is string => !!x))

  // A tile attached by hand to a stored workspace is that workspace's; it
  // leaves the group it would otherwise be found in.
  const claimed = new Set<string>()
  for (const w of input.stored) {
    for (const t of w.tiles) if (!w.detached.some((x) => sameTile(x, t))) claimed.add(`${t.projectId}:${t.slot}`)
  }
  const liveTile = (ref: TileRef): DiscoverTile | undefined =>
    projects.get(ref.projectId)?.sessions.find((s) => s.slot === ref.slot)
  const attached = (w: Workspace): string[] =>
    w.tiles.filter((t) => !w.detached.some((x) => sameTile(x, t))).map(liveTile).filter((s): s is DiscoverTile => !!s).map((s) => s.id)
  const projectOf = (w: Workspace): { projectId: string | null; projectName: string | null } => {
    const p = w.projectId ? projects.get(w.projectId) : undefined
    return { projectId: p ? p.id : null, projectName: p?.name ?? null }
  }
  const emit = (w: Workspace, sessionIds: string[], stored: boolean): void => {
    const { projectId, projectName } = projectOf(w)
    emitted.add(w.id)
    out.push({ workspace: { ...w, projectId }, projectName, sessionIds: [...new Set(sessionIds)], stored })
  }

  // Each tab's tiles, by repo and branch. Not a ticket's tab: that is the ticket's workspace.
  for (const p of input.projects) {
    if (ticketTabs.has(p.id)) continue
    const groups = new Map<string, { place: TilePlace | null; tiles: DiscoverTile[] }>()
    for (const s of p.sessions) {
      if (claimed.has(`${p.id}:${s.slot}`)) continue
      const key = s.place ? `${s.place.repo}|${s.place.branch ?? ''}` : '|'
      const g = groups.get(key) ?? { place: s.place, tiles: [] }
      g.tiles.push(s)
      groups.set(key, g)
    }
    for (const [key, g] of groups) {
      const derivedKey = `${p.id}|${key}`
      const stored = input.stored.find((w) => w.source === 'derived' && w.derivedKey === derivedKey)
      const name = derivedName(p.name, g.place)
      const repos = g.place ? [repoOf(g.place)] : []
      const w: Workspace = stored
        ? { ...stored, name: stored.renamed ? stored.name : name, repos: repos.length ? repos : stored.repos }
        : {
            id: hashId('d', derivedKey), name, projectId: p.id, source: 'derived', derivedKey, ticketId: null, ticketKey: null,
            brief: '', repos, tiles: [], detached: [], phase: 'active', maxAgents: input.maxAgents, roles: {},
            createdBy: SYSTEM, createdAt: input.now, updatedAt: input.now,
          }
      const members = g.tiles.filter((s) => !w.detached.some((x) => x.projectId === p.id && x.slot === s.slot)).map((s) => s.id)
      emit(w, [...members, ...attached(w)], !!stored)
    }
  }

  // Each multi-PR ticket mirrors its tab.
  for (const t of input.tickets) {
    const stored = input.stored.find((w) => w.source === 'ticket' && w.ticketId === t.id)
    const repos: WorkspaceRepo[] = t.repos.map((r) => ({ repo: r.repo, root: r.root, branch: null, worktree: null, baseBranch: r.baseBranch }))
    const w: Workspace = {
      ...(stored ?? {
        id: hashId('t', t.id), source: 'ticket' as const, derivedKey: null, ticketId: t.id, tiles: [], detached: [],
        phase: 'active' as const, maxAgents: input.maxAgents, roles: {}, createdBy: SYSTEM, createdAt: input.now, updatedAt: input.now,
      }),
      name: stored?.renamed ? stored.name : t.title || t.localKey,
      projectId: t.projectId,
      ticketKey: t.key ?? t.localKey,
      brief: stored?.brief || t.text,
      repos,
    }
    const tab = t.projectId ? projects.get(t.projectId) : undefined
    const members = (tab?.sessions ?? [])
      .filter((s) => !claimed.has(`${tab!.id}:${s.slot}`) && !w.detached.some((x) => x.projectId === tab!.id && x.slot === s.slot))
      .map((s) => s.id)
    emit(w, [...members, ...attached(w)], !!stored)
  }

  // Everything else stored: manual and team workspaces, and derived or
  // ticket ones whose tiles or ticket are gone, kept for their tasks.
  for (const w of input.stored) {
    if (emitted.has(w.id)) continue
    emit(w, attached(w), true)
  }
  return out
}

/** `<branch>`, or the repo on its default branch, or the tab's name with no git. */
function derivedName(tab: string, place: TilePlace | null): string {
  if (!place) return tab
  if (place.branch && place.branch !== place.defaultBranch) return place.branch
  return place.repo
}

function repoOf(p: TilePlace): WorkspaceRepo {
  return { repo: p.repo, root: p.root, branch: p.branch, worktree: p.worktree, baseBranch: p.defaultBranch }
}

/** The figures on a workspace card: tasks per column, agents, approvals, errors, status. */
export function summarize(
  found: Found[], tasks: TeamTask[], decisions: TeamDecision[], agents: AgentView[],
): WorkspaceView[] {
  const byId = new Map(agents.map((a) => [a.sessionId, a]))
  return found.map(({ workspace: w, projectName, sessionIds }) => {
    const counts = Object.fromEntries(TASK_COLUMNS.map((c) => [c, 0])) as Record<TaskColumn, number>
    for (const t of tasks) if (t.workspaceId === w.id) counts[t.column]++
    const mine = sessionIds.map((id) => byId.get(id)).filter((a): a is AgentView => !!a)
    const asking = new Set(mine.filter((a) => a.waiting === 'permission' || a.waiting === 'question').map((a) => a.sessionId))
    const approvals = asking.size + decisions.filter((x) => x.workspaceId === w.id && x.status === 'open').length +
      (w.phase === 'awaiting-approval' ? 1 : 0)
    const errors = mine.filter((a) => a.error).length
    // Waiting on you only for what really needs you: a permission prompt, a
    // question, a decision, a plan to approve. Not an agent's "finished" card,
    // nor agents idle while their task waits in review.
    const unassigned = tasks.some((t) => t.workspaceId === w.id && t.column === 'backlog' && !t.assignee)
    const status: WorkspaceView['status'] = errors ? 'error'
      : approvals ? 'waiting'
      : mine.some((a) => a.status === 'busy') ? 'working'
      : !sessionIds.length ? 'empty'
      : counts.review ? 'review'
      : unassigned ? 'ready'
      : 'idle'
    return {
      ...w, projectName, sessionIds, counts,
      activeAgents: mine.filter((a) => a.claude && a.status !== 'exited').length,
      approvals, errors, status,
    }
  })
}
