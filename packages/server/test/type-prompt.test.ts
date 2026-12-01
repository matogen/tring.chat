import { describe, it, expect } from 'vitest'
import { pasteSettleMs, submitPrompt, PASTE_SETTLE_MS } from '../src/type-prompt.ts'

/** A terminal that records what is written, and a clock that only moves when slept on. */
function tile(takesEnter: (enters: number) => boolean) {
  const wrote: string[] = []
  let enters = 0
  let submitted = false
  let slept = 0
  return {
    wrote, get slept() { return slept },
    target: { write(d: string) { wrote.push(d); if (d === '\r') { enters++; if (takesEnter(enters)) submitted = true } } },
    submitted: () => submitted,
    timing: { confirmMs: 500, tries: 3, sleep: async (ms: number) => { slept += ms } },
  }
}

describe('submitting a prompt typed into a Claude tile', () => {
  it('pastes, then presses Enter once when the submit shows', async () => {
    const t = tile(() => true)
    expect(await submitPrompt(t.target, 'run the tests', t.submitted, t.timing)).toBe(true)
    expect(t.wrote).toEqual(['\x1b[200~run the tests\x1b[201~', '\r'])
  })

  it('presses Enter again when the first was lost in a long paste (CYPHERVIEW/4)', async () => {
    const t = tile((n) => n === 2)
    const long = Array.from({ length: 80 }, (_, i) => `line ${i} of a long multi-line prompt`).join('\n')
    expect(await submitPrompt(t.target, long, t.submitted, t.timing)).toBe(true)
    expect(t.wrote.filter((w) => w === '\r')).toHaveLength(2)
  })

  it('says so when no submit shows after every try, without pressing Enter for ever', async () => {
    const t = tile(() => false)
    expect(await submitPrompt(t.target, 'hello', t.submitted, t.timing)).toBe(false)
    expect(t.wrote.filter((w) => w === '\r')).toHaveLength(3)
  })

  it('gives a long paste longer to land before its Enter', () => {
    expect(pasteSettleMs(5)).toBe(PASTE_SETTLE_MS)
    expect(pasteSettleMs(4000)).toBe(PASTE_SETTLE_MS + 200)
    expect(pasteSettleMs(1_000_000)).toBe(PASTE_SETTLE_MS + 1500)
  })
})
