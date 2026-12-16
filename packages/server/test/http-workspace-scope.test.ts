import { describe, it, expect, afterEach } from 'vitest'
import { createServer, type Server } from 'node:http'
import { mkdtemp } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { ProjectManager } from '../src/project-manager.ts'
import { createHandler } from '../src/http.ts'
import { UploadStore } from '../src/uploads.ts'
import type { OrchestratorTools } from '../src/orchestrator-tools.ts'

let open: { pm: ProjectManager; server: Server } | null = null
afterEach(async () => {
  if (!open) return
  await open.pm.dispose()
  await new Promise((res) => open!.server.close(res))
  open = null
})

/** The daemon's tool routes, with tools that say what they were asked. */
async function rig() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tring-http-scope-'))
  const pm = await ProjectManager.open({ url: 'http://127.0.0.1:0', scrollback: 50, idleMs: 150, statePath: path.join(dir, 'projects.json'), tickMs: 40 })
  const calls: unknown[][] = []
  const tools = {
    list: (scope?: string) => [{ name: scope ? `scoped:${scope}` : 'everything', description: '', inputSchema: {} }],
    call: async (...a: unknown[]) => { calls.push(a.filter((x) => !(x instanceof AbortSignal))); return 'ok' },
  } as unknown as OrchestratorTools
  const handler = createHandler({ pm, webRoot: path.join(dir, 'dist'), token: null, uploads: new UploadStore(path.join(dir, 'uploads')), tools })
  const server = createServer((req, res) => void handler(req, res))
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res))
  open = { pm, server }
  return { base: `http://127.0.0.1:${(server.address() as { port: number }).port}`, calls }
}

describe('the relay\'s --workspace (a Workspace Orchestrator) reaches the tools as their scope', () => {
  it('lists and calls with the workspace it names, and without one as before', async () => {
    const r = await rig()
    const list = async (h: Record<string, string>) => (await (await fetch(`${r.base}/api/orchestrator/tools`, { headers: h })).json()) as { tools: Array<{ name: string }> }
    expect((await list({})).tools.map((t) => t.name)).toEqual(['everything'])
    expect((await list({ 'x-tring-workspace': 'w1' })).tools.map((t) => t.name)).toEqual(['scoped:w1'])
    const call = (h: Record<string, string>) => fetch(`${r.base}/api/orchestrator/call`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...h }, body: JSON.stringify({ name: 'list_tasks', arguments: {} }),
    })
    await call({ 'x-tring-workspace': 'w1' })
    await call({})
    await call({ 'x-tring-caller': 'lead' })
    expect(r.calls).toEqual([
      ['list_tasks', {}, 'orchestrator', 'w1'],
      ['list_tasks', {}, 'orchestrator', undefined],
      ['list_tasks', {}, 'lead', undefined],
    ])
  })
})
