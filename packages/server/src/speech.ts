import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream, existsSync } from 'node:fs'
import { chmod, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'

/**
 * The voice a call speaks with: text in, audio out.
 *
 * Four services, chosen in Settings → Spoken voice:
 * - Piper (the default): runs on this machine, free, no key, nothing leaves it.
 *   tring downloads the program and a British voice on request, each checked
 *   against a SHA-256: the program's pinned here (its releases publish none),
 *   the voice's as Hugging Face publishes it.
 * - ElevenLabs, OpenAI and Azure: the user's own API key, kept in speech.json
 *   beside tring's other settings (readable only by the user) and never sent
 *   to a browser; the page only learns whether a key is there.
 *
 * When the chosen service cannot speak (no key, not installed, a failed
 * request) the call falls back to the browser's own voice.
 */

const run = promisify(execFile)

export type Provider = 'piper' | 'elevenlabs' | 'openai' | 'azure'
export const PROVIDERS: readonly Provider[] = ['piper', 'elevenlabs', 'openai', 'azure']
export const isProvider = (v: unknown): v is Provider => typeof v === 'string' && (PROVIDERS as readonly string[]).includes(v)

/** Piper's British voices; the first is the default. */
export const PIPER_VOICES = {
  'en_GB-cori-high': { path: 'en/en_GB/cori/high', label: 'Cori (female, high quality)', sizeMB: 108 },
  'en_GB-alba-medium': { path: 'en/en_GB/alba/medium', label: 'Alba (female, Scottish)', sizeMB: 60 },
  'en_GB-jenny_dioco-medium': { path: 'en/en_GB/jenny_dioco/medium', label: 'Jenny (female)', sizeMB: 60 },
  'en_GB-northern_english_male-medium': { path: 'en/en_GB/northern_english_male/medium', label: 'Northern English (male)', sizeMB: 60 },
  'en_GB-alan-medium': { path: 'en/en_GB/alan/medium', label: 'Alan (male)', sizeMB: 60 },
} as const
export type PiperVoice = keyof typeof PIPER_VOICES
export const isPiperVoice = (v: unknown): v is PiperVoice => typeof v === 'string' && v in PIPER_VOICES
const DEFAULT_PIPER: PiperVoice = 'en_GB-cori-high'

/** British defaults for the paid services. */
export const DEFAULTS = {
  elevenlabs: { voice: 'JBFqnCBsd6RMkjVDRZzb', model: 'eleven_flash_v2_5' }, // George: British, warm
  openai: { voice: 'fable', model: 'gpt-4o-mini-tts' },
  azure: { voice: 'en-GB-SoniaNeural' },
} as const

/** Piper's program, release 2023.11.14-2, by platform; hashed by hand since GitHub publishes no digest for it. */
const PIPER_RELEASE = 'https://github.com/rhasspy/piper/releases/download/2023.11.14-2/'
export const PIPER_BUILDS: Record<string, { file: string; sha256: string; sizeMB: number }> = {
  'linux-x64': { file: 'piper_linux_x86_64.tar.gz', sha256: 'a50cb45f355b7af1f6d758c1b360717877ba0a398cc8cbe6d2a7a3a26e225992', sizeMB: 25 },
  'linux-arm64': { file: 'piper_linux_aarch64.tar.gz', sha256: 'fea0fd2d87c54dbc7078d0f878289f404bd4d6eea6e7444a77835d1537ab88eb', sizeMB: 25 },
  'darwin-x64': { file: 'piper_macos_x64.tar.gz', sha256: 'ced85c0a3df13945b1e623b878a48fdc2854d5c485b4b67f62857cf551deaf8b', sizeMB: 18 },
  'darwin-arm64': { file: 'piper_macos_aarch64.tar.gz', sha256: '6b1eb03b3735946cb35216e063e7eebcc33a6bbf5dd96ec0217959bf1cdcb0cc', sizeMB: 18 },
  'win32-x64': { file: 'piper_windows_amd64.zip', sha256: 'f3c58906402b24f3a96d92145f58acba6d86c9b5db896d207f78dc80811efcea', sizeMB: 21 },
}
const VOICE_TREE = 'https://huggingface.co/api/models/rhasspy/piper-voices/tree/main/'
const VOICE_URL = (p: string): string => `https://huggingface.co/rhasspy/piper-voices/resolve/main/${p}`

export interface SpeechSettings {
  provider?: Provider
  piper?: { voice?: string }
  elevenlabs?: { apiKey?: string; voice?: string; model?: string }
  openai?: { apiKey?: string; voice?: string; model?: string }
  azure?: { apiKey?: string; region?: string; voice?: string }
}

/** What the page sees: every setting but the keys, and whether each service can speak. */
export interface SpeechStatus {
  provider: Provider
  ready: boolean
  /** Why the chosen service cannot speak yet; null when it can. */
  problem: string | null
  piper: {
    installed: boolean
    voice: PiperVoice
    voices: Array<{ id: PiperVoice; label: string; sizeMB: number; installed: boolean }>
    /** Null where Piper ships no build (it can still be found on PATH). */
    buildMB: number | null
    installing: { step: string; doneMB: number; totalMB: number } | null
    error: string | null
  }
  elevenlabs: { hasKey: boolean; voice: string; model: string }
  openai: { hasKey: boolean; voice: string; model: string }
  azure: { hasKey: boolean; region: string; voice: string }
}

export interface Audio {
  bytes: Buffer
  type: string
}

export interface HttpRequest {
  url: string
  init: { method: 'POST'; headers: Record<string, string>; body: string }
  type: string
}

const xml = (s: string): string => s.replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c]!)

/** The request a paid service takes for `text`; null when it lacks a key (or, for Azure, a region). */
export function cloudRequest(provider: Exclude<Provider, 'piper'>, s: SpeechSettings, text: string): HttpRequest | null {
  switch (provider) {
    case 'elevenlabs': {
      const c = s.elevenlabs ?? {}
      if (!c.apiKey) return null
      const voice = encodeURIComponent(c.voice || DEFAULTS.elevenlabs.voice)
      return {
        url: `https://api.elevenlabs.io/v1/text-to-speech/${voice}?output_format=mp3_44100_128`,
        init: {
          method: 'POST',
          headers: { 'xi-api-key': c.apiKey, 'content-type': 'application/json', accept: 'audio/mpeg' },
          body: JSON.stringify({ text, model_id: c.model || DEFAULTS.elevenlabs.model }),
        },
        type: 'audio/mpeg',
      }
    }
    case 'openai': {
      const c = s.openai ?? {}
      if (!c.apiKey) return null
      const model = c.model || DEFAULTS.openai.model
      return {
        url: 'https://api.openai.com/v1/audio/speech',
        init: {
          method: 'POST',
          headers: { authorization: `Bearer ${c.apiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            model,
            voice: c.voice || DEFAULTS.openai.voice,
            input: text,
            response_format: 'mp3',
            // Only the gpt-4o voices take a manner of speaking.
            ...(model.startsWith('gpt-4o') ? { instructions: 'Speak naturally and warmly, with a British English accent, like a helpful colleague on the phone.' } : {}),
          }),
        },
        type: 'audio/mpeg',
      }
    }
    case 'azure': {
      const c = s.azure ?? {}
      const region = c.region?.trim().toLowerCase()
      if (!c.apiKey || !region || !/^[a-z0-9-]+$/.test(region)) return null
      const voice = c.voice || DEFAULTS.azure.voice
      const lang = voice.split('-').slice(0, 2).join('-') || 'en-GB'
      return {
        url: `https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`,
        init: {
          method: 'POST',
          headers: {
            'ocp-apim-subscription-key': c.apiKey,
            'content-type': 'application/ssml+xml',
            'x-microsoft-outputformat': 'audio-24khz-48kbitrate-mono-mp3',
            'user-agent': 'tring',
          },
          body: `<speak version='1.0' xml:lang='${xml(lang)}'><voice name='${xml(voice)}'>${xml(text)}</voice></speak>`,
        },
        type: 'audio/mpeg',
      }
    }
  }
}

/** A service's error, short and without anything that might echo a key. */
export function cloudError(provider: Provider, status: number, body: string): string {
  const name = { piper: 'Piper', elevenlabs: 'ElevenLabs', openai: 'OpenAI', azure: 'Azure' }[provider]
  if (status === 401 || status === 403) return `${name} refused the API key (${status})`
  if (status === 429) return `${name} says too many requests or no credit left (429)`
  let detail = ''
  try {
    const j = JSON.parse(body) as { error?: { message?: string } | string; detail?: { message?: string } | string }
    const e = j.error ?? j.detail
    detail = typeof e === 'string' ? e : e?.message ?? ''
  } catch { /* not JSON */ }
  return `${name} answered ${status}${detail ? `: ${detail.slice(0, 160)}` : ''}`
}

/** The settings with a patch from the page applied: blank keeps a key, null removes it. */
export function applyPatch(cur: SpeechSettings, patch: unknown): SpeechSettings {
  const p = (patch && typeof patch === 'object' ? patch : {}) as Record<string, unknown>
  const next: SpeechSettings = JSON.parse(JSON.stringify(cur)) as SpeechSettings
  if (isProvider(p['provider'])) next.provider = p['provider']
  const str = (v: unknown, max = 200): string | undefined => (typeof v === 'string' ? v.trim().slice(0, max) : undefined)
  const section = <K extends 'elevenlabs' | 'openai' | 'azure'>(k: K, fields: string[]): void => {
    const src = p[k]
    if (!src || typeof src !== 'object') return
    const dst = (next[k] ??= {}) as Record<string, string | undefined>
    const s = src as Record<string, unknown>
    if (s['apiKey'] === null) delete dst['apiKey']
    const key = str(s['apiKey'], 500)
    if (key) dst['apiKey'] = key
    for (const f of fields) {
      const v = str(s[f])
      if (v !== undefined) { if (v) dst[f] = v; else delete dst[f] }
    }
  }
  section('elevenlabs', ['voice', 'model'])
  section('openai', ['voice', 'model'])
  section('azure', ['region', 'voice'])
  const piper = p['piper'] as Record<string, unknown> | undefined
  if (piper && isPiperVoice(piper['voice'])) next.piper = { voice: piper['voice'] }
  return next
}

/** How long one line may take to synthesise. */
const SYNTH_MS = 30_000
/** A call's lines are short; this is a paragraph at most. */
export const MAX_TEXT = 2_000

type Fetch = typeof fetch

export class Speech {
  private saved: SpeechSettings = {}
  private installing: SpeechStatus['piper']['installing'] = null
  private error: string | null = null

  constructor(
    private readonly dir: string,
    private readonly statePath: string,
    private readonly fetcher: Fetch = fetch,
  ) {}

  async load(): Promise<void> {
    try { this.saved = JSON.parse(await readFile(this.statePath, 'utf8')) as SpeechSettings } catch { this.saved = {} }
  }

  private async save(): Promise<void> {
    await mkdir(path.dirname(this.statePath), { recursive: true })
    // API keys: for this user's eyes only.
    await writeFile(this.statePath, JSON.stringify(this.saved, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    await chmod(this.statePath, 0o600).catch(() => {})
  }

  get provider(): Provider {
    return this.saved.provider ?? 'piper'
  }

  private piperVoice(): PiperVoice {
    const v = this.saved.piper?.voice
    return isPiperVoice(v) ? v : DEFAULT_PIPER
  }

  private voicePath(v: PiperVoice): string {
    return path.join(this.dir, 'voices', `${v}.onnx`)
  }

  /** Piper from the install, or from PATH. */
  private async piperBinary(): Promise<string | null> {
    const exe = process.platform === 'win32' ? 'piper.exe' : 'piper'
    const found = await findFile(path.join(this.dir, 'bin'), exe)
    if (found) return found
    try {
      const { stdout } = await run(process.platform === 'win32' ? 'where' : 'which', ['piper'], { timeout: 3000, encoding: 'utf8' })
      return stdout.trim().split(/\r?\n/)[0] || null
    } catch {
      return null
    }
  }

  async status(): Promise<SpeechStatus> {
    const s = this.saved
    const voice = this.piperVoice()
    const binary = await this.piperBinary()
    const voiceHere = (v: PiperVoice): boolean => existsSync(this.voicePath(v)) && existsSync(`${this.voicePath(v)}.json`)
    const piperInstalled = binary !== null && voiceHere(voice)
    const provider = this.provider
    const problem = provider === 'piper'
      ? (this.installing ? 'Piper is installing' : piperInstalled ? null : 'Piper is not installed yet')
      : provider === 'azure' && (!s.azure?.apiKey || !s.azure.region) ? 'Azure needs an API key and a region'
      : provider !== 'azure' && !s[provider]?.apiKey ? `${provider === 'openai' ? 'OpenAI' : 'ElevenLabs'} needs an API key`
      : null
    return {
      provider,
      ready: problem === null,
      problem,
      piper: {
        installed: piperInstalled,
        voice,
        voices: (Object.keys(PIPER_VOICES) as PiperVoice[]).map((id) => ({ id, label: PIPER_VOICES[id].label, sizeMB: PIPER_VOICES[id].sizeMB, installed: voiceHere(id) })),
        buildMB: PIPER_BUILDS[`${process.platform}-${process.arch}`]?.sizeMB ?? null,
        installing: this.installing,
        error: this.error,
      },
      elevenlabs: { hasKey: !!s.elevenlabs?.apiKey, voice: s.elevenlabs?.voice ?? DEFAULTS.elevenlabs.voice, model: s.elevenlabs?.model ?? DEFAULTS.elevenlabs.model },
      openai: { hasKey: !!s.openai?.apiKey, voice: s.openai?.voice ?? DEFAULTS.openai.voice, model: s.openai?.model ?? DEFAULTS.openai.model },
      azure: { hasKey: !!s.azure?.apiKey, region: s.azure?.region ?? '', voice: s.azure?.voice ?? DEFAULTS.azure.voice },
    }
  }

  async update(patch: unknown): Promise<SpeechStatus> {
    this.saved = applyPatch(this.saved, patch)
    await this.save()
    return this.status()
  }

  /** Says `text` with the chosen service. Throws with a reason the page can show. */
  async synthesize(text: string): Promise<Audio> {
    const t = text.trim().slice(0, MAX_TEXT)
    if (!t) throw new Error('nothing to say')
    const provider = this.provider
    if (provider === 'piper') return this.piper(t)
    const req = cloudRequest(provider, this.saved, t)
    if (!req) throw new Error((await this.status()).problem ?? `${provider} is not set up`)
    const res = await this.fetcher(req.url, { ...req.init, signal: AbortSignal.timeout(SYNTH_MS) })
    if (!res.ok) throw new Error(cloudError(provider, res.status, await res.text().catch(() => '')))
    return { bytes: Buffer.from(await res.arrayBuffer()), type: res.headers.get('content-type')?.startsWith('audio/') ? res.headers.get('content-type')! : req.type }
  }

  private async piper(text: string): Promise<Audio> {
    const bin = await this.piperBinary()
    const voice = this.piperVoice()
    if (!bin || !existsSync(this.voicePath(voice))) throw new Error('Piper is not installed yet: install it in Settings → Spoken voice')
    // A voice downloaded before its settings were made readable for this program.
    const cfgPath = `${this.voicePath(voice)}.json`
    const fixed = compatibleConfig(await readFile(cfgPath).catch(() => Buffer.alloc(0)))
    if (fixed) await writeFile(cfgPath, fixed)
    const out = path.join(os.tmpdir(), `tring-speech-${randomUUID()}.wav`)
    try {
      await new Promise<void>((resolve, reject) => {
        const proc = spawn(bin, ['--model', this.voicePath(voice), '--output_file', out], {
          cwd: path.dirname(bin), stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true,
        })
        let log = ''
        proc.stderr?.on('data', (c: Buffer) => { log = (log + c.toString()).slice(-1000) })
        const timer = setTimeout(() => proc.kill(), SYNTH_MS)
        proc.on('error', (err) => { clearTimeout(timer); reject(err) })
        proc.on('exit', (code) => {
          clearTimeout(timer)
          if (code === 0) resolve()
          else reject(new Error(`Piper stopped (${code}): ${log.trim().split(/\r?\n/).slice(-1)[0] ?? ''}`))
        })
        proc.stdin?.end(`${text.replace(/\s*\n\s*/g, ' ')}\n`)
      })
      return { bytes: await readFile(out), type: 'audio/wav' }
    } finally {
      await rm(out, { force: true })
    }
  }

  /** Starts installing Piper and `voice` in the background; status() reports progress. False if one is running. */
  install(voice?: PiperVoice): boolean {
    if (this.installing) return false
    this.error = null
    this.installing = { step: 'starting', doneMB: 0, totalMB: 0 }
    void this.doInstall(voice ?? this.piperVoice()).catch((err: Error) => {
      this.error = err.message
    }).finally(() => {
      this.installing = null
    })
    return true
  }

  private async doInstall(voice: PiperVoice): Promise<void> {
    const tmp = path.join(this.dir, 'tmp')
    await mkdir(tmp, { recursive: true })
    if (!(await this.piperBinary())) {
      const build = PIPER_BUILDS[`${process.platform}-${process.arch}`]
      if (!build) throw new Error('Piper has no build for this machine; install it yourself (pipx install piper-tts) and tring will find it on PATH')
      const file = path.join(tmp, build.file)
      await this.download(PIPER_RELEASE + build.file, file, 'Downloading Piper', build.sha256)
      const bin = path.join(this.dir, 'bin')
      await rm(bin, { recursive: true, force: true })
      await mkdir(bin, { recursive: true })
      this.installing = { step: 'Unpacking Piper', doneMB: 0, totalMB: 0 }
      await extract(file, bin)
      await rm(file, { force: true })
      if (!(await this.piperBinary())) throw new Error('piper was not in the download')
    }
    const target = this.voicePath(voice)
    if (!existsSync(target) || !existsSync(`${target}.json`)) {
      const v = PIPER_VOICES[voice]
      const hashes = await voiceHashes(this.fetcher, v.path)
      await mkdir(path.dirname(target), { recursive: true })
      const config = await this.fetcher(VOICE_URL(`${v.path}/${voice}.onnx.json`), { headers: { 'user-agent': 'tring' } })
      if (!config.ok) throw new Error(`Downloading the voice's settings failed: HTTP ${config.status}`)
      const json = Buffer.from(await config.arrayBuffer())
      if (gitBlobSha1(json) !== hashes.json) throw new Error('the voice settings did not match their published hash, so they were not used')
      await this.download(VOICE_URL(`${v.path}/${voice}.onnx`), `${target}.part`, `Downloading the ${v.label} voice`, hashes.onnx)
      await writeFile(`${target}.json`, compatibleConfig(json) ?? json)
      await rename(`${target}.part`, target)
    }
    this.saved.piper = { voice }
    await this.save()
  }

  private async download(url: string, file: string, step: string, sha256: string | null): Promise<void> {
    if (!sha256) throw new Error(`${step}: there is no checksum to check it against, so it was not downloaded`)
    const res = await this.fetcher(url, { redirect: 'follow', headers: { 'user-agent': 'tring' } })
    if (!res.ok || !res.body) throw new Error(`${step} failed: HTTP ${res.status}`)
    const total = Number(res.headers.get('content-length') ?? 0)
    this.installing = { step, doneMB: 0, totalMB: Math.round(total / 2 ** 20) }
    const hash = createHash('sha256')
    let done = 0
    const body = Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0])
    body.on('data', (c: Buffer) => {
      hash.update(c)
      done += c.length
      if (this.installing) this.installing.doneMB = Math.round(done / 2 ** 20)
    })
    await pipeline(body, createWriteStream(file))
    if (hash.digest('hex') !== sha256) {
      await rm(file, { force: true })
      throw new Error(`${step}: the download did not match its checksum, so it was not used`)
    }
  }
}

/**
 * A voice's settings, readable by the Piper program tring installs. Voices
 * updated for the newer Piper list some sounds as two letters ("aɪ"), which
 * the older program refuses ("Phonemes must be one codepoint"); it never
 * produces those, so they are left out. Null when nothing needed changing.
 */
export function compatibleConfig(json: Buffer): Buffer | null {
  let cfg: { phoneme_id_map?: Record<string, number[]> }
  try { cfg = JSON.parse(json.toString('utf8')) as typeof cfg } catch { return null }
  const map = cfg.phoneme_id_map
  if (!map) return null
  const multi = Object.keys(map).filter((k) => [...k].length !== 1)
  if (!multi.length) return null
  for (const k of multi) delete map[k]
  return Buffer.from(JSON.stringify(cfg, null, 2) + '\n', 'utf8')
}

/** Git's hash of a file, which is what Hugging Face lists for a file too small for LFS. */
export function gitBlobSha1(content: Buffer): string {
  return createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex')
}

/** A voice's model hash (LFS SHA-256) and its settings file's git hash, as Hugging Face lists them. */
async function voiceHashes(fetcher: Fetch, dir: string): Promise<{ onnx: string | null; json: string | null }> {
  const res = await fetcher(VOICE_TREE + dir, { headers: { 'user-agent': 'tring' } })
  if (!res.ok) throw new Error(`cannot list the voice's files: HTTP ${res.status}`)
  const tree = (await res.json()) as Array<{ path: string; oid?: string; lfs?: { oid?: string } }>
  return {
    onnx: tree.find((f) => f.path.endsWith('.onnx'))?.lfs?.oid ?? null,
    json: tree.find((f) => f.path.endsWith('.onnx.json'))?.oid ?? null,
  }
}

async function findFile(dir: string, name: string): Promise<string | null> {
  let entries
  try { entries = await readdir(dir, { withFileTypes: true }) } catch { return null }
  for (const e of entries) if (e.isFile() && e.name.toLowerCase() === name.toLowerCase()) return path.join(dir, e.name)
  for (const e of entries) {
    if (!e.isDirectory()) continue
    const found = await findFile(path.join(dir, e.name), name)
    if (found) return found
  }
  return null
}

async function extract(archive: string, into: string): Promise<void> {
  const tar = process.platform === 'win32' ? path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar'
  const args = archive.endsWith('.tar.gz') ? ['-xzf', archive, '-C', into] : ['-xf', archive, '-C', into]
  await run(tar, args, { timeout: 300_000 })
}
