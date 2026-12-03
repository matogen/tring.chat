import { execFile, spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'

/**
 * tring's side of a forge: it opens the PR a lane's pushed branch needs (or
 * finds the one already open for it), retargets it when the PR below merges,
 * reads back whether it is merged, into what, and its CI, and merges a stacked
 * PR into the lane below it (only ever into the ticket's own branches: the
 * runner checks guard.ts first). The agents never hold a forge token: only
 * tring's daemon makes these calls, and the token is never logged or shown.
 *
 * GitHub goes through the user's own `gh`. Bitbucket Cloud goes through its
 * REST API (https://api.bitbucket.org/2.0) with basic auth: an Atlassian API
 * token with Bitbucket scopes, from (first found) BITBUCKET_EMAIL +
 * BITBUCKET_API_TOKEN in the daemon's environment, bitbucket.json in tring's
 * config folder, TRING_BITBUCKET_EMAIL + TRING_BITBUCKET_TOKEN, and last
 * `git credential fill` for bitbucket.org. Scopes: read:user:bitbucket,
 * read:repository:bitbucket, read:pullrequest:bitbucket and
 * write:pullrequest:bitbucket. Without one tring opens nothing on Bitbucket
 * and hands back the link to open the PR by hand.
 */

export interface PrState {
  state: 'open' | 'merged' | 'closed'
  /** null while the PR has no checks. */
  ci: 'green' | 'red' | 'pending' | null
  /** The branch it targets (merged into, once merged), when the forge says. */
  into?: string
}

export interface OpenPr {
  /** origin's URL, as `git remote get-url origin` gives it. */
  origin: string
  head: string
  base: string
  title: string
  body: string
}

/** A comment on a PR: inline ones name their file and line. */
export interface PrComment { id: number; author: string; text: string; file: string | null; line: number | null }

/** What tring's own replies on a PR start with, so they are never read back as a reviewer's. */
export const REPLY_PREFIX = '🤖 tring: '

/** The PR's URL, or why it could not be opened and, where known, a link to open it by hand. */
export type Opened = { url: string } | { error: string; link?: string }

export interface BitbucketCreds {
  token: string
  /** With an email the token goes as basic auth (an Atlassian API token); without, as a bearer. */
  email?: string
  /** Where it came from, for Settings (never the token itself). */
  from?: 'env' | 'file' | 'git'
}

export interface Origin { host: 'github' | 'bitbucket'; owner: string; repo: string }

type Gh = (args: string[]) => Promise<string>
type Fetch = (input: string, init?: RequestInit) => Promise<Response>

export interface ForgeDeps {
  gh?: Gh
  fetch?: Fetch
  /** Read at each call, so a token added later needs no restart. */
  bitbucket?: () => BitbucketCreds | null | Promise<BitbucketCreds | null>
}

const run = promisify(execFile)
const realGh: Gh = async (args) => (await run('gh', args, { encoding: 'utf8', timeout: 30_000, env: { ...process.env, GH_PROMPT_DISABLED: '1' } })).stdout

const BB_ROOT = 'https://api.bitbucket.org/2.0'
const BB_API = `${BB_ROOT}/repositories`
const BB_SCOPES = 'read:user:bitbucket, read:repository:bitbucket, read:pullrequest:bitbucket and write:pullrequest:bitbucket'
const NO_TOKEN = 'no Bitbucket token: set BITBUCKET_EMAIL and BITBUCKET_API_TOKEN (an Atlassian API token with Bitbucket scopes) for tring\'s daemon'

/** A GitHub or Bitbucket Cloud remote, over HTTPS or SSH. */
export function parseOrigin(url: string): Origin | null {
  const m = /^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/git@|git@)(github\.com|bitbucket\.org)[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url.trim())
  if (!m) return null
  return { host: m[1] === 'github.com' ? 'github' : 'bitbucket', owner: m[2]!, repo: m[3]! }
}

const GH_PR = /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+/
const BB_PR = /^https:\/\/bitbucket\.org\/([^/]+)\/([^/]+)\/pull-requests\/(\d+)/

/** A PR tring can follow, not a link to open one by hand. */
export const isPrUrl = (url: string): boolean => GH_PR.test(url) || BB_PR.test(url)

/**
 * The Bitbucket token: BITBUCKET_EMAIL + BITBUCKET_API_TOKEN in the environment,
 * else bitbucket.json in tring's config folder, else TRING_BITBUCKET_TOKEN (and
 * TRING_BITBUCKET_EMAIL). See bitbucketCredsOrGit for the git fallback.
 */
export function bitbucketCreds(configDir: string, env: NodeJS.ProcessEnv = process.env): BitbucketCreds | null {
  const apiToken = env['BITBUCKET_API_TOKEN']?.trim()
  const apiEmail = env['BITBUCKET_EMAIL']?.trim()
  if (apiToken) return { token: apiToken, ...(apiEmail ? { email: apiEmail } : {}), from: 'env' }
  try {
    const raw = JSON.parse(readFileSync(path.join(configDir, 'bitbucket.json'), 'utf8')) as Partial<BitbucketCreds>
    if (typeof raw.token === 'string' && raw.token.trim()) {
      return { token: raw.token.trim(), ...(typeof raw.email === 'string' && raw.email.trim() ? { email: raw.email.trim() } : {}), from: 'file' }
    }
    return null
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return null
  }
  const token = env['TRING_BITBUCKET_TOKEN']?.trim()
  if (!token) return null
  const email = env['TRING_BITBUCKET_EMAIL']?.trim()
  return { token, ...(email ? { email } : {}), from: 'env' }
}

/** What git's credential helper has for bitbucket.org, asked once in a while and never interactively. */
type Fill = () => Promise<{ username: string; password: string } | null>
const realFill: Fill = () => new Promise((resolve) => {
  const p = spawn('git', ['credential', 'fill'], {
    stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: '', SSH_ASKPASS: '' },
  })
  let out = ''
  const timer = setTimeout(() => { p.kill(); resolve(null) }, 10_000)
  p.stdout.on('data', (d: Buffer) => { out += d.toString() })
  p.on('error', () => { clearTimeout(timer); resolve(null) })
  p.on('close', (code) => {
    clearTimeout(timer)
    const kv = Object.fromEntries(out.split(/\r?\n/).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))
    resolve(code === 0 && kv['username'] && kv['password'] ? { username: kv['username'], password: kv['password'] } : null)
  })
  p.stdin.end('protocol=https\nhost=bitbucket.org\n\n')
})
let filled: { at: number; creds: BitbucketCreds | null } | null = null

/** bitbucketCreds, falling back to `git credential fill` for bitbucket.org (cached ten minutes). */
export async function bitbucketCredsOrGit(configDir: string, env: NodeJS.ProcessEnv = process.env, fill: Fill = realFill, now = Date.now()): Promise<BitbucketCreds | null> {
  const own = bitbucketCreds(configDir, env)
  if (own) return own
  if (filled && now - filled.at < 10 * 60_000) return filled.creds
  const got = await fill().catch(() => null)
  filled = { at: now, creds: got ? { token: got.password, email: got.username, from: 'git' } : null }
  return filled.creds
}

interface Check { status?: string; conclusion?: string; state?: string }
interface BbComment {
  id?: number; deleted?: boolean; content?: { raw?: string }
  user?: { display_name?: string; nickname?: string }; inline?: { path?: string; to?: number | null; from?: number | null } | null
}
interface GhComment { id?: number; body?: string; user?: { login?: string }; path?: string; line?: number | null; original_line?: number | null }
const GH_PARTS = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/
interface BbStatus { key?: string; state?: string; updated_on?: string }

export class Forge {
  private readonly gh: Gh
  private readonly fetch: Fetch
  private readonly creds: () => BitbucketCreds | null | Promise<BitbucketCreds | null>

  constructor(d: ForgeDeps = {}) {
    this.gh = d.gh ?? realGh
    this.fetch = d.fetch ?? ((input, init) => globalThis.fetch(input, init))
    this.creds = d.bitbucket ?? (() => null)
  }

  async pr(url: string): Promise<PrState | null> {
    if (GH_PR.test(url)) return this.ghPr(url)
    const bb = BB_PR.exec(url)
    if (bb) return this.bbPr(bb[1]!, bb[2]!, bb[3]!)
    return null
  }

  async open(o: OpenPr): Promise<Opened> {
    const origin = parseOrigin(o.origin)
    if (!origin) return { error: `tring cannot open PRs on ${o.origin}` }
    const head = encodeURIComponent(o.head)
    const base = encodeURIComponent(o.base)
    if (origin.host === 'github') {
      const link = `https://github.com/${origin.owner}/${origin.repo}/compare/${base}...${head}?expand=1`
      try {
        const out = await this.gh(['pr', 'create', '--repo', `${origin.owner}/${origin.repo}`, '--draft', '--head', o.head, '--base', o.base, '--title', o.title, '--body', o.body])
        const url = out.split(/\s+/).find((w) => GH_PR.test(w))
        return url ? { url } : { error: 'gh did not say the PR\'s URL', link }
      } catch (err) {
        return { error: `gh could not open the PR: ${firstLine(err)}`, link }
      }
    }
    const link = `https://bitbucket.org/${origin.owner}/${origin.repo}/pull-requests/new?source=${head}&dest=${base}`
    // The branch's PR, if one is open already: kept (and pointed at base), never a second one.
    const q = encodeURIComponent(`source.branch.name="${o.head.replace(/"/g, '')}" AND state="OPEN"`)
    const found = await this.bb('GET', `${origin.owner}/${origin.repo}/pullrequests?q=${q}&pagelen=5`)
    if ('error' in found) return { error: found.error, link }
    const open = ((found.json as { values?: Array<{ links?: { html?: { href?: string } }; destination?: { branch?: { name?: string } } }> }).values ?? [])[0]
    const there = open?.links?.html?.href
    if (there) {
      if (open?.destination?.branch?.name !== o.base) {
        const err = await this.retarget(there, o.base)
        if (err) return { error: err, link: there }
      }
      return { url: there }
    }
    const r = await this.bb('POST', `${origin.owner}/${origin.repo}/pullrequests`, {
      title: o.title, description: o.body, draft: false, close_source_branch: false,
      source: { branch: { name: o.head } }, destination: { branch: { name: o.base } },
    })
    if ('error' in r) return { error: r.error, link }
    const url = (r.json as { links?: { html?: { href?: string } } }).links?.html?.href
    return url ? { url } : { error: 'Bitbucket did not say the PR\'s URL', link }
  }

  /** Points an open PR at `base`; the error, or null. */
  async retarget(url: string, base: string): Promise<string | null> {
    if (GH_PR.test(url)) {
      try {
        await this.gh(['pr', 'edit', url, '--base', base])
        return null
      } catch (err) {
        return `gh could not retarget the PR: ${firstLine(err)}`
      }
    }
    const bb = BB_PR.exec(url)
    if (!bb) return `tring cannot retarget ${url}`
    const at = `${bb[1]}/${bb[2]}/pullrequests/${bb[3]}`
    const cur = await this.bb('GET', at)
    if ('error' in cur) return cur.error
    // Bitbucket wants the title with any change to a PR.
    const title = (cur.json as { title?: string }).title
    const r = await this.bb('PUT', at, { ...(title ? { title } : {}), destination: { branch: { name: base } } })
    return 'error' in r ? r.error : null
  }

  /** Merges a PR with a merge commit, keeping its branch. Only after guard.ts said its target may be merged into. The error, or null. */
  async merge(url: string, message: string): Promise<string | null> {
    if (GH_PR.test(url)) {
      try {
        await this.gh(['pr', 'merge', url, '--merge', '--subject', message])
        return null
      } catch (err) {
        return `gh could not merge the PR: ${firstLine(err)}`
      }
    }
    const bb = BB_PR.exec(url)
    if (!bb) return `tring cannot merge ${url}`
    const r = await this.bb('POST', `${bb[1]}/${bb[2]}/pullrequests/${bb[3]}/merge`, { type: 'pullrequest', message, close_source_branch: false, merge_strategy: 'merge_commit' })
    return 'error' in r ? r.error : null
  }

  /** The repo's main branch as the forge has it, or null. */
  async mainBranch(originUrl: string): Promise<string | null> {
    const origin = parseOrigin(originUrl)
    if (!origin) return null
    if (origin.host === 'github') {
      try {
        const raw = JSON.parse(await this.gh(['repo', 'view', `${origin.owner}/${origin.repo}`, '--json', 'defaultBranchRef'])) as { defaultBranchRef?: { name?: string } }
        return raw.defaultBranchRef?.name ?? null
      } catch {
        return null
      }
    }
    const r = await this.bb('GET', `${origin.owner}/${origin.repo}`)
    return 'error' in r ? null : (r.json as { mainbranch?: { name?: string } }).mainbranch?.name ?? null
  }

  /**
   * Every comment on a PR, oldest first, deleted ones left out; null when the
   * forge cannot say (no token, a link to open a PR by hand). One to a few calls.
   */
  async comments(url: string): Promise<PrComment[] | null> {
    const gh = GH_PARTS.exec(url)
    if (gh) {
      try {
        const at = `repos/${gh[1]}/${gh[2]}`
        const inline = JSON.parse(await this.gh(['api', `${at}/pulls/${gh[3]}/comments?per_page=100`])) as GhComment[]
        const general = JSON.parse(await this.gh(['api', `${at}/issues/${gh[3]}/comments?per_page=100`])) as GhComment[]
        return [...inline, ...general].filter((c) => typeof c.id === 'number').map((c) => ({
          id: c.id!, author: c.user?.login ?? 'someone', text: c.body ?? '', file: c.path ?? null, line: c.line ?? c.original_line ?? null,
        }))
      } catch {
        return null
      }
    }
    const bb = BB_PR.exec(url)
    if (!bb) return null
    const out: PrComment[] = []
    let next: string | undefined = `${BB_API}/${bb[1]}/${bb[2]}/pullrequests/${bb[3]}/comments?pagelen=100`
    // The token only ever goes to Bitbucket's API, whatever a page's `next` says.
    for (let n = 0; next && next.startsWith(`${BB_ROOT}/`) && n < 5; n++) {
      const r = await this.bb('GET', '', undefined, next)
      if ('error' in r) return null
      const page = r.json as { values?: BbComment[]; next?: string }
      for (const c of page.values ?? []) {
        if (c.deleted || typeof c.id !== 'number') continue
        out.push({
          id: c.id, author: c.user?.display_name ?? c.user?.nickname ?? 'someone', text: c.content?.raw ?? '',
          file: c.inline?.path ?? null, line: c.inline?.to ?? c.inline?.from ?? null,
        })
      }
      next = page.next
    }
    return out
  }

  /** Replies to a PR's comment, as the token's owner (on GitHub, `inline` says which kind it is). The error, or null. */
  async reply(url: string, id: number, text: string, inline: boolean): Promise<string | null> {
    const gh = GH_PARTS.exec(url)
    if (gh) {
      const at = `repos/${gh[1]}/${gh[2]}`
      try {
        await this.gh(['api', '-X', 'POST', inline ? `${at}/pulls/${gh[3]}/comments/${id}/replies` : `${at}/issues/${gh[3]}/comments`, '-f', `body=${text}`])
        return null
      } catch (err) {
        return `gh could not reply: ${firstLine(err)}`
      }
    }
    const bb = BB_PR.exec(url)
    if (!bb) return `tring cannot reply on ${url}`
    const r = await this.bb('POST', `${bb[1]}/${bb[2]}/pullrequests/${bb[3]}/comments`, { content: { raw: text }, parent: { id } })
    return 'error' in r ? r.error : null
  }

  /** Who tring is on Bitbucket (GET /2.0/user), for Settings: never the token. */
  async bitbucketUser(): Promise<{ user: string; from: string } | { error: string }> {
    const creds = await this.creds()
    if (!creds) return { error: NO_TOKEN }
    const r = await this.bb('GET', '', undefined, `${BB_ROOT}/user`)
    if ('error' in r) return { error: r.error }
    const u = r.json as { display_name?: string; username?: string; nickname?: string }
    const from = creds.from === 'git' ? 'git credential' : creds.from === 'file' ? 'bitbucket.json' : 'environment'
    return { user: u.display_name ?? u.nickname ?? u.username ?? 'someone', from }
  }

  private async ghPr(url: string): Promise<PrState | null> {
    let raw: { state?: string; statusCheckRollup?: Check[]; baseRefName?: string }
    try {
      raw = JSON.parse(await this.gh(['pr', 'view', url, '--json', 'state,statusCheckRollup,baseRefName'])) as typeof raw
    } catch {
      return null
    }
    const state = raw.state === 'MERGED' ? 'merged' : raw.state === 'CLOSED' ? 'closed' : 'open'
    return { state, ci: rollup(raw.statusCheckRollup ?? []), ...(raw.baseRefName ? { into: raw.baseRefName } : {}) }
  }

  private async bbPr(ws: string, repo: string, id: string): Promise<PrState | null> {
    const pr = await this.bb('GET', `${ws}/${repo}/pullrequests/${id}`)
    if ('error' in pr) return null
    const st = (pr.json as { state?: string }).state
    const into = (pr.json as { destination?: { branch?: { name?: string } } }).destination?.branch?.name
    const state = st === 'MERGED' ? 'merged' : st === 'DECLINED' || st === 'SUPERSEDED' ? 'closed' : 'open'
    // The builds of the commit the PR is at now: the PR's own list keeps those of commits a force-push replaced.
    // Through statuses, not /pipelines (which needs read:pipeline:bitbucket).
    const head = (pr.json as { source?: { commit?: { hash?: string } } }).source?.commit?.hash
    const statuses = head && /^[0-9a-f]{7,64}$/.test(head)
      ? await this.bb('GET', `${ws}/${repo}/commit/${head}/statuses?pagelen=100`)
      : await this.bb('GET', `${ws}/${repo}/pullrequests/${id}/statuses?pagelen=100`)
    return { state, ci: 'error' in statuses ? null : bbRollup((statuses.json as { values?: BbStatus[] }).values ?? []), ...(into ? { into } : {}) }
  }

  private async bb(method: string, at: string, body?: unknown, full?: string): Promise<{ json: unknown } | { error: string }> {
    const creds = await this.creds()
    if (!creds) return { error: NO_TOKEN }
    const auth = creds.email
      ? `Basic ${Buffer.from(`${creds.email}:${creds.token}`).toString('base64')}`
      : `Bearer ${creds.token}`
    let res: Response
    try {
      res = await this.fetch(full ?? `${BB_API}/${at}`, {
        method,
        headers: { authorization: auth, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(30_000),
      })
    } catch (err) {
      return { error: `could not reach Bitbucket: ${firstLine(err)}` }
    }
    const json = await res.json().catch(() => ({})) as { error?: { message?: string } }
    if (res.ok) return { json }
    const why = json.error?.message ? `: ${json.error.message.split('\n')[0]}` : ''
    if (res.status === 401 || res.status === 403) {
      return { error: `Bitbucket refused the token (${res.status}${why}); it needs the ${BB_SCOPES} scopes` }
    }
    return { error: `Bitbucket answered ${res.status}${why}` }
  }
}

function firstLine(err: unknown): string {
  const e = err as { stderr?: string; message?: string }
  return String(e.stderr || e.message || err).trim().split('\n')[0] ?? ''
}

/** Red on any failure; pending while anything still runs; green when all passed. */
function rollup(checks: Check[]): PrState['ci'] {
  if (!checks.length) return null
  const each = checks.map((c): 'green' | 'red' | 'pending' => {
    if (c.state) return c.state === 'SUCCESS' ? 'green' : c.state === 'PENDING' || c.state === 'EXPECTED' ? 'pending' : 'red'
    if (c.status !== 'COMPLETED') return 'pending'
    return ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(c.conclusion ?? '') ? 'green' : 'red'
  })
  return combine(each)
}

/** The latest status of each build (by key) on a Bitbucket PR; a stopped build is not a pass. */
function bbRollup(statuses: BbStatus[]): PrState['ci'] {
  const latest = new Map<string, BbStatus>()
  for (const s of statuses) {
    const k = s.key ?? ''
    const prev = latest.get(k)
    if (!prev || (s.updated_on ?? '') >= (prev.updated_on ?? '')) latest.set(k, s)
  }
  if (!latest.size) return null
  return combine([...latest.values()].map((s) => s.state === 'SUCCESSFUL' ? 'green' : s.state === 'INPROGRESS' ? 'pending' : 'red'))
}

function combine(each: Array<'green' | 'red' | 'pending'>): PrState['ci'] {
  return each.includes('red') ? 'red' : each.includes('pending') ? 'pending' : 'green'
}
