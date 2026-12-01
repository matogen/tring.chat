import { describe, it, expect } from 'vitest'
import { mkdtemp, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Forge, bitbucketCreds, bitbucketCredsOrGit, parseOrigin, type BitbucketCreds } from '../src/workflow/forge.ts'

/** gh, answering with `out` (JSON unless a string), and remembering what it was asked. */
function gh(out: unknown, fail = false) {
  const asked: string[][] = []
  const forge = new Forge({
    gh: async (args) => {
      asked.push(args)
      if (fail) throw new Error('gh: not logged in')
      return typeof out === 'string' ? out : JSON.stringify(out)
    },
  })
  return { forge, asked }
}

interface Call { method: string; url: string; auth: string | null; body: unknown }

/** api.bitbucket.org, answering each request from `routes` by method and path. */
function bitbucket(routes: Record<string, { status?: number; json?: unknown }>, creds: BitbucketCreds | null = { token: 'tok-123' }) {
  const calls: Call[] = []
  const forge = new Forge({
    bitbucket: () => creds,
    fetch: async (input, init) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const headers = new Headers(init?.headers)
      calls.push({ method, url, auth: headers.get('authorization'), body: init?.body ? JSON.parse(String(init.body)) : null })
      const route = routes[`${method} ${new URL(url).pathname}`]
      if (!route) return new Response('{"error":{"message":"not found"}}', { status: 404 })
      return new Response(JSON.stringify(route.json ?? {}), { status: route.status ?? 200, headers: { 'content-type': 'application/json' } })
    },
  })
  return { forge, calls }
}

const API = '/2.0/repositories/matogen/cypherview'
const PR_URL = 'https://bitbucket.org/matogen/cypherview/pull-requests/42'

describe('parseOrigin', () => {
  it('knows GitHub and Bitbucket remotes over HTTPS and SSH', () => {
    expect(parseOrigin('https://github.com/o/r.git')).toEqual({ host: 'github', owner: 'o', repo: 'r' })
    expect(parseOrigin('git@github.com:o/r.git')).toEqual({ host: 'github', owner: 'o', repo: 'r' })
    expect(parseOrigin('https://someone@bitbucket.org/matogen/cypherview.apps.runtime.git'))
      .toEqual({ host: 'bitbucket', owner: 'matogen', repo: 'cypherview.apps.runtime' })
    expect(parseOrigin('git@bitbucket.org:matogen/cypherview.git')).toEqual({ host: 'bitbucket', owner: 'matogen', repo: 'cypherview' })
    expect(parseOrigin('ssh://git@bitbucket.org/matogen/cypherview')).toEqual({ host: 'bitbucket', owner: 'matogen', repo: 'cypherview' })
  })

  it('knows nothing else', () => {
    expect(parseOrigin('https://gitlab.com/o/r.git')).toBeNull()
    expect(parseOrigin('/srv/git/r.git')).toBeNull()
  })
})

describe('Forge on GitHub, through gh', () => {
  it('reads a PR\'s state, its checks and what it targets', async () => {
    const { forge, asked } = gh({
      state: 'OPEN', baseRefName: 'feat/CHV-9-1-table',
      statusCheckRollup: [
        { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' },
        { __typename: 'StatusContext', state: 'SUCCESS' },
      ],
    })
    expect(await forge.pr('https://github.com/o/r/pull/12')).toEqual({ state: 'open', ci: 'green', into: 'feat/CHV-9-1-table' })
    expect(asked).toEqual([['pr', 'view', 'https://github.com/o/r/pull/12', '--json', 'state,statusCheckRollup,baseRefName']])
  })

  it('calls CI red on any failure and pending while anything runs', async () => {
    expect((await gh({ state: 'OPEN', statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'FAILURE' }, { status: 'IN_PROGRESS' }] }).forge.pr('https://github.com/o/r/pull/1'))!.ci).toBe('red')
    expect((await gh({ state: 'OPEN', statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }, { status: 'QUEUED' }] }).forge.pr('https://github.com/o/r/pull/1'))!.ci).toBe('pending')
    expect((await gh({ state: 'OPEN', statusCheckRollup: [{ state: 'ERROR' }] }).forge.pr('https://github.com/o/r/pull/1'))!.ci).toBe('red')
    expect((await gh({ state: 'OPEN', statusCheckRollup: [] }).forge.pr('https://github.com/o/r/pull/1'))!.ci).toBeNull()
  })

  it('knows a merged and a closed PR', async () => {
    expect((await gh({ state: 'MERGED', statusCheckRollup: [] }).forge.pr('https://github.com/o/r/pull/1'))!.state).toBe('merged')
    expect((await gh({ state: 'CLOSED', statusCheckRollup: [] }).forge.pr('https://github.com/o/r/pull/1'))!.state).toBe('closed')
  })

  it('says nothing when gh cannot answer, rather than guessing', async () => {
    expect(await gh({}, true).forge.pr('https://github.com/o/r/pull/1')).toBeNull()
  })

  it('opens a draft PR against the branch below, in the origin\'s repo', async () => {
    const { forge, asked } = gh('Creating draft pull request…\nhttps://github.com/o/r/pull/9\n')
    const r = await forge.open({ origin: 'git@github.com:o/r.git', head: 'feat/CHV-9-2-api', base: 'feat/CHV-9-1-table', title: 'API', body: 'Part 2 of a stack.' })
    expect(r).toEqual({ url: 'https://github.com/o/r/pull/9' })
    expect(asked).toEqual([['pr', 'create', '--repo', 'o/r', '--draft', '--head', 'feat/CHV-9-2-api', '--base', 'feat/CHV-9-1-table', '--title', 'API', '--body', 'Part 2 of a stack.']])
  })

  it('gives the compare link to open by hand when gh cannot', async () => {
    const r = await gh('', true).forge.open({ origin: 'https://github.com/o/r', head: 'feat/a b', base: 'develop', title: 't', body: 'b' })
    expect(r).toEqual({ error: expect.stringMatching(/gh/), link: 'https://github.com/o/r/compare/develop...feat%2Fa%20b?expand=1' })
  })

  it('retargets a PR with gh pr edit', async () => {
    const { forge, asked } = gh('')
    expect(await forge.retarget('https://github.com/o/r/pull/9', 'develop')).toBeNull()
    expect(asked).toEqual([['pr', 'edit', 'https://github.com/o/r/pull/9', '--base', 'develop']])
  })
})

describe('Forge on Bitbucket Cloud, through its REST API', () => {
  it('opens a PR from the branch to the one below, with the token as a bearer, when the branch has none open', async () => {
    const { forge, calls } = bitbucket({
      [`GET ${API}/pullrequests`]: { json: { values: [] } },
      [`POST ${API}/pullrequests`]: { status: 201, json: { id: 42, links: { html: { href: PR_URL } } } },
    })
    const r = await forge.open({ origin: 'https://someone@bitbucket.org/matogen/cypherview.git', head: 'feature/CHV-9-2-api', base: 'feature/CHV-9-1-table', title: 'API', body: 'Part 2.' })
    expect(r).toEqual({ url: PR_URL })
    expect(decodeURIComponent(calls[0]!.url)).toContain('q=source.branch.name="feature/CHV-9-2-api" AND state="OPEN"')
    expect(calls[1]).toEqual({
      method: 'POST', url: `https://api.bitbucket.org${API}/pullrequests`, auth: 'Bearer tok-123',
      body: {
        title: 'API', description: 'Part 2.', draft: false, close_source_branch: false,
        source: { branch: { name: 'feature/CHV-9-2-api' } }, destination: { branch: { name: 'feature/CHV-9-1-table' } },
      },
    })
  })

  it('keeps the PR a branch already has open, pointing it where it should go, rather than opening a second', async () => {
    const { forge, calls } = bitbucket({
      [`GET ${API}/pullrequests`]: { json: { values: [{ links: { html: { href: PR_URL } }, destination: { branch: { name: 'develop' } } }] } },
      [`GET ${API}/pullrequests/42`]: { json: { state: 'OPEN', title: 'API' } },
      [`PUT ${API}/pullrequests/42`]: { json: { id: 42 } },
    })
    const r = await forge.open({ origin: 'git@bitbucket.org:matogen/cypherview.git', head: 'feature/CHV-9-2-api', base: 'feature/CHV-9-1-table', title: 'API', body: 'b' })
    expect(r).toEqual({ url: PR_URL })
    expect(calls.map((c) => c.method)).toEqual(['GET', 'GET', 'PUT'])
    expect(calls[2]!.body).toMatchObject({ destination: { branch: { name: 'feature/CHV-9-1-table' } } })
  })

  it('merges a PR with a merge commit, keeping its branch, and reads what a PR targets and the repo\'s main branch', async () => {
    const { forge, calls } = bitbucket({
      [`POST ${API}/pullrequests/42/merge`]: { json: { state: 'MERGED' } },
      [`GET ${API}/pullrequests/42`]: { json: { state: 'OPEN', destination: { branch: { name: 'feature/CHV-9-1-table' } } } },
      [`GET ${API}/pullrequests/42/statuses`]: { json: { values: [] } },
      [`GET ${API}`]: { json: { mainbranch: { name: 'develop' } } },
    })
    expect(await forge.merge(PR_URL, 'Merge CHV-9-2 into feature/CHV-9-1-table')).toBeNull()
    expect(calls[0]).toMatchObject({ method: 'POST', body: { merge_strategy: 'merge_commit', close_source_branch: false } })
    expect(await forge.pr(PR_URL)).toEqual({ state: 'open', ci: null, into: 'feature/CHV-9-1-table' })
    expect(await forge.mainBranch('git@bitbucket.org:matogen/cypherview.git')).toBe('develop')
  })

  it('says who it is connected as, and where the token came from, never the token', async () => {
    const { forge, calls } = bitbucket({ 'GET /2.0/user': { json: { display_name: 'Ruan N', username: 'ruan' } } }, { token: 'tok-123', email: 'me@x', from: 'env' })
    const who = await forge.bitbucketUser()
    expect(who).toEqual({ user: 'Ruan N', from: 'environment' })
    expect(calls[0]!.url).toBe('https://api.bitbucket.org/2.0/user')
    expect(JSON.stringify(who)).not.toContain('tok-123')
    expect(await bitbucket({}, null).forge.bitbucketUser()).toEqual({ error: expect.stringMatching(/BITBUCKET_EMAIL and BITBUCKET_API_TOKEN/) })
  })

  it('uses basic auth when an Atlassian account email is given with the token', async () => {
    const { forge, calls } = bitbucket({ [`GET ${API}/pullrequests/42`]: { json: { state: 'OPEN' } }, [`GET ${API}/pullrequests/42/statuses`]: { json: { values: [] } } },
      { token: 'tok-123', email: 'me@example.com' })
    await forge.pr(PR_URL)
    expect(calls[0]!.auth).toBe(`Basic ${Buffer.from('me@example.com:tok-123').toString('base64')}`)
  })

  it('reads a PR\'s state and the latest status of each build on it', async () => {
    const statuses = {
      values: [
        { key: 'pipeline', state: 'FAILED', updated_on: '2026-11-25T10:00:00Z' },
        { key: 'pipeline', state: 'SUCCESSFUL', updated_on: '2026-11-25T11:00:00Z' },
        { key: 'sonar', state: 'INPROGRESS', updated_on: '2026-11-25T11:00:00Z' },
      ],
    }
    const { forge } = bitbucket({ [`GET ${API}/pullrequests/42`]: { json: { state: 'OPEN' } }, [`GET ${API}/pullrequests/42/statuses`]: { json: statuses } })
    expect(await forge.pr(PR_URL)).toEqual({ state: 'open', ci: 'pending' })
  })

  it('reads the builds of the commit a PR is at now, not those of commits a force-push replaced', async () => {
    const { forge, calls } = bitbucket({
      [`GET ${API}/pullrequests/42`]: { json: { state: 'OPEN', source: { commit: { hash: 'abc123def456' } } } },
      [`GET ${API}/pullrequests/42/statuses`]: { json: { values: [{ key: 'pipeline', state: 'FAILED', updated_on: 'z' }] } },
      [`GET ${API}/commit/abc123def456/statuses`]: { json: { values: [{ key: 'pipeline', state: 'SUCCESSFUL', updated_on: 'a' }] } },
    })
    expect(await forge.pr(PR_URL)).toEqual({ state: 'open', ci: 'green' })
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual([`${API}/pullrequests/42`, `${API}/commit/abc123def456/statuses`])
    // Statuses it cannot read (a token without the scope): unknown, not red.
    const denied = bitbucket({
      [`GET ${API}/pullrequests/42`]: { json: { state: 'OPEN', source: { commit: { hash: 'abc123def456' } } } },
      [`GET ${API}/commit/abc123def456/statuses`]: { status: 403, json: { error: { message: 'scope' } } },
    })
    expect(await denied.forge.pr(PR_URL)).toEqual({ state: 'open', ci: null })
  })

  it('maps Bitbucket\'s states: merged, declined or superseded is closed, a stopped build is red', async () => {
    const one = (state: string, build: string | null) => bitbucket({
      [`GET ${API}/pullrequests/42`]: { json: { state } },
      [`GET ${API}/pullrequests/42/statuses`]: { json: { values: build ? [{ key: 'k', state: build, updated_on: 'x' }] : [] } },
    }).forge.pr(PR_URL)
    expect(await one('MERGED', 'SUCCESSFUL')).toEqual({ state: 'merged', ci: 'green' })
    expect(await one('DECLINED', null)).toEqual({ state: 'closed', ci: null })
    expect(await one('SUPERSEDED', null)).toEqual({ state: 'closed', ci: null })
    expect(await one('OPEN', 'STOPPED')).toEqual({ state: 'open', ci: 'red' })
  })

  it('retargets a PR, keeping its title', async () => {
    const { forge, calls } = bitbucket({
      [`GET ${API}/pullrequests/42`]: { json: { state: 'OPEN', title: 'API' } },
      [`PUT ${API}/pullrequests/42`]: { json: { id: 42 } },
    })
    expect(await forge.retarget(PR_URL, 'develop')).toBeNull()
    expect(calls[1]).toMatchObject({ method: 'PUT', body: { title: 'API', destination: { branch: { name: 'develop' } } } })
  })

  it('without a token reads nothing and opens nothing, and gives the link to open the PR by hand', async () => {
    const { forge, calls } = bitbucket({}, null)
    expect(await forge.pr(PR_URL)).toBeNull()
    const r = await forge.open({ origin: 'git@bitbucket.org:matogen/cypherview.git', head: 'feature/x', base: 'develop', title: 't', body: 'b' })
    expect(r).toEqual({
      error: expect.stringMatching(/no Bitbucket token/),
      link: 'https://bitbucket.org/matogen/cypherview/pull-requests/new?source=feature%2Fx&dest=develop',
    })
    expect(await forge.retarget(PR_URL, 'develop')).toMatch(/no Bitbucket token/)
    expect(calls).toEqual([])
  })

  it('says what the token lacks when Bitbucket refuses it, and never echoes the token', async () => {
    const { forge } = bitbucket({ [`GET ${API}/pullrequests`]: { status: 403, json: { error: { message: 'scope missing' } } } })
    const r = await forge.open({ origin: 'git@bitbucket.org:matogen/cypherview.git', head: 'feature/x', base: 'develop', title: 't', body: 'b' })
    expect('error' in r && r.error).toMatch(/write:pullrequest:bitbucket/)
    expect(JSON.stringify(r)).not.toContain('tok-123')
  })

  it('asks gh nothing about a Bitbucket PR, and the API nothing about a GitHub one', async () => {
    const asked: string[][] = []
    const fetched: string[] = []
    const forge = new Forge({
      gh: async (a) => { asked.push(a); return '{}' },
      fetch: async (u) => { fetched.push(String(u)); return new Response('{}') },
      bitbucket: () => ({ token: 't' }),
    })
    await forge.pr('https://github.com/o/r/pull/1')
    await forge.pr('https://example.com/o/r/pull-requests/1')
    expect(fetched).toEqual([])
    expect(asked).toHaveLength(1)
  })
})

describe('bitbucketCreds', () => {
  it('reads BITBUCKET_EMAIL and BITBUCKET_API_TOKEN first, then bitbucket.json, then TRING_BITBUCKET_*', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tring-bb-'))
    expect(bitbucketCreds(dir, {})).toBeNull()
    expect(bitbucketCreds(dir, { TRING_BITBUCKET_TOKEN: ' env-tok ', TRING_BITBUCKET_EMAIL: 'e@x' })).toEqual({ token: 'env-tok', email: 'e@x', from: 'env' })
    await writeFile(path.join(dir, 'bitbucket.json'), JSON.stringify({ token: 'file-tok' }))
    expect(bitbucketCreds(dir, { TRING_BITBUCKET_TOKEN: 'env-tok' })).toEqual({ token: 'file-tok', from: 'file' })
    expect(bitbucketCreds(dir, { BITBUCKET_API_TOKEN: 'api-tok', BITBUCKET_EMAIL: 'me@x' })).toEqual({ token: 'api-tok', email: 'me@x', from: 'env' })
    await writeFile(path.join(dir, 'bitbucket.json'), 'not json')
    expect(bitbucketCreds(dir, {})).toBeNull()
  })

  it('falls back to git\'s credential helper for bitbucket.org, and asks it once in a while, not on every call', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tring-bb-'))
    let asked = 0
    const fill = async () => { asked++; return { username: 'me@x', password: 'git-tok' } }
    expect(await bitbucketCredsOrGit(dir, {}, fill, 1_000)).toEqual({ token: 'git-tok', email: 'me@x', from: 'git' })
    await bitbucketCredsOrGit(dir, {}, fill, 2_000)
    expect(asked).toBe(1)
    // A token of its own wins over git's.
    expect(await bitbucketCredsOrGit(dir, { BITBUCKET_API_TOKEN: 'api-tok' }, fill, 3_000)).toMatchObject({ token: 'api-tok' })
  })

})

describe('Forge: a PR\'s review comments', () => {
  it('reads every comment of a Bitbucket PR across its pages, inline ones with their file and line, deleted ones left out', async () => {
    const asked: string[] = []
    const auths: Array<string | null> = []
    const forge = new Forge({
      bitbucket: () => ({ token: 'tok-123', email: 'me@example.com' }),
      fetch: async (input, init) => {
        const url = String(input)
        asked.push(url)
        auths.push(new Headers(init?.headers).get('authorization'))
        const page2 = `https://api.bitbucket.org${API}/pullrequests/42/comments?pagelen=100&page=2`
        const body = url.includes('page=2')
          ? { values: [{ id: 3, content: { raw: 'nit: rename x' }, user: { display_name: 'Ruan' }, inline: null }],
            // A page that points anywhere but Bitbucket's API is not followed: the token goes nowhere else.
            next: 'https://evil.example.com/steal' }
          : {
            values: [
              { id: 1, content: { raw: 'Null check missing here' }, user: { display_name: 'Matthias' }, inline: { path: 'src/a.ts', to: 12, from: null } },
              { id: 2, deleted: true, content: { raw: '' }, user: { display_name: 'Matthias' } },
            ],
            next: page2,
          }
        return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
      },
    })
    expect(await forge.comments(PR_URL)).toEqual([
      { id: 1, author: 'Matthias', text: 'Null check missing here', file: 'src/a.ts', line: 12 },
      { id: 3, author: 'Ruan', text: 'nit: rename x', file: null, line: null },
    ])
    expect(asked).toHaveLength(2)
    expect(asked.every((u) => u.startsWith('https://api.bitbucket.org/2.0/'))).toBe(true)
    expect(auths.every((a) => a?.startsWith('Basic '))).toBe(true)
  })

  it('replies under a comment as the token\'s owner, and says nothing of the token when Bitbucket refuses', async () => {
    const { forge, calls } = bitbucket({ [`POST ${API}/pullrequests/42/comments`]: { status: 201, json: { id: 9 } } })
    expect(await forge.reply(PR_URL, 1, '🤖 tring: Fixed in abcdef12. Added the check.', true)).toBeNull()
    expect(calls[0]).toMatchObject({ method: 'POST', body: { content: { raw: '🤖 tring: Fixed in abcdef12. Added the check.' }, parent: { id: 1 } } })
    const refused = bitbucket({ [`POST ${API}/pullrequests/42/comments`]: { status: 403, json: { error: { message: 'scope' } } } })
    const err = await refused.forge.reply(PR_URL, 1, 'x', false)
    expect(err).toMatch(/refused the token \(403/)
    expect(err).not.toContain('tok-123')
    // No token: nothing read, nothing posted.
    const none = bitbucket({}, null)
    expect(await none.forge.comments(PR_URL)).toBeNull()
    expect(none.calls).toEqual([])
  })

  it('reads a GitHub PR\'s inline and general comments through gh, and replies to each kind where it belongs', async () => {
    const asked: string[][] = []
    const forge = new Forge({
      gh: async (args) => {
        asked.push(args)
        if (args[1]?.endsWith('/pulls/7/comments?per_page=100')) return JSON.stringify([{ id: 11, body: 'off by one', user: { login: 'bot' }, path: 'a.ts', line: 3 }])
        if (args[1]?.endsWith('/issues/7/comments?per_page=100')) return JSON.stringify([{ id: 12, body: 'LGTM', user: { login: 'amy' } }])
        return '{}'
      },
    })
    expect(await forge.comments('https://github.com/o/r/pull/7')).toEqual([
      { id: 11, author: 'bot', text: 'off by one', file: 'a.ts', line: 3 },
      { id: 12, author: 'amy', text: 'LGTM', file: null, line: null },
    ])
    await forge.reply('https://github.com/o/r/pull/7', 11, 'fixed', true)
    await forge.reply('https://github.com/o/r/pull/7', 12, 'thanks', false)
    expect(asked.slice(2)).toEqual([
      ['api', '-X', 'POST', 'repos/o/r/pulls/7/comments/11/replies', '-f', 'body=fixed'],
      ['api', '-X', 'POST', 'repos/o/r/issues/7/comments', '-f', 'body=thanks'],
    ])
  })
})
