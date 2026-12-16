import type { RosterMember, TeamTask, TileRef, Workspace } from '@tring/shared/team'
import type { SessionStatus } from '@tring/shared/status'

/**
 * A workspace's team (T9): named seats in roles, "Maya, developer". A seat is
 * not a process; Claude Code runs for it only once it is given a task, so an
 * idle seat costs nothing and never counts against the agent limit. Pure.
 */

/** Made-up first names from many places, for roster members. */
export const NAMES: readonly string[] = [
  'Maya', 'Sipho', 'Lena', 'Tom', 'Aiko', 'Mateo', 'Zara', 'Kofi', 'Priya', 'Lars', 'Amara', 'Diego',
  'Noor', 'Emil', 'Thandi', 'Ravi', 'Ines', 'Jonas', 'Leila', 'Kenji', 'Ana', 'Oskar', 'Yara', 'Tariq',
  'Mei', 'Bruno', 'Hana', 'Felix', 'Nia', 'Arjun', 'Sofia', 'Kwame', 'Elif', 'Luca', 'Asha', 'Ivan',
]

/**
 * A member name: what an @mention can carry whole (board.ts MENTION), so
 * "@Maya" always reaches her: a letter, then letters, digits, _ or -.
 */
const NAME = /^[A-Za-z][A-Za-z0-9_-]{0,23}$/

function hash(s: string): number {
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0
  return h
}

/**
 * A name nobody in `taken` has. Drawn from the workspace's own place in the
 * list, so a workspace draws the same names however often it is replayed, and
 * two workspaces seldom share a team.
 */
export function pickName(workspaceId: string, taken: Iterable<string>): string {
  const used = new Set([...taken].map((n) => n.toLowerCase()))
  const start = hash(workspaceId) % NAMES.length
  // 7 shares no factor with the list's length, so every name comes round once.
  for (let i = 0; i < NAMES.length; i++) {
    const n = NAMES[(start + i * 7) % NAMES.length]!
    if (!used.has(n.toLowerCase())) return n
  }
  for (let k = 2; ; k++) {
    const n = `${NAMES[start]}${k}`
    if (!used.has(n.toLowerCase())) return n
  }
}

/** A member name as typed, cleaned; null when it is not one (see NAME). */
export function memberName(raw: string): string | null {
  const n = String(raw ?? '').trim().replace(/\s+/g, ' ')
  return NAME.test(n) ? n : null
}

/** The next free member id in a roster: "m1", "m2"… */
export function nextMemberId(roster: readonly RosterMember[]): string {
  return `m${Math.max(0, ...roster.map((m) => Number(m.id.slice(1)) || 0)) + 1}`
}

/** A new team's seats, one per role, each with its own name. */
export function seatRoster(workspaceId: string, roles: readonly string[]): RosterMember[] {
  const out: RosterMember[] = []
  for (const role of roles) out.push({ id: nextMemberId(out), name: pickName(workspaceId, out.map((m) => m.name)), role, tile: null })
  return out
}

/** A member by id, or by name in any case; undefined when there is none. */
export function findMember(roster: readonly RosterMember[] | undefined, ref: string): RosterMember | undefined {
  const r = String(ref ?? '').trim().replace(/^@/, '').toLowerCase()
  return (roster ?? []).find((m) => m.id === ref || m.name.toLowerCase() === r)
}

/**
 * The member a tile runs. By the agent, not the slot: slots are reused, so a
 * new tile in a slot a member once ran in is not that member. The session
 * matches, or the Claude conversation (a tile resumed in place has a new
 * session and the same conversation). Only a seat that never knew either
 * (one migrated from a role, roster.ts deriveRoster) goes by tab and slot.
 */
export function memberOfTile(
  roster: readonly RosterMember[] | undefined, tile: Pick<TileRef, 'projectId' | 'slot'> & { sessionId?: string | null; claude?: string | null },
): RosterMember | undefined {
  return (roster ?? []).find((m) => m.tile && m.tile.projectId === tile.projectId && m.tile.slot === tile.slot && (
    (!!tile.sessionId && m.tile.sessionId === tile.sessionId) ||
    (!!tile.claude && m.tile.claude === tile.claude) ||
    (!m.tile.sessionId && !m.tile.claude)))
}

/** "Maya (developer)": how a member reads in activity, tiles and tool answers. */
export function memberLabel(m: Pick<RosterMember, 'name' | 'role'>): string {
  return `${m.name} (${m.role})`
}

/**
 * The roster of a team workspace saved before rosters: a member for each tile
 * that has a role in it or holds one of its tasks, in the role it has (else its
 * tasks' role, else "agent"), named afresh. Its tasks get their member. Nothing
 * else changes, so an old board reads as it did, now with names.
 */
export function deriveRoster(w: Workspace, tasks: TeamTask[]): { roster: RosterMember[]; members: Map<string, string> } {
  const roster: RosterMember[] = []
  const members = new Map<string, string>()
  const seat = (tile: TileRef, role: string | null): RosterMember => {
    // An old board knows a role only by its tab and slot, so here a seat is its slot.
    let m = roster.find((x) => x.tile && x.tile.projectId === tile.projectId && x.tile.slot === tile.slot)
    if (!m) {
      m = { id: nextMemberId(roster), name: pickName(w.id, roster.map((x) => x.name)), role: role ?? 'agent', tile }
      roster.push(m)
    } else if (m.role === 'agent' && role) {
      m.role = role
    }
    return m
  }
  for (const t of tasks.filter((x) => x.workspaceId === w.id).sort((a, b) => a.createdAt - b.createdAt)) {
    if (!t.assignee) continue
    members.set(t.id, seat(t.assignee, w.roles[`${t.assignee.projectId}:${t.assignee.slot}`] ?? t.role).id)
  }
  for (const [key, role] of Object.entries(w.roles)) {
    const [projectId, slot] = [key.slice(0, key.lastIndexOf(':')), Number(key.slice(key.lastIndexOf(':') + 1))]
    if (!projectId || !Number.isInteger(slot)) continue
    const tile = w.tiles.find((x) => x.projectId === projectId && x.slot === slot) ?? { projectId, slot, sessionId: null, claude: null, name: null }
    seat(tile, role)
  }
  return { roster, members }
}

/**
 * The board as loaded, with a roster on every team workspace that had none
 * (deriveRoster); the same object when nothing needed one.
 */
export function withRosters<S extends { workspaces: Workspace[]; tasks: TeamTask[] }>(state: S): S {
  const missing = state.workspaces.filter((w) => w.source === 'team' && !Array.isArray(w.roster))
  if (!missing.length) return state
  const members = new Map<string, string>()
  const workspaces = state.workspaces.map((w) => {
    if (!missing.includes(w)) return w
    const r = deriveRoster(w, state.tasks)
    for (const [t, m] of r.members) members.set(t, m)
    return { ...w, roster: r.roster }
  })
  const tasks = state.tasks.map((t) => (members.has(t.id) && t.member == null ? { ...t, member: members.get(t.id)! } : t))
  return { ...state, workspaces, tasks }
}

/**
 * Why roster member `memberId` cannot take another task now, or null when it
 * can: a task of theirs in progress (other than `except`), or their agent
 * mid-turn. A task only suggested for them in the backlog, one in review or
 * blocked, and one done hold no one: the board is read each time, so a task
 * leaving in-progress frees its member at once.
 */
export function memberBusy(
  tasks: readonly Pick<TeamTask, 'id' | 'key' | 'member' | 'column'>[],
  memberId: string, name: string, except: string | null, agent: SessionStatus | null,
): string | null {
  const working = tasks.filter((t) => t.member === memberId && t.id !== except && t.column === 'in-progress')
  if (working.length) return `${name} is still on ${working.map((t) => t.key).join(', ')} (in progress)`
  if (agent === 'busy') return `${name}'s agent is mid-turn`
  return null
}
