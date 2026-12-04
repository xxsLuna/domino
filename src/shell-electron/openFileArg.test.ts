import { describe, expect, it } from 'vitest'
import { dominoFileFromArgv } from './openFileArg'

const WIN_EXE = 'C:\\Program Files\\Domino UI\\Domino UI.exe'
const LINUX_EXE = '/opt/domino-ui/domino-ui'

describe('dominoFileFromArgv', () => {
  it('finds a Windows launch file whose path has spaces', () => {
    const file = 'C:\\Users\\Luna\\My Decks\\Quarterly review.domino'
    expect(dominoFileFromArgv([WIN_EXE, file])).toBe(file)
  })

  it('unwraps a double-quoted Windows path', () => {
    const file = 'C:\\Users\\Luna\\My Decks\\Quarterly review.domino'
    expect(dominoFileFromArgv([WIN_EXE, `"${file}"`])).toBe(file)
  })

  it('unwraps a quoted Linux path with non-ASCII characters', () => {
    const file = '/home/luna/내 문서/분기 보고.domino'
    expect(dominoFileFromArgv([LINUX_EXE, `"${file}"`])).toBe(file)
    expect(dominoFileFromArgv([LINUX_EXE, `'${file}'`])).toBe(file)
    expect(dominoFileFromArgv([LINUX_EXE, file])).toBe(file)
  })

  it('ignores flags, the working directory and non-domino files', () => {
    expect(
      dominoFileFromArgv([WIN_EXE, '--no-sandbox', '.', 'C:\\Users\\Luna\\notes.txt'])
    ).toBeNull()
  })

  it('opens the first file when the command line names more than one', () => {
    const first = '/home/luna/one.domino'
    const second = '/home/luna/two.domino'
    expect(dominoFileFromArgv([LINUX_EXE, first, second])).toBe(first)
  })

  it('returns null for a relaunch with no file so the window only focuses', () => {
    expect(dominoFileFromArgv([WIN_EXE])).toBeNull()
    expect(dominoFileFromArgv([WIN_EXE, '--hidden'])).toBeNull()
    expect(dominoFileFromArgv([])).toBeNull()
  })

  it('never mistakes the executable itself for the file', () => {
    expect(dominoFileFromArgv(['C:\\Apps\\deck.domino'])).toBeNull()
    expect(dominoFileFromArgv([])).toBeNull()
  })

  it('accepts the extension in any case', () => {
    expect(dominoFileFromArgv([LINUX_EXE, '/home/luna/DECK.DOMINO'])).toBe('/home/luna/DECK.DOMINO')
    expect(dominoFileFromArgv([LINUX_EXE, '/home/luna/Deck.Domino'])).toBe('/home/luna/Deck.Domino')
  })

  it('skips empty and quote-only arguments', () => {
    expect(dominoFileFromArgv([LINUX_EXE, '', '""', "''"])).toBeNull()
  })
})
