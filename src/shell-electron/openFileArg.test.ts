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

  // The filesystem check is injected (main.ts supplies statSync-backed
  // isExistingFile); here the answer is faked, so the scan stays pure.
  describe('with a filesystem check', () => {
    /** Answers true only for the paths in `real`. */
    const realOnly =
      (real: readonly string[]) =>
      (path: string): boolean =>
        real.includes(path)

    it('ignores a folder named like a file exactly like a foreign argument', () => {
      const dir = '/home/luna/deck.domino'
      expect(dominoFileFromArgv([LINUX_EXE, dir], realOnly([]))).toBeNull()
      expect(dominoFileFromArgv([LINUX_EXE, '--flag', dir], realOnly([]))).toBeNull()
    })

    it('still finds a real file after a folder or a vanished path', () => {
      const dir = '/home/luna/deck.domino'
      const gone = '/home/luna/old.domino'
      const file = '/home/luna/real.domino'
      expect(dominoFileFromArgv([LINUX_EXE, dir, gone, file], realOnly([file]))).toBe(file)
    })

    it('checks the unquoted path, once per candidate', () => {
      const file = '/home/luna/내 문서/deck.domino'
      const seen: string[] = []
      const spy = (path: string): boolean => {
        seen.push(path)
        return true
      }
      expect(dominoFileFromArgv([LINUX_EXE, `"${file}"`], spy)).toBe(file)
      expect(seen).toEqual([file])
    })

    it('without a check behaves as before: the first .domino argument wins', () => {
      const dir = '/home/luna/deck.domino'
      const file = '/home/luna/real.domino'
      expect(dominoFileFromArgv([LINUX_EXE, dir, file])).toBe(dir)
    })
  })
})
