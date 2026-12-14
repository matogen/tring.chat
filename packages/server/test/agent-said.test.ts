import { describe, it, expect, afterEach } from 'vitest'
import { createServer, type Server } from 'node:http'
import { mkdtemp } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { ProjectManager } from '../src/project-manager.ts'
import { createHandler } from '../src/http.ts'
import { Inbox } from '../src/inbox.ts'
import type { Session } from '../src/session.ts'

const TOKEN = 'b'.repeat(64)
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const c of cleanups.splice(0)) await c() })

/** A daemon whose orchestrator agent is a stand-in, so its hooks can be posted directly. */
async function rig(onAgentSaid: (text: string) => void): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tring-said-'))
  const pm = await ProjectManager.open({
    url: 'http://127.0.0.1:0', scrollback: 50, idleMs: 150,
    statePath: path.join(dir, 'projects.json'), tickMs: 40,
  })
  const agent = { id: 'agent-1', setClaude: () => {} } as unknown as Session
  const handler = createHandler({
    pm, webRoot: path.join(dir, 'dist'), token: TOKEN, inbox: new Inbox(),
    agentSession: (id) => (id === 'agent-1' ? agent : undefined),
    onAgentSaid,
  })
  const server: Server = createServer((req, res) => void handler(req, res))
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res))
  cleanups.push(async () => {
    await pm.dispose()
    server.closeAllConnections()
    await new Promise((res) => server.close(res))
  })
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`
}

const post = (base: string, event: string, payload: object) =>
  fetch(`${base}/api/sessions/agent-1/hook`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ event, payload }),
  })

describe("the orchestrator agent's answers", () => {
  it('are passed on when it stops, so a voice call can read them out', async () => {
    const said: string[] = []
    const base = await rig((t) => said.push(t))
    const res = await post(base, 'Stop', { last_assistant_message: '  TENDERs finished the email.  ' })
    expect(res.status).toBe(200)
    expect(said).toEqual(['TENDERs finished the email.'])
  })

  it('are not passed on for other events, or when it stopped without words', async () => {
    const said: string[] = []
    const base = await rig((t) => said.push(t))
    await post(base, 'Notification', { message: 'waiting' })
    await post(base, 'Stop', { last_assistant_message: '   ' })
    await post(base, 'Stop', {})
    expect(said).toEqual([])
  })
})
