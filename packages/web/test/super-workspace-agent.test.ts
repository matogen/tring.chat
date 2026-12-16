import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import type { WorkspaceAgentInfo } from '@tring/shared/protocol'
import { breadcrumb, HOME, TAB_LABEL, WORKSPACE_TABS } from '../src/super/nav-model.ts'
import { agentPane } from '../src/super/workspace-agent-model.ts'

const info = (over: Partial<WorkspaceAgentInfo> = {}): WorkspaceAgentInfo =>
  ({ workspaceId: 'w1', enabled: true, id: 's9', status: 'idle', error: null, ...over })

describe('the Workspace Orchestrator tab', () => {
  it('sits next to Context', () => {
    expect(WORKSPACE_TABS.slice(-2)).toEqual(['context', 'orchestrator'])
    expect(TAB_LABEL.orchestrator).toBe('Workspace Orchestrator')
    const state = { workspaces: [{ id: 'w1', name: 'Refunds', projectId: 'p1', projectName: 'Shop' }] } as never
    expect(breadcrumb({ ...HOME, workspaceId: 'w1', projectId: 'p1', tab: 'orchestrator' }, state, () => 'Shop').map((c) => c.label))
      .toEqual(['Super-Orchestrator', 'Shop', 'Refunds', 'Workspace Orchestrator'])
  })

  it('is started the first time it opens, and asked for only once while it starts', () => {
    expect(agentPane(undefined, { phone: false, asked: false })).toMatchObject({ open: true, show: false })
    expect(agentPane(undefined, { phone: false, asked: true })).toMatchObject({ open: false, show: false, note: expect.stringMatching(/Starting/) })
  })

  it('shows its terminal once the daemon says it runs', () => {
    expect(agentPane(info(), { phone: false, asked: true })).toEqual({ open: false, show: true, restart: false, note: '' })
  })

  it('offers a start again after its Claude Code exited, or an error', () => {
    expect(agentPane(info({ status: 'exited' }), { phone: false, asked: true })).toMatchObject({ show: true, restart: true })
    expect(agentPane(info({ id: null, error: 'the tring MCP relay is missing' }), { phone: false, asked: true }))
      .toMatchObject({ show: false, restart: true, note: expect.stringMatching(/could not start: the tring MCP relay is missing/) })
  })

  it('is desktop only for now: a phone is told so, and nothing is started from it', () => {
    const p = agentPane(undefined, { phone: true, asked: false })
    expect(p).toMatchObject({ open: false, show: false })
    expect(p.note).toMatch(/desktop/)
  })
})

describe('wiring (source checks)', () => {
  const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8')
  it('the centre terminal follows a workspace\'s orchestrator session while its tab shows it', () => {
    expect(main).toMatch(/const target = \(\): string \| null => \(agentView\(\) \? centreAgent\(\) : focusedId\)/)
    expect(main).toMatch(/superWsAgent = id\.startsWith\('workspace:'\)/)
    expect(main).toMatch(/case 'workspaceAgents':[\s\S]*?applyCentre\(\)/)
  })
})
