import { describe, expect, it, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isExistingFile } from './existingFile'

// The seam is one statSync, so the test points it at real temporary paths.
let root = ''

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'domino-existing-'))
  mkdirSync(join(root, 'deck.domino')) // a folder named like a file
  writeFileSync(join(root, 'notes.domino'), '<domino/>', 'utf-8')
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('isExistingFile', () => {
  it('accepts a real regular file', () => {
    expect(isExistingFile(join(root, 'notes.domino'))).toBe(true)
  })

  it('rejects a folder named like a file', () => {
    expect(isExistingFile(join(root, 'deck.domino'))).toBe(false)
  })

  it('rejects a missing path without throwing', () => {
    expect(isExistingFile(join(root, 'gone.domino'))).toBe(false)
    expect(isExistingFile('')).toBe(false)
  })
})
