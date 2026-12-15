import { filterMentions, insertMention, mentionAt, type MentionOption } from './mention-model.ts'
import { el } from './dom.ts'

/**
 * An @mention dropdown under a comment box. Typing "@" lists `options()`,
 * filtered as you type; Up and Down move, Enter, Tab or a click inserts the
 * mention, Escape closes the list. Its keydown runs before the box's own, so
 * Enter picks a mention instead of sending while the list is open.
 */
export class MentionBox {
  readonly list = el('div', 'so-mention-list')
  private shown: MentionOption[] = []
  private index = 0

  constructor(private readonly box: HTMLTextAreaElement, private readonly options: () => MentionOption[]) {
    this.list.hidden = true
    this.list.setAttribute('role', 'listbox')
    box.setAttribute('aria-autocomplete', 'list')
    box.addEventListener('input', () => { this.index = 0; this.refresh() })
    box.addEventListener('click', () => this.refresh())
    box.addEventListener('blur', () => this.close())
    box.addEventListener('keydown', (e) => this.key(e), { capture: true })
    // A press on a row would blur the box (and close the list) before its click.
    this.list.addEventListener('mousedown', (e) => e.preventDefault())
  }

  get open(): boolean {
    return !this.list.hidden
  }

  close(): void {
    this.list.hidden = true
    this.shown = []
  }

  private refresh(): void {
    const at = this.box.selectionStart === this.box.selectionEnd ? mentionAt(this.box.value, this.box.selectionStart ?? 0) : null
    this.shown = at ? filterMentions(this.options(), at.query) : []
    if (!this.shown.length) { this.close(); return }
    this.index = Math.min(this.index, this.shown.length - 1)
    this.paint()
  }

  private paint(): void {
    this.list.hidden = false
    this.list.replaceChildren(...this.shown.map((o, i) => {
      const row = el('div', `so-mention-row${i === this.index ? ' on' : ''}`)
      row.setAttribute('role', 'option')
      row.setAttribute('aria-selected', String(i === this.index))
      row.append(el('b', undefined, `@${o.handle}`), el('span', 'so-meta', o.detail))
      row.onclick = () => this.pick(o)
      return row
    }))
  }

  private key(e: KeyboardEvent): void {
    if (!this.open) return
    const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0
    if (step) {
      this.index = (this.index + step + this.shown.length) % this.shown.length
      this.paint()
    } else if ((e.key === 'Enter' || e.key === 'Tab') && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) {
      this.pick(this.shown[this.index]!)
    } else if (e.key === 'Escape') {
      this.close()
    } else {
      return
    }
    e.preventDefault()
    e.stopImmediatePropagation()
  }

  private pick(o: MentionOption): void {
    const r = insertMention(this.box.value, this.box.selectionStart ?? this.box.value.length, o.handle)
    this.box.value = r.text
    this.box.setSelectionRange(r.caret, r.caret)
    this.index = 0
    this.close()
    this.box.focus()
  }
}
