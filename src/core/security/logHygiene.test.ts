/// <reference types="vite/client" /> // import.meta.glob is typed by vite/client, not by this project's node tsconfig types
import * as ts from 'typescript'
import { readFileSync } from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * Log-hygiene pins — a bearer token that reaches logcat is a leaked key
 * (adb, bug reports, log-collection apps all read it), and the phone run
 * proved it happens. The layers that keep it out, pinned here:
 *
 * 1. Capacitor's call log (Bridge.callPluginMethod prints the full call
 *    data, so every patched fetch prints its Authorization header) is
 *    gated by CapConfig.isLoggingEnabled(), which follows
 *    `loggingBehavior`: 'debug' (the default) logs on debuggable builds
 *    only — a release APK is not debuggable, so it never prints. The one
 *    foot-gun: 'production' HARDCODES logging on, every build type. Pin:
 *    loggingBehavior must never be 'production'.
 * 2. Our own log calls: no console.* / Log.* argument may name a header
 *    map, an Authorization value, a key or a token. A line may log a
 *    status, a provider name, counts — the text of a secret may not ride
 *    along. Two exemptions, both structural: an argument passed through
 *    redactSecrets(), or a line carrying a `// log-safe:` marker comment.
 * 3. The Android app's one raw Log call must sit behind the same
 *    debuggable gate the rest uses, and the release variant must not be
 *    debuggable (CI additionally checks the packaged APK — see
 *    scripts/assert-apk-not-debuggable.sh, because this file cannot see
 *    what a debug-APK-as-release-asset fallback would smuggle in).
 *
 * A grep-style source test is the runtime test here: the leak was a string
 * in a log call, and a string in a log call is exactly what this catches.
 */

// ---------- 1. the Capacitor config pin ----------

const repoFile = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(`../../../${rel}`, import.meta.url)), 'utf8')

const capConfig = JSON.parse(repoFile('capacitor.config.json')) as Record<string, unknown>

describe('Capacitor logging config', () => {
  it('never forces Capacitor call logs on in release', () => {
    // CapConfig maps 'production' to loggingEnabled = true unconditionally;
    // the default 'debug' (or an explicit 'none') stays behind the
    // debuggable gate. Anything but 'production' passes.
    expect(capConfig.loggingBehavior ?? 'debug').not.toBe('production')
  })

  it('does not force WebView content debugging on', () => {
    // Unset defaults to "debuggable builds only"; forcing true would let a
    // release attach DevTools and read console/network from the device.
    const android = capConfig.android as Record<string, unknown> | undefined
    expect(android?.webContentsDebuggingEnabled ?? false).toBe(false)
  })
})

// ---------- 2. our own log calls ----------

/** Words a log argument may not mention; their VALUES are the secret carriers. */
const SECRET_WORD =
  /\bauthorization\b|\bx-api-key\b|\bheaders?\b|\bapi[-_ ]?key\b|\bapikey\b|\btokens?\b/i

/** The only exemption a source line gets, beside passing through redactSecrets. */
const LOG_SAFE_MARK = /\/\/\s*log-safe:/

/** True when the subtree passes its text through the shape-based redactor. */
function goesThroughRedactor(node: ts.Node): boolean {
  let hit = false
  const visit = (n: ts.Node): void => {
    if (
      ts.isCallExpression(n) &&
      ts.isIdentifier(n.expression) &&
      n.expression.text === 'redactSecrets'
    )
      hit = true
    ts.forEachChild(n, visit)
  }
  visit(node)
  return hit
}

const LOG_METHODS = /^(log|info|warn|error|debug|trace)$/

function offendingConsoleCalls(file: string, source: string): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const lines = source.split('\n')
  const found: string[] = []
  const visit = (n: ts.Node): void => {
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      ts.isIdentifier(n.expression.expression) &&
      n.expression.expression.text === 'console' &&
      LOG_METHODS.test(n.expression.name.text)
    ) {
      for (const arg of n.arguments) {
        const text = arg.getText(sf)
        if (SECRET_WORD.test(text) && !goesThroughRedactor(arg)) {
          const line = sf.getLineAndCharacterOfPosition(arg.getStart(sf)).line + 1
          const marked = LOG_SAFE_MARK.test(lines[line - 1] ?? '') || LOG_SAFE_MARK.test(lines[line - 2] ?? '')
          if (!marked) {
            const where = path.posix.normalize(path.posix.join('src/core/security', file))
            found.push(`${where}:${line}: ${text.slice(0, 90)}`)
          }
        }
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return found
}

describe('web log calls carry no secret-shaped arguments', () => {
  const sources: Record<string, string> = {}
  for (const [file, source] of Object.entries(
    import.meta.glob<string>(['../../**/*.ts', '../../**/*.tsx'], {
      query: '?raw',
      import: 'default',
      eager: true
    })
  )) {
    // Test files quote provider bodies and header names in assertions; they
    // never ship and never log to a device.
    if (!/\.test\.tsx?$/.test(file)) sources[file] = source
  }

  it('scans a meaningful amount of shipped source', () => {
    // The glob paths must keep resolving from this file's location; if the
    // layout moves, the scan must fail loudly instead of scanning nothing.
    expect(Object.keys(sources).length).toBeGreaterThan(100)
  })

  it('no console call logs an Authorization value, header map, key or token', () => {
    const offenders = Object.entries(sources).flatMap(([file, source]) =>
      offendingConsoleCalls(file, source)
    )
    expect(offenders).toEqual([])
  })
})

// ---------- 3. the Android side ----------

/** The full text of every `Log.v|d|i|w|e(...)` statement (balanced parens). */
function javaLogStatements(source: string): string[] {
  const out: string[] = []
  const re = /\bLog\.[vdiwe]\s*\(/g
  let m: RegExpExecArray | null
  while ((m = re.exec(source))) {
    let i = m.index + m[0].length
    let depth = 1
    while (i < source.length && depth > 0) {
      if (source[i] === '(') depth++
      else if (source[i] === ')') depth--
      i++
    }
    out.push(source.slice(m.index, i))
  }
  return out
}

describe('Android app code keeps secrets out of logcat', () => {
  const javaSources = [
    'MainActivity.java',
    'DominoDocumentPlugin.java',
    'DominoStreamPlugin.java',
    'IncrementalUtf8.java'
  ].map(
    (name) =>
      [`ui/domino/runtime/${name}`, repoFile(`android/app/src/main/java/ui/domino/runtime/${name}`)] as const
  )

  it('no Log call formats a header map, Authorization value, key or token', () => {
    const offenders = javaSources
      .flatMap(([name, src]) =>
        javaLogStatements(src)
          .filter((stmt) => SECRET_WORD.test(stmt) && !LOG_SAFE_MARK.test(stmt))
          .map((stmt) => `${name}: ${stmt.replace(/\s+/g, ' ').slice(0, 120)}`)
      )
      .concat(
        javaSources
          .filter(([, src]) => /\bSystem\.out\b|\.printStackTrace\(/.test(src))
          .map(([name]) => `${name}: stdout/printStackTrace can carry exception data unfiltered`)
      )
    expect(offenders).toEqual([])
  })

  it('the streaming plugin summary line sits behind the debuggable gate', () => {
    // The plugin's raw Log.i bypasses Capacitor's Logger, so it must carry
    // its own FLAG_DEBUGGABLE gate — the same release/debug split the
    // Capacitor call log uses.
    const stream = javaSources.find(([name]) => name.endsWith('DominoStreamPlugin.java'))?.[1] ?? ''
    expect(stream).toMatch(/FLAG_DEBUGGABLE/)
    expect(stream).toMatch(/maskHost\s*\(/)
  })

  it('the release build type is not debuggable', () => {
    const gradle = repoFile('android/app/build.gradle')
    expect(gradle).not.toMatch(/debuggable\s+true/)
    // The manifest must stay silent too — android:debuggable="true" there
    // would mark even release APKs debuggable (run-as, WebView inspection).
    expect(repoFile('android/app/src/main/AndroidManifest.xml')).not.toMatch(/android:debuggable/)
  })
})
