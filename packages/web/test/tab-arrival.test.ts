import { describe, it, expect } from 'vitest'
import type { ProjectInfo } from '@tring/shared/protocol'
import { arrivedTabs } from '../src/workflow-view.ts'

const p = (id: string): ProjectInfo => ({ id, name: id, root: '/', sessions: [] })

describe('a tab that has just opened', () => {
  it('is any project the last state did not have, such as a ticket\'s tab', () => {
    expect(arrivedTabs(new Set(['general', 'cv']), [p('general'), p('cv'), p('chv-2864')])).toEqual(['chv-2864'])
    expect(arrivedTabs(new Set(['general']), [p('general')])).toEqual([])
  })

  it('is none on the first state after loading, which is every tab rather than new ones', () => {
    expect(arrivedTabs(null, [p('general'), p('chv-2864')])).toEqual([])
  })
})
