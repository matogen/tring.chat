import type { ProjectInfo } from '@tring/shared/protocol'
import type { TeamState } from '@tring/shared/team'

/**
 * Settings → "Show workspaces in a separate tab group": the tabs the
 * Super-Orchestrator opened for its workspaces (start_workspace) leave the
 * row of your own project tabs and sit together behind one Workspaces tab in
 * the same bar, opened and closed like a folder. Off (the default), every tab
 * stays in one row, as before.
 *
 * Only how the bar and the project picker show them changes: a workspace tab
 * is still a project, opened, switched to and named exactly as before, so the
 * keyboard, voice, deep links, the phone and the orchestrator's tools reach it
 * the same way in both modes.
 */

const KEY = 'tring.workspaceTabGroup'
const OPEN_KEY = 'tring.workspaceTabGroup.open'

function read(key: string): boolean {
  try { return localStorage.getItem(key) === '1' } catch { return false }
}

function write(key: string, on: boolean): void {
  try { localStorage.setItem(key, on ? '1' : '0') } catch { /* private window: this screen forgets */ }
}

/** The setting, per screen like the ring size; off unless turned on. */
export function isGrouped(): boolean {
  return read(KEY)
}

export function setGrouped(on: boolean): void {
  write(KEY, on)
}

/** The group is unfolded in the bar. */
export function isGroupOpen(): boolean {
  return read(OPEN_KEY)
}

export function setGroupOpen(open: boolean): void {
  write(OPEN_KEY, open)
}

/** The tabs started for a Super-Orchestrator team workspace: their projects' ids. */
export function workspaceTabIds(team: TeamState | null): Set<string> {
  const ids = new Set<string>()
  for (const w of team?.enabled ? team.workspaces : []) if (w.source === 'team' && w.projectId) ids.add(w.projectId)
  return ids
}

export interface TabLayout {
  /** Your own project tabs, in the bar's row. */
  main: ProjectInfo[]
  /** Workspace tabs, behind the Workspaces tab; empty while the setting is off. */
  group: ProjectInfo[]
}

/** Which tabs go where. Off, or no workspace tabs: every tab in the row, as before. */
export function splitTabs(projects: readonly ProjectInfo[], workspaces: ReadonlySet<string>, grouped: boolean): TabLayout {
  if (!grouped) return { main: [...projects], group: [] }
  return { main: projects.filter((p) => !workspaces.has(p.id)), group: projects.filter((p) => workspaces.has(p.id)) }
}

/** The tabs in the order they are shown: the picker numbers them so, and its keys 1–9 follow. */
export function shownOrder(layout: TabLayout): ProjectInfo[] {
  return [...layout.main, ...layout.group]
}

/**
 * The Workspaces tab's words: how many there are, and, while it is folded,
 * the workspace you are in, so the bar still says where you are.
 */
export function groupLabel(layout: TabLayout, viewedId: string | null, open: boolean): { name: string; active: boolean } {
  const here = layout.group.find((p) => p.id === viewedId)
  return { name: here && !open ? `Workspaces · ${here.name}` : 'Workspaces', active: !!here }
}
