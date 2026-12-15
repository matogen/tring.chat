import { describe, it, expect } from 'vitest'
import type { ProjectInfo, SessionInfo } from '@tring/shared/protocol'
import type { TeamState } from '@tring/shared/team'
import { barSignature, type BarInputs } from '../src/repaint.ts'
import { groupLabel, isGrouped, shownOrder, splitTabs, workspaceTabIds } from '../src/tab-groups.ts'
import { workspace } from './super-fixtures.ts'

const tile = (id: string, projectId: string): SessionInfo => ({
  id, projectId, slot: 1, name: id, title: null, cwd: '/', command: 'claude', color: null, status: 'idle', since: 0, exitCode: null,
})
const p = (id: string, name = id, sessions: SessionInfo[] = []): ProjectInfo => ({ id, name, root: '/', sessions })

/** The user's own tabs, and two the Super-Orchestrator started (start_workspace) for its workspaces. */
const projects = [p('cv', 'CYPHERVIEW'), p('da57', 'DA-57 review fixes', [tile('dev', 'da57')]), p('gen', 'GENERAL'), p('ttr', 'tring tile reliability')]
const team: TeamState = {
  enabled: true, tasks: [], comments: [], decisions: [], notes: {}, agents: [], activity: [],
  workspaces: [
    workspace({ id: 'w1', source: 'team', projectId: 'da57', sessionIds: ['dev'] }),
    workspace({ id: 'w2', source: 'team', projectId: 'ttr' }),
    // Discovery's and the user's own workspaces live in the user's tabs: those stay where they are.
    workspace({ id: 'w3', source: 'derived', projectId: 'cv' }),
    workspace({ id: 'w4', source: 'manual', projectId: 'gen' }),
  ],
}

describe('the workspace tab group', () => {
  it('knows a workspace\'s tab as the tab a team workspace was started in, and none while the Super-Orchestrator is off', () => {
    expect([...workspaceTabIds(team)].sort()).toEqual(['da57', 'ttr'])
    expect(workspaceTabIds({ ...team, enabled: false }).size).toBe(0)
    expect(workspaceTabIds(null).size).toBe(0)
  })

  it('is off unless turned on, and off keeps today\'s bar: every tab in one row, in its order', () => {
    // No localStorage here, as in a private window: off.
    expect(isGrouped()).toBe(false)
    const off = splitTabs(projects, workspaceTabIds(team), false)
    expect(off.main.map((x) => x.id)).toEqual(['cv', 'da57', 'gen', 'ttr'])
    expect(off.group).toEqual([])
    expect(shownOrder(off)).toEqual(projects)
  })

  it('on, puts the workspace tabs in their own group, after the user\'s projects', () => {
    const on = splitTabs(projects, workspaceTabIds(team), true)
    expect(on.main.map((x) => x.name)).toEqual(['CYPHERVIEW', 'GENERAL'])
    expect(on.group.map((x) => x.name)).toEqual(['DA-57 review fixes', 'tring tile reliability'])
    // The picker numbers them as they are shown: 1, 2 your projects, then 3, 4 the workspaces.
    expect(shownOrder(on).map((x) => x.id)).toEqual(['cv', 'gen', 'da57', 'ttr'])
  })

  it('on, with no workspace tabs, leaves the bar as it was', () => {
    const on = splitTabs(projects, new Set(), true)
    expect(on.main).toEqual(projects)
    expect(on.group).toEqual([])
  })

  it('folded, still says which workspace you are in', () => {
    const on = splitTabs(projects, workspaceTabIds(team), true)
    expect(groupLabel(on, 'da57', false)).toEqual({ name: 'Workspaces · DA-57 review fixes', active: true })
    expect(groupLabel(on, 'da57', true)).toEqual({ name: 'Workspaces', active: true })
    expect(groupLabel(on, 'cv', false)).toEqual({ name: 'Workspaces', active: false })
  })

  it('keeps an agent\'s tile in its workspace\'s tab: the group moves the tab, not its tiles', () => {
    const on = splitTabs(projects, workspaceTabIds(team), true)
    const ws = team.workspaces.find((w) => w.id === 'w1')!
    const tab = on.group.find((x) => x.id === ws.projectId)!
    expect(tab.sessions.map((s) => s.id)).toEqual(ws.sessionIds)
    expect(on.main.flatMap((x) => x.sessions)).toEqual([])
  })

  it('repaints the bar when the group is turned on, folded or gains a tab, and not for workspaces while it is off', () => {
    const base: BarInputs = {
      projects, viewedId: 'cv', update: null, usageActive: false, inbox: { open: false, count: 0 }, tickets: {}, fresh: new Set(), sound: true, usage: false,
    }
    const at = (group: BarInputs['group']): string => barSignature({ ...base, group })
    const g = { ids: ['da57'], grouped: true, open: false }
    expect(at(g)).not.toBe(at({ ...g, grouped: false }))
    expect(at(g)).not.toBe(at({ ...g, open: true }))
    expect(at(g)).not.toBe(at({ ...g, ids: ['da57', 'ttr'] }))
    expect(at({ ...g, ids: ['ttr', 'da57'] })).toBe(at({ ...g, ids: ['da57', 'ttr'] }))
    // Off, the group draws nothing: a workspace started or deleted does not rebuild the bar.
    expect(at({ ids: ['da57'], grouped: false, open: false })).toBe(at({ ids: ['da57', 'ttr'], grouped: false, open: true }))
    expect(at({ ids: ['da57'], grouped: false, open: false })).toBe(at(undefined))
  })
})
