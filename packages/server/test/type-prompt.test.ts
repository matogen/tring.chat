import { describe, it, expect } from 'vitest'
import { hasImagePath, IMAGE_SETTLE_MS, pasteSettleMs, resumeNotFound, submitPrompt, unconfirmed, PASTE_SETTLE_MS } from '../src/type-prompt.ts'

/** A terminal that records what is written, and a clock that only moves when slept on. */
function tile(takesEnter: (enters: number, at: number) => boolean) {
  const wrote: string[] = []
  const sleeps: number[] = []
  let enters = 0
  let submitted = false
  let now = 0
  return {
    wrote, sleeps,
    target: { write(d: string) { wrote.push(d); if (d === '\r') { enters++; if (takesEnter(enters, now)) submitted = true } } },
    submitted: () => submitted,
    timing: { confirmMs: 500, maxConfirmMs: 2000, tries: 3, sleep: async (ms: number) => { sleeps.push(ms); now += ms } },
  }
}

describe('submitting a prompt typed into a Claude tile', () => {
  it('pastes, then presses Enter once when the submit shows', async () => {
    const t = tile(() => true)
    expect(await submitPrompt(t.target, 'run the tests', t.submitted, t.timing)).toMatchObject({ submitted: true, enters: 1 })
    expect(t.wrote).toEqual(['\x1b[200~run the tests\x1b[201~', '\r'])
  })

  it('presses Enter again when the first was lost in a long paste (CYPHERVIEW/4)', async () => {
    const t = tile((n) => n === 2)
    const long = Array.from({ length: 80 }, (_, i) => `line ${i} of a long multi-line prompt`).join('\n')
    expect(await submitPrompt(t.target, long, t.submitted, t.timing)).toMatchObject({ submitted: true, enters: 2 })
    expect(t.wrote.filter((w) => w === '\r')).toHaveLength(2)
  })

  it('says so when no submit shows after every try, without pressing Enter for ever', async () => {
    const t = tile(() => false)
    expect(await submitPrompt(t.target, 'hello', t.submitted, t.timing)).toMatchObject({ submitted: false, enters: 3 })
    expect(t.wrote.filter((w) => w === '\r')).toHaveLength(3)
  })

  it('backs off between Enters: each waits twice as long as the last, up to the cap', async () => {
    const t = tile(() => false)
    const r = await submitPrompt(t.target, 'hello', t.submitted, { ...t.timing, tries: 4 })
    // 500, 1000, 2000, 2000 ms of 100 ms polls after the four Enters.
    expect(r.waitedMs).toBe(5500)
    expect(unconfirmed(r)).toMatch(/after 4 Enters over 6s/)
  })

  it('submits a first prompt that names an image, whose paste Claude Code turns into [Image #1] (GENERAL/4)', async () => {
    // The Enters that land while Claude Code is still reading the image in are lost; one after that is taken.
    let pastedAt = -1
    const t = tile((_, at) => at - pastedAt >= 2500)
    const prompt = 'Look at C:\\Users\\me\\.config\\tring\\uploads\\1b1ecb6f65cf9268.png and fix the layout.\n' +
      Array.from({ length: 12 }, (_, i) => `- point ${i}`).join('\n')
    const write = t.target.write
    t.target.write = (d: string) => { if (d.startsWith('\x1b[200~')) pastedAt = 0; write(d) }
    const r = await submitPrompt(t.target, prompt, t.submitted, t.timing)
    expect(r.submitted).toBe(true)
    // The paste is given the image's settle before the first Enter.
    expect(t.sleeps[0]).toBe(pasteSettleMs(prompt.length, true))
    expect(t.wrote[0]).toBe(`\x1b[200~${prompt}\x1b[201~`)
  })

  it('gives a long paste longer to land before its Enter, and one naming an image longer still', () => {
    expect(pasteSettleMs(5)).toBe(PASTE_SETTLE_MS)
    expect(pasteSettleMs(4000)).toBe(PASTE_SETTLE_MS + 200)
    expect(pasteSettleMs(1_000_000)).toBe(PASTE_SETTLE_MS + 1500)
    expect(pasteSettleMs(5, true)).toBe(PASTE_SETTLE_MS + IMAGE_SETTLE_MS)
  })

  it('knows a prompt that names an image file', () => {
    expect(hasImagePath('see C:\\tmp\\shot.png')).toBe(true)
    expect(hasImagePath('the screenshot at /home/me/a b/screen.JPEG, then fix it')).toBe(true)
    expect(hasImagePath('"/tmp/x.webp"')).toBe(true)
    expect(hasImagePath('rename png.ts and fix image.pngs')).toBe(false)
    expect(hasImagePath('run the tests')).toBe(false)
  })

})

describe('resumeNotFound: claude --resume found no conversation', () => {
  const id = '4829d509-83c4-4775-a266-f94c990d0e69'

  it('is Claude Code\'s message naming the conversation, then the shell\'s prompt', () => {
    expect(resumeNotFound(`PS C:\\repo> claude --resume ${id}\r\nNo conversation found with session ID: ${id}\r\nPS C:\\repo>`, id)).toBe(true)
    expect(resumeNotFound(`me@box:~/repo$ claude --resume ${id}\nNo conversation found with session ID: ${id}\nme@box:~/repo$ `, id)).toBe(true)
    // Spaces drawn as cursor moves leave none once escapes are stripped.
    expect(resumeNotFound(`Noconversationfoundwithsession ID:${id}\nPS C:\\repo>`, id)).toBe(true)
  })

  it('is not a resumed conversation redrawing history that holds the words, before its hook', () => {
    const history = [
      `> claude --resume ${id} said: No conversation found with session ID: ${id}`,
      '  So the tile was left at a bare shell. Let me fix that.',
      '╭───────────────────────────────╮', '│ >                             │', '╰───────────────────────────────╯',
    ].join('\n')
    expect(resumeNotFound(history, id)).toBe(false)
    expect(resumeNotFound('No conversation found', id)).toBe(false)
  })

  it('is not the message for another conversation, nor one the prompt has not followed yet', () => {
    expect(resumeNotFound('No conversation found with session ID: 0f8e2a6c-1b2d-4c3e-9f4a-5b6c7d8e9f0a\nPS C:\\repo>', id)).toBe(false)
    expect(resumeNotFound(`No conversation found with session ID: ${id}\n`, id)).toBe(false)
  })
})
