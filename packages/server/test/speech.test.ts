import { describe, it, expect, afterEach } from 'vitest'
import { createServer, type Server } from 'node:http'
import { mkdtemp, readFile, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { ProjectManager } from '../src/project-manager.ts'
import { createHandler } from '../src/http.ts'
import { Inbox } from '../src/inbox.ts'
import { applyPatch, cloudError, cloudRequest, compatibleConfig, gitBlobSha1, Speech } from '../src/speech.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const c of cleanups.splice(0)) await c() })

const tmp = () => mkdtemp(path.join(os.tmpdir(), 'tring-speech-'))

/** A fetch that records what it was asked and answers with `reply`. */
function fakeFetch(reply: () => Response) {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const f = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return reply() }) as unknown as typeof fetch
  return { f, calls }
}

describe('the requests a paid voice service takes', () => {
  it('ElevenLabs: the key in its header, a British voice by default', () => {
    const r = cloudRequest('elevenlabs', { elevenlabs: { apiKey: 'xi' } }, 'Hello.')!
    expect(r.url).toBe('https://api.elevenlabs.io/v1/text-to-speech/JBFqnCBsd6RMkjVDRZzb?output_format=mp3_44100_128')
    expect(r.init.headers['xi-api-key']).toBe('xi')
    expect(JSON.parse(r.init.body)).toEqual({ text: 'Hello.', model_id: 'eleven_flash_v2_5' })
  })

  it('OpenAI: a bearer key, and asked for a British accent', () => {
    const r = cloudRequest('openai', { openai: { apiKey: 'sk', voice: 'nova' } }, 'Hello.')!
    expect(r.url).toBe('https://api.openai.com/v1/audio/speech')
    expect(r.init.headers['authorization']).toBe('Bearer sk')
    const body = JSON.parse(r.init.body) as Record<string, string>
    expect(body).toMatchObject({ model: 'gpt-4o-mini-tts', voice: 'nova', input: 'Hello.', response_format: 'mp3' })
    expect(body['instructions']).toMatch(/British/)
    expect(JSON.parse(cloudRequest('openai', { openai: { apiKey: 'sk', model: 'tts-1' } }, 'x')!.init.body)).not.toHaveProperty('instructions')
  })

  it('Azure: its region in the address, and the text escaped into SSML', () => {
    const r = cloudRequest('azure', { azure: { apiKey: 'az', region: 'WestEurope' } }, 'Fish & <chips>')!
    expect(r.url).toBe('https://westeurope.tts.speech.microsoft.com/cognitiveservices/v1')
    expect(r.init.headers['ocp-apim-subscription-key']).toBe('az')
    expect(r.init.body).toBe("<speak version='1.0' xml:lang='en-GB'><voice name='en-GB-SoniaNeural'>Fish &amp; &lt;chips&gt;</voice></speak>")
  })

  it('none without a key, nor Azure without a sound region', () => {
    expect(cloudRequest('openai', {}, 'x')).toBeNull()
    expect(cloudRequest('azure', { azure: { apiKey: 'az' } }, 'x')).toBeNull()
    expect(cloudRequest('azure', { azure: { apiKey: 'az', region: 'evil.com/x' } }, 'x')).toBeNull()
  })

  it('says why a service refused, without echoing anything else', () => {
    expect(cloudError('openai', 401, '{"error":{"message":"Incorrect API key sk-123"}}')).toBe('OpenAI refused the API key (401)')
    expect(cloudError('elevenlabs', 400, '{"detail":{"message":"voice not found"}}')).toBe('ElevenLabs answered 400: voice not found')
  })
})

describe('the spoken voice settings', () => {
  it('keeps a key when the page sends it blank, and removes it on null', () => {
    const a = applyPatch({}, { provider: 'openai', openai: { apiKey: ' sk-1 ', voice: 'nova' } })
    expect(a).toEqual({ provider: 'openai', openai: { apiKey: 'sk-1', voice: 'nova' } })
    const b = applyPatch(a, { openai: { apiKey: '', voice: '' } })
    expect(b.openai).toEqual({ apiKey: 'sk-1' })
    expect(applyPatch(b, { openai: { apiKey: null } }).openai).toEqual({})
    expect(applyPatch(b, { provider: 'nonsense', piper: { voice: 'nope' } })).toEqual(b)
  })

  it('uses Piper until told otherwise, and never shows the keys', async () => {
    const dir = await tmp()
    const s = new Speech(path.join(dir, 'speech'), path.join(dir, 'speech.json'))
    await s.load()
    expect(s.provider).toBe('piper')
    const st = await s.update({ provider: 'elevenlabs', elevenlabs: { apiKey: 'secret-key' } })
    expect(st).toMatchObject({ provider: 'elevenlabs', ready: true, elevenlabs: { hasKey: true } })
    expect(JSON.stringify(st)).not.toContain('secret-key')
    expect((await stat(path.join(dir, 'speech.json'))).mode & 0o777).toBe(0o600)
    expect(await readFile(path.join(dir, 'speech.json'), 'utf8')).toContain('secret-key')
  })

  it('says what is missing before it can speak', async () => {
    const dir = await tmp()
    const s = new Speech(path.join(dir, 'speech'), path.join(dir, 'speech.json'))
    expect((await s.update({ provider: 'azure', azure: { apiKey: 'k' } })).problem).toBe('Azure needs an API key and a region')
    expect((await s.update({ provider: 'openai' })).problem).toBe('OpenAI needs an API key')
  })

  it('turns text into the service\'s audio, and its refusal into a reason', async () => {
    const dir = await tmp()
    const ok = fakeFetch(() => new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'audio/mpeg' } }))
    const s = new Speech(path.join(dir, 'speech'), path.join(dir, 'speech.json'), ok.f)
    await s.update({ provider: 'openai', openai: { apiKey: 'sk' } })
    const audio = await s.synthesize('  Hello there.  ')
    expect([...audio.bytes]).toEqual([1, 2, 3])
    expect(audio.type).toBe('audio/mpeg')
    expect(JSON.parse(ok.calls[0]!.init.body as string).input).toBe('Hello there.')

    const no = fakeFetch(() => new Response('{"error":{"message":"bad key"}}', { status: 401 }))
    const s2 = new Speech(path.join(dir, 'speech'), path.join(dir, 'speech2.json'), no.f)
    await s2.update({ provider: 'openai', openai: { apiKey: 'sk' } })
    await expect(s2.synthesize('Hi')).rejects.toThrow('OpenAI refused the API key (401)')
  })

  it('hashes a small file the way git and Hugging Face do', () => {
    // `git hash-object` of an empty file.
    expect(gitBlobSha1(Buffer.alloc(0))).toBe('e69de29bb2d1d6434b8b29ae775ad8c2e48c5391')
  })
})

describe('the speech routes', () => {
  async function rig(speech: Parameters<typeof createHandler>[0]['speech']) {
    const dir = await tmp()
    const pm = await ProjectManager.open({
      url: 'http://127.0.0.1:0', scrollback: 50, idleMs: 150, statePath: path.join(dir, 'projects.json'), tickMs: 40,
    })
    const handler = createHandler({ pm, webRoot: path.join(dir, 'dist'), token: 'c'.repeat(64), inbox: new Inbox(), speech })
    const server: Server = createServer((req, res) => void handler(req, res))
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', res))
    cleanups.push(async () => {
      await pm.dispose()
      server.closeAllConnections()
      await new Promise((res) => server.close(res))
    })
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    return (p: string, body?: unknown, token = 'c'.repeat(64)) => fetch(base + p, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  }

  it('answer a line with its audio, a failure with its reason, and a stranger with nothing', async () => {
    const call = await rig({
      status: async () => ({}) as never,
      update: async () => ({}) as never,
      install: () => true,
      synthesize: async (t) => {
        if (t === 'fail') throw new Error('OpenAI refused the API key (401)')
        return { bytes: Buffer.from('RIFF'), type: 'audio/wav' }
      },
    })
    const ok = await call('/api/speech/say', { text: 'Hello.' })
    expect(ok.status).toBe(200)
    expect(ok.headers.get('content-type')).toBe('audio/wav')
    expect(await ok.text()).toBe('RIFF')
    const bad = await call('/api/speech/say', { text: 'fail' })
    expect(bad.status).toBe(502)
    expect(await bad.json()).toEqual({ error: 'OpenAI refused the API key (401)' })
    expect((await call('/api/speech/say', { text: '  ' })).status).toBe(400)
    expect((await call('/api/speech/say', { text: 'Hello.' }, 'wrong')).status).toBe(401)
  })
})

describe("a voice's settings for the older Piper program", () => {
  it('leave out the two-letter sounds it refuses, and keep the rest', () => {
    const cfg = { audio: { sample_rate: 22050 }, phoneme_id_map: { a: [14], 'aɪ': [160], 'ɪ': [74] } }
    const out = compatibleConfig(Buffer.from(JSON.stringify(cfg)))!
    expect(JSON.parse(out.toString())).toEqual({ audio: { sample_rate: 22050 }, phoneme_id_map: { a: [14], 'ɪ': [74] } })
    expect(compatibleConfig(Buffer.from(JSON.stringify({ phoneme_id_map: { a: [1] } })))).toBeNull()
    expect(compatibleConfig(Buffer.from('not json'))).toBeNull()
  })
})
