/**
 * Which `.domino` file, if any, a launch command line asks us to open.
 *
 * Windows and Linux hand a double-clicked file to the running app as plain
 * launch arguments: the executable, then the path — quoted by the shell when
 * it contains spaces, and Electron can leave those quotes in `argv`. Flags
 * (`--no-sandbox`), the app directory and foreign files can sit alongside it.
 * We take the first `.domino` argument after the executable and ignore the
 * rest, so a relaunch with no file stays a plain "focus the window".
 */

const DOMINO_EXT = /\.domino$/i

/** Drop one pair of surrounding quotes, if Electron kept them. */
function unquote(arg: string): string {
  if (arg.length < 2) return arg
  const quote = arg[0]
  if ((quote === '"' || quote === "'") && arg[arg.length - 1] === quote) {
    return arg.slice(1, -1)
  }
  return arg
}

/**
 * The first `.domino` path in a process argv (`argv[0]` is the executable),
 * unquoted, or `null` when no file is named. The path is returned untouched —
 * non-ASCII characters and spaces included — because the OS gave it to us.
 *
 * `isFile` (supplied by the caller — see main.ts) decides which matches are
 * real files: a folder named `deck.domino` or a path that no longer exists
 * fails the check and is skipped exactly like a foreign argument, so the
 * scan can still find a genuine file further along the command line. The
 * helper itself stays pure and cheap: it never touches the filesystem.
 */
export function dominoFileFromArgv(
  argv: readonly string[],
  isFile: (path: string) => boolean = () => true
): string | null {
  for (const raw of argv.slice(1)) {
    const arg = unquote(raw)
    if (arg && DOMINO_EXT.test(arg) && isFile(arg)) return arg
  }
  return null
}
