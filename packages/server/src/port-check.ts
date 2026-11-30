import { createServer } from 'node:net'

/**
 * Whether something already listens on host:port, found by trying to bind it.
 *
 * Checked before the daemon touches a file. A second tring on the same port
 * (a login autostart and one started by hand, say) shares the same config
 * dir, and before its listen failed it had already rewritten the hook shim,
 * the orchestrator's TRING.md and MCP config, and projects.json with its own
 * idea of them.
 */
export function portInUse(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer()
    probe.once('error', (err: NodeJS.ErrnoException) => resolve(err.code === 'EADDRINUSE'))
    probe.once('listening', () => probe.close(() => resolve(false)))
    probe.listen({ host, port, exclusive: true })
  })
}
