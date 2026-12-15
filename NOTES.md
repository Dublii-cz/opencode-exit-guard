# Notes for whoever changes this (people or agents)

What it does and how to set it up is in `README.md`. This file is about working on the code.

| File | What |
|---|---|
| `lib.ts` | All the logic. No OpenCode imports, so it can be tested on its own |
| `index.ts` | Connects `lib.ts` to OpenCode: hooks, permission question, thinking stream |
| `test/lib.test.ts` | Unit tests (`bun test`). GitHub runs them on Linux, Windows and macOS |
| `test/opencode.ts` | The real OpenCode against a fake model (`bun run test:opencode`). Run one: `bun test/opencode.ts "slow"` |

Run both before a commit. After an OpenCode update, run the second one first: it shows whether the events
still look the same.

## Traps

- **Never change the command.** OpenCode checks permission rules against it, so a wrapper like `timeout 60 ...`
  makes rules such as `rm *` stop matching. Change `input.timeout` instead.
- **Never replace `e.error`.** OpenCode re-throws it, and a plain `Error` crashes the tool call. Add to its message.
- **Do not cap the timeout in the `shell.create.before` hook.** It cannot tell a background job from a
  foreground one, and OpenCode *stops* a background job when its timeout runs out. The first version did this
  and killed long jobs.
- OpenCode does not stop a foreground command at its timeout. It moves it to the background, so the plugin has
  to stop it.
- **Testing in isolation:** OpenCode finds `~/.opencode` by walking up from the working folder, even with a
  different home folder. Without `OPENCODE_DISABLE_PROJECT_CONFIG=1` an installed copy of the plugin loads too,
  and the test proves nothing.
- A copy in the plugin folder wins over an entry in `opencode.json`, and the entry's options are ignored.
- OpenCode's own wording changes between versions (`(no output, exit code 0)` is new in 2.5). Compare with a run
  without the plugin before blaming the plugin.
- The plugin can be loaded several times in one process, once per project folder.
