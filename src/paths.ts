/**
 * Where this run is allowed to write things that are not the checkout.
 *
 * `os.tmpdir()` is `/tmp` almost everywhere, and on a run it is the path that
 * bites: a self-hosted runner with a read-only `/tmp`, a container whose `/tmp`
 * is a small tmpfs, or a sandbox that only permits `$RUNNER_TEMP`. GitHub creates
 * `RUNNER_TEMP` for exactly this — a scratch directory that is emptied after the
 * job — so it is the answer whenever it exists.
 *
 * Nothing here touches OpenCode's own directories (`~/.local/share/opencode`,
 * `~/.cache/opencode`): those are derived from XDG variables and exist by the
 * time the CLI runs, and moving them would make two runs on the same machine
 * fight over a database lock.
 */
export function workRoot(): string {
  const candidate = process.env.OPENCODE_TMP_DIR ?? process.env.RUNNER_TEMP
  if (candidate) return candidate
  // `os.tmpdir()` already honours TMPDIR and falls back to /tmp.
  return process.env.TMPDIR ?? "/tmp"
}

/**
 * The environment a run needs beyond what the workflow already set.
 *
 * These are about being unattended: no pager, no editor, no prompt, and no
 * colour codes in a log that is read as plain text.
 */
export function unattendedEnv(): Record<string, string> {
  return {
    // Git: a credential prompt would wait on a terminal that does not exist.
    GIT_TERMINAL_PROMPT: "0",
    GIT_EDITOR: "true",
    GIT_PAGER: "cat",
    GIT_ASKPASS: "true",
    // Pagers that would otherwise capture stdout.
    PAGER: "cat",
    GIT_CONFIG_PARAMETERS: "'core.pager=cat'",
    // CI mode for tools that behave differently when they think a human is
    // watching: npm, pytest, cargo and friends.
    CI: "true",
    // OpenCode itself: no update check, no share prompt, no telemetry.
    OPENCODE_CLI_SILENT: "1",
    NO_COLOR: "1",
    TERM: "dumb",
  }
}
