import { api, apiPost, DAEMON, TOKEN } from './ws-client.ts'
import { playAudio, unlockAudio } from './call/player.ts'

/**
 * "Spoken voice" in Settings: the voice a call speaks with. Piper on the tring
 * machine is the default (free, nothing leaves it, installed from here); or
 * ElevenLabs, OpenAI or Azure with the user's own API key. A key goes in and
 * is never shown again: the daemon only says whether it has one.
 */

type Provider = 'piper' | 'elevenlabs' | 'openai' | 'azure'

interface Status {
  provider: Provider
  ready: boolean
  problem: string | null
  piper: {
    installed: boolean
    voice: string
    voices: Array<{ id: string; label: string; sizeMB: number; installed: boolean }>
    buildMB: number | null
    installing: { step: string; doneMB: number; totalMB: number } | null
    error: string | null
  }
  elevenlabs: { hasKey: boolean; voice: string; model: string }
  openai: { hasKey: boolean; voice: string; model: string }
  azure: { hasKey: boolean; region: string; voice: string }
}

const LABELS: Record<Provider, string> = {
  piper: 'Piper: on this PC, free, private',
  elevenlabs: 'ElevenLabs: the most human, paid',
  openai: 'OpenAI: very natural, cheap',
  azure: 'Azure: British neural voices, free tier',
}

const OPENAI_VOICES = ['fable', 'alloy', 'ash', 'ballad', 'coral', 'echo', 'nova', 'onyx', 'sage', 'shimmer', 'verse']
const OPENAI_MODELS = ['gpt-4o-mini-tts', 'tts-1-hd', 'tts-1']
const AZURE_VOICES = ['en-GB-SoniaNeural', 'en-GB-RyanNeural', 'en-GB-LibbyNeural', 'en-GB-ThomasNeural', 'en-GB-AbbiNeural', 'en-GB-OliviaNeural', 'en-GB-AlfieNeural']
const ELEVEN_VOICES: Array<[string, string]> = [
  ['JBFqnCBsd6RMkjVDRZzb', 'George (British, warm)'],
  ['Xb7hH8MSUJpSbSDYk0k2', 'Alice (British, clear)'],
  ['onwK4e9ZLuTAKqWW03F9', 'Daniel (British, news)'],
  ['pFZP5JQG7iQjIQuC4Bku', 'Lily (British, soft)'],
]

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag)
  if (cls) e.className = cls
  if (text !== undefined) e.textContent = text
  return e
}

function field(label: string, input: HTMLElement): HTMLLabelElement {
  const f = el('label', 'field')
  f.append(el('span', undefined, label), input)
  return f
}

function select(options: Array<[string, string]>, value: string): HTMLSelectElement {
  const s = el('select')
  // A value set by hand (a custom voice ID) stays choosable.
  if (value && !options.some(([v]) => v === value)) options = [[value, value], ...options]
  for (const [v, text] of options) {
    const o = el('option', undefined, text)
    o.value = v
    s.append(o)
  }
  s.value = value
  return s
}

function keyInput(hasKey: boolean): HTMLInputElement {
  const i = el('input')
  i.type = 'password'
  i.autocomplete = 'off'
  i.spellcheck = false
  i.placeholder = hasKey ? 'saved: leave blank to keep it' : 'paste your API key'
  return i
}

/** Plays a sentence in the saved voice, as a call would. */
async function test(state: HTMLElement): Promise<void> {
  unlockAudio()
  state.textContent = 'Speaking…'
  try {
    const res = await fetch(`${DAEMON}/api/speech/say`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(TOKEN ? { authorization: `Bearer ${TOKEN}` } : {}) },
      body: JSON.stringify({ text: 'Hello. This is how tring sounds on a call. TENDERs wants to run git push. Allow or deny?' }),
    })
    if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${res.status}`)
    await playAudio(await res.arrayBuffer())
    state.textContent = ''
  } catch (err) {
    state.textContent = `Could not speak: ${(err as Error).message}`
  }
}

export function speechSection(): HTMLElement {
  const box = el('div', 'notify speech-settings')
  const state = el('p', 'hint notify-state')
  const body = el('div', 'notify-body')
  box.append(el('div', 'notify-title', 'Spoken voice'), state, body)
  let poll: ReturnType<typeof setInterval> | null = null

  const save = (patch: unknown, after?: () => void): void => {
    void apiPost<Status>('/api/speech/settings', patch).then((st) => { paint(st); after?.() }, (err: Error) => {
      state.textContent = `Could not save: ${err.message}`
    })
  }

  const paint = (st: Status): void => {
    if (poll && !box.isConnected) { clearInterval(poll); poll = null; return }
    body.replaceChildren()
    state.textContent = st.ready
      ? `Calls speak with ${LABELS[st.provider].split(':')[0]}.`
      : `${st.problem}: until then calls use the device's own voice.`

    const provider = select((Object.keys(LABELS) as Provider[]).map((p) => [p, LABELS[p]]), st.provider)
    provider.onchange = () => save({ provider: provider.value })
    body.append(field('Service', provider))

    const testBtn = el('button', 'btn', 'Test the voice')
    testBtn.type = 'button'
    testBtn.disabled = !st.ready
    testBtn.onclick = () => { void test(state) }

    if (st.provider === 'piper') {
      const p = st.piper
      const voice = select(p.voices.map((v) => [v.id, `${v.label}${v.installed ? '' : ` (${v.sizeMB} MB)`}`]), p.voice)
      body.append(field('Voice', voice))
      if (p.installing) {
        state.textContent = `Installing Piper: ${p.installing.step}${p.installing.totalMB ? `: ${p.installing.doneMB} of ${p.installing.totalMB} MB` : '…'}`
        const bar = el('div', 'meter')
        const fill = el('i')
        fill.style.width = p.installing.totalMB ? `${Math.min(100, (p.installing.doneMB / p.installing.totalMB) * 100)}%` : '5%'
        bar.append(fill)
        body.append(bar)
        poll ??= setInterval(() => { void api<Status>('/api/speech').then(paint) }, 1000)
        return
      }
      if (poll) { clearInterval(poll); poll = null }
      const chosen = (): { installed: boolean; sizeMB: number } => p.voices.find((v) => v.id === voice.value) ?? { installed: false, sizeMB: 0 }
      const install = el('button', 'btn primary')
      install.type = 'button'
      const label = (): void => {
        const c = chosen()
        const mb = c.sizeMB + (p.installed || p.buildMB === null ? 0 : p.buildMB)
        install.hidden = c.installed && p.installed
        install.textContent = p.installed || c.installed ? `Download this voice (${c.sizeMB} MB)` : `Install Piper and this voice (about ${mb} MB)`
      }
      voice.onchange = () => {
        label()
        if (chosen().installed) save({ piper: { voice: voice.value } })
      }
      install.onclick = () => {
        install.disabled = true
        void apiPost('/api/speech/install', { voice: voice.value }).then(
          () => api<Status>('/api/speech').then(paint),
          (err: Error) => { state.textContent = `Could not start the install: ${err.message}`; install.disabled = false },
        )
      }
      label()
      body.append(install, testBtn,
        el('p', 'hint', 'Runs on the tring machine: free, and the words never leave it. Downloads are checked against their checksums.'))
      if (p.error) body.append(el('p', 'hint voice-error', `Last install failed: ${p.error}`))
      return
    }

    const key = keyInput(st[st.provider].hasKey)
    body.append(field('API key', key))
    let fields: () => Record<string, string>
    if (st.provider === 'elevenlabs') {
      const voice = select(ELEVEN_VOICES, st.elevenlabs.voice)
      const custom = el('input')
      custom.placeholder = 'or paste a voice ID from your ElevenLabs library'
      body.append(field('Voice', voice), field('Other voice', custom))
      fields = () => ({ voice: custom.value.trim() || voice.value })
    } else if (st.provider === 'openai') {
      const voice = select(OPENAI_VOICES.map((v) => [v, v === 'fable' ? 'fable (British)' : v]), st.openai.voice)
      const model = select(OPENAI_MODELS.map((m) => [m, m === 'gpt-4o-mini-tts' ? 'gpt-4o-mini-tts (asked for a British accent)' : m]), st.openai.model)
      body.append(field('Voice', voice), field('Model', model))
      fields = () => ({ voice: voice.value, model: model.value })
    } else {
      const region = el('input')
      region.value = st.azure.region
      region.placeholder = 'e.g. uksouth or westeurope: your Speech resource\'s region'
      const voice = select(AZURE_VOICES.map((v) => [v, v.replace(/^en-GB-|Neural$/g, '')]), st.azure.voice)
      body.append(field('Region', region), field('Voice', voice))
      fields = () => ({ region: region.value.trim(), voice: voice.value })
    }
    const saveBtn = el('button', 'btn primary', 'Save')
    saveBtn.type = 'button'
    saveBtn.onclick = () => save({ [st.provider]: { apiKey: key.value.trim(), ...fields() } }, () => { state.textContent += ' Saved.' })
    const row = el('div', 'speech-buttons')
    row.append(saveBtn, testBtn)
    if (st[st.provider].hasKey) {
      const forget = el('button', 'btn', 'Remove the key')
      forget.type = 'button'
      forget.onclick = () => save({ [st.provider]: { apiKey: null } })
      row.append(forget)
    }
    body.append(row, el('p', 'hint', 'The key stays on the tring machine and is never shown again. The words of each call go to this service.'))
  }

  void api<Status>('/api/speech').then(paint, (err: Error) => {
    state.textContent = `Spoken voices are not available: ${err.message}`
  })
  return box
}
