import { createHash } from 'node:crypto'
import path from 'node:path'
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
  /** What its conversation opened with (transcript head), when read. */
  opening?: { title: string | null; prompt: string | null } | null
  /**
   * The linked worktree whose files its agent has edited most (transcript),
   * when its own directory is not one: an agent that works on a worktree by
   * its paths, from the main checkout it was started in, works there.
   */
  workedIn?: TilePlace | null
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
  /** Workspaces with anything on the board (tasks, comments, decisions, notes). */
  inUse: ReadonlySet<string>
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

  // A tile with the ticket key of a workspace the user or the orchestrator
  // started joins it, rather than a derived workspace for the same ticket.
  const joined = new Map<string, string[]>()
  const homeOf = (projectId: string, ticket: string): Workspace | undefined => input.stored.find((w) =>
    (w.source === 'team' || w.source === 'manual') && w.ticketKey?.toUpperCase() === ticket &&
    (w.projectId === projectId || w.projectId === null) && w.phase !== 'done' && w.phase !== 'archived')
  // A stored derived workspace is found again by its key, once.
  const taken = new Set<string>()
  const storedWhere = (f: (w: Workspace) => boolean): Workspace | undefined => {
    const w = input.stored.find((x) => x.source === 'derived' && !taken.has(x.id) && f(x))
    if (w) taken.add(w.id)
    return w
  }

  // Each tab's tiles, by ticket or linked worktree (spec §3). Not a ticket's tab: that is the ticket's workspace.
  for (const p of input.projects) {
    if (ticketTabs.has(p.id)) continue
    const groups = new Map<string, Group>()
    for (const s of p.sessions) {
      if (claimed.has(`${p.id}:${s.slot}`)) continue
      const g = groupOf(p.id, s)
      const home = g.ticket ? homeOf(p.id, g.ticket) : undefined
      if (home) {
        if (!home.detached.some((x) => x.projectId === p.id && x.slot === s.slot)) joined.set(home.id, [...joined.get(home.id) ?? [], s.id])
        continue
      }
      const had = groups.get(g.key)
      if (had) had.tiles.push(s)
      else groups.set(g.key, g)
    }
    // Its own key first; then a workspace found by the branch-only rule
    // before, whose branch carries the same ticket key.
    const found = new Map<Group, Workspace | undefined>()
    for (const g of groups.values()) found.set(g, storedWhere((w) => w.derivedKey === g.key))
    for (const g of groups.values()) {
      if (found.get(g) || !g.ticket) continue
      found.set(g, storedWhere((w) => ticketKey(oldBranch(w.derivedKey, p.id), true) === g.ticket))
    }
    // A tile's own workspace, from before its key was known (its first prompt
    // is read later) or before it moved into a worktree, goes with it.
    for (const g of groups.values()) {
      if (found.get(g) || g.key.startsWith(`${p.id}|@`)) continue
      for (const s of g.tiles) {
        const own = storedWhere((w) => w.derivedKey === `${p.id}|@${s.slot}`)
        if (own) { found.set(g, own); break }
      }
    }
    for (const g of groups.values()) {
      const stored = found.get(g)
      const name = groupName(g)
      const repos = uniqueRepos(g.tiles.map(placeOf).filter((x): x is TilePlace => !!x).map((x) => repoOf(x, g.ticket)))
      const w: Workspace = stored
        ? {
            ...stored, derivedKey: g.key, ticketKey: g.ticket ?? stored.ticketKey,
            name: stored.renamed ? stored.name : name, repos: repos.length ? repos : stored.repos,
          }
        : {
            id: hashId('d', g.key), name, projectId: p.id, source: 'derived', derivedKey: g.key, ticketId: null, ticketKey: g.ticket,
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
  // ticket ones whose tiles or ticket are gone, kept for their tasks. A
  // derived one with nothing on it and no tile is not shown: its group is
  // gone, or was found by a rule no longer used.
  for (const w of input.stored) {
    if (emitted.has(w.id)) continue
    const tiles = [...attached(w), ...joined.get(w.id) ?? []]
    if (w.source === 'derived' && !w.renamed && !tiles.length && !input.inUse.has(w.id)) continue
    emit(w, tiles, true)
  }
  return out
}

/** Tiles that share one derived workspace, and why. */
interface Group {
  /** `<projectId>|#<ticket>`, `<projectId>|<repo>|<branch>` (a linked worktree's) or `<projectId>|@<slot>`. */
  key: string
  ticket: string | null
  /** The linked worktree they share, when that is what groups them. */
  linked: TilePlace | null
  tiles: DiscoverTile[]
}

/**
 * Which derived workspace a tile is in. Its ticket key (from its name, its
 * conversation's title, a linked worktree's branch, its first prompt) first;
 * else the linked worktree it works in; else a workspace of its own. Never
 * the branch of a main checkout: a tile started there is not that branch's
 * work just because the checkout happens to be on it.
 */
function groupOf(projectId: string, s: DiscoverTile): Group {
  const own = placeOf(s)
  const linked = own?.worktree ? own : null
  const ticket = ticketKey(s.name) ?? subjectKey(s.opening?.title) ?? ticketKey(linked?.branch, true) ?? subjectKey(s.opening?.prompt)
  if (ticket) return { key: `${projectId}|#${ticket}`, ticket, linked: null, tiles: [s] }
  if (linked) {
    return { key: `${projectId}|${linked.repo}|${linked.branch ?? `@${linked.worktree}`}`, ticket: null, linked, tiles: [s] }
  }
  return { key: `${projectId}|@${s.slot}`, ticket: null, linked: null, tiles: [s] }
}

/** Where a tile works: the linked worktree it is in, else the one it has edited most, else where it is. */
function placeOf(s: DiscoverTile): TilePlace | null {
  return s.place?.worktree ? s.place : s.workedIn?.worktree ? s.workedIn : s.place
}

/** A ticket's: the tile name that carries its key, or a branch that does, or the key. A worktree's branch. A tile's name. */
function groupName(g: Group): string {
  if (g.ticket) {
    return g.tiles.map((s) => s.name).find((n) => ticketKey(n) === g.ticket) ??
      g.tiles.map((s) => s.place?.branch).find((b) => ticketKey(b, true) === g.ticket) ?? g.ticket
  }
  if (g.linked) return g.linked.branch ?? path.basename(g.linked.worktree!)
  const s = g.tiles[0]!
  return s.name ?? s.opening?.title ?? `slot ${s.slot}`
}

/** Shapes of a ticket key that are not one: UTF-8, SHA-256, ISO-8601. */
const NOT_KEYS = new Set([
  'AES', 'COVID', 'CSS', 'CVE', 'ECMA', 'ES', 'GMT', 'GPT', 'HTML', 'HTTP', 'IEEE', 'IPV', 'ISO', 'MD', 'PEP', 'RFC', 'RSA', 'SHA',
  'SSL', 'TLS', 'UTC', 'UTF', 'WCAG',
])

/**
 * The first ticket key (`CHV-1234`) in some text, upper-cased. Upper case
 * only in free text; `anyCase` for a branch (`feature/chv-1234-x`).
 */
export function ticketKey(text: string | null | undefined, anyCase = false): string | null {
  if (!text) return null
  for (const m of text.matchAll(new RegExp(/\b([A-Z][A-Z0-9]{1,9})-(\d{1,7})\b/.source, anyCase ? 'gi' : 'g'))) {
    const prefix = m[1]!.toUpperCase()
    if (!NOT_KEYS.has(prefix)) return `${prefix}-${m[2]}`
  }
  return null
}

/** Said of a key that is a point in time or a comparison, not the work: "since CHV-2844", "like CHV-12". */
const ASIDE_BEFORE = /\b(?:since|after|before|until|till|than|like|unlike|vs|versus|from|besides|except)\W*$/i
/** ...or that is over already: "CHV-2844 merged", "when CHV-9 shipped". */
const ASIDE_AFTER = /^\W*(?:merged|landed|shipped|went|was|were|got|is merged|has merged|has landed)\b/i

/**
 * The ticket key a prompt or a conversation title is about, not one it
 * mentions in passing: the first on its first line that is not an aside.
 * "What changed in the geofence history since CHV-2844 merged?" is about the
 * geofence history; an orchestrator's brief quotes its keys further down.
 */
export function subjectKey(text: string | null | undefined): string | null {
  const line = text?.trimStart().split(/\r?\n/)[0]?.slice(0, 200)
  if (!line) return null
  for (const m of line.matchAll(/\b[A-Z][A-Z0-9]{1,9}-\d{1,7}\b/g)) {
    const key = ticketKey(m[0])
    if (!key) continue
    if (ASIDE_BEFORE.test(line.slice(0, m.index)) || ASIDE_AFTER.test(line.slice(m.index + m[0].length))) continue
    return key
  }
  return null
}

/** The branch in a `<projectId>|<repo>|<branch>` key of this tab, as discovery once made for every tile. */
function oldBranch(key: string | null, projectId: string): string | null {
  if (!key?.startsWith(`${projectId}|`)) return null
  const rest = key.slice(projectId.length + 1)
  if (rest.startsWith('#') || rest.startsWith('@')) return null
  const bar = rest.indexOf('|')
  return bar < 0 ? null : rest.slice(bar + 1) || null
}

/**
 * A main checkout's branch is shown only when it is this workspace's: the
 * default branch, or one carrying its ticket key. A linked worktree's always.
 */
function repoOf(p: TilePlace, ticket: string | null = null): WorkspaceRepo {
  const own = !!p.worktree || p.branch === p.defaultBranch || (!!ticket && ticketKey(p.branch, true) === ticket)
  return { repo: p.repo, root: p.root, branch: own ? p.branch : null, worktree: p.worktree, baseBranch: p.defaultBranch }
}

function uniqueRepos(repos: WorkspaceRepo[]): WorkspaceRepo[] {
  const seen = new Map<string, WorkspaceRepo>()
  for (const r of repos) if (!seen.has(r.worktree ?? r.root)) seen.set(r.worktree ?? r.root, r)
  return [...seen.values()]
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
