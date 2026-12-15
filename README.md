# exit-guard

An [OpenCode](https://opencode.ai) v2 plugin that stops agents from looping on shell commands that are
silent, failing or hanging.

I run a local model (Qwen4-35B-A3B) as a coding agent on my own PC. It kept getting stuck in the same few
ways: a command printed nothing, so it ran it again. A command failed, so it ran it again. A command never
finished, so it waited. This plugin makes each of those cases clear to the model, and steps in when it
repeats itself anyway.

## What it does

| Problem | What the model sees, or what happens |
|---|---|
| A command prints nothing | `(no output, exit code 0)` |
| It is unclear whether a command worked | Every result ends with `[exit code: N]` |
| `curl` prints an error page but exits with 0 | A note that the request failed |
| A command runs for too long | It is stopped after 60 s: `TIMED OUT after 60 s and was stopped. Run long jobs with background: true.` |
| The same command already failed twice | The next run needs your permission, otherwise it is blocked |
| The same background job is started twice | Same: your permission, otherwise it is blocked |
| 3 blocked calls in a row | The session is stopped |
| The model's *thinking* repeats itself | Written to a log. Can also stop the session ([see below](#thinking-loops)) |

Editing a file or running the command successfully resets the failure count, so the normal "run the tests,
fix, run the tests" cycle is not blocked. Background jobs are never stopped by the time limit.

## Install

Clone it into OpenCode's plugin folder and restart OpenCode:

```sh
git clone https://github.com/Dublii-cz/opencode-exit-guard ~/.config/opencode/plugins/exit-guard
```

There is nothing to build and there are no dependencies.

To be asked before a repeated command runs, add this to `permissions` in your `opencode.json`:

```json
{ "action": "doom_loop", "resource": "*", "effect": "ask" }
```

If nobody is there to answer, as in `opencode run`, the command is blocked.

## Settings

The defaults work without any setup. To change them, set environment variables. Or clone the plugin somewhere
*outside* the plugin folder and list it in `opencode.json`:

```json
{
  "plugins": [
    { "package": "/path/to/opencode-exit-guard", "options": { "timeoutSeconds": 120 } }
  ]
}
```

| Option | Environment variable | Default | Meaning |
|---|---|---|---|
| `timeoutSeconds` | `EXIT_GUARD_TIMEOUT_SECONDS` | `60` | Time limit for foreground commands. `0` = off |
| `maxAttempts` | `EXIT_GUARD_MAX_ATTEMPTS` | `2` | Failures of one command before it needs permission. `0` = off |
| `maxBlocks` | `EXIT_GUARD_MAX_BLOCKS` | `3` | Blocked calls in a row before the session is stopped. `0` = off |
| `thinkingLoop` | `EXIT_GUARD_THINKING_LOOP` | `log` | `log`, `interrupt`, `answer_now` or `off` |
| `answerNowUrl` | `EXIT_GUARD_ANSWER_NOW_URL` | | Server address for `answer_now` |
| `answerNowKeyFile` | `EXIT_GUARD_ANSWER_NOW_KEY_FILE` | | File with that server's API key on the first line |
| `logFile` | `EXIT_GUARD_LOG_FILE` | `~/.local/share/opencode/exit-guard.log` | Thinking loops and mistakes in the settings |

## Thinking loops

A model can also get stuck before it calls any tool, by thinking "Let me make the call. OK. Going. Sending."
over and over. The plugin reads the thinking as it streams. When at most 45% of the last 40 sentences are
distinct, twice in a row, it counts as a loop. Then, depending on `thinkingLoop`:

- `log` writes a line to the log file and changes nothing.
- `interrupt` stops the session. Works with any model.
- `answer_now` tells the server to end the thinking, so the model goes on to its answer. This works only with
  the Basalt server, through its `POST /v1/answer_now`.

**How far to trust it:** I set the limits using 81 recorded thinking blocks from one model. Normal thinking
never went below 65% distinct, and the 3 real loops were between 18% and 38%. It has not caught a loop in my
daily use yet, only in tests. That is why the default is to log. Try it with your model before you turn on
`interrupt`.

## Limits

- **Tested with OpenCode 2.5.1 on Windows 11.** There is code for stopping commands on Linux and macOS, but I
  have not run the plugin inside OpenCode there.
- It depends on how OpenCode's plugin events look today, so an update can break it.
- Any exit code other than 0 counts as a failure, even when it is normal, like `grep` finding nothing.
- Only *exactly* the same command counts as a repeat. For repeats of other tools and for longer cycles, use
  [opencode-doom-loop-detector](https://github.com/metal-huang/opencode-doom-loop-detector). I run both.
- Thinking in circles with different words each time is not caught.
- It is a guard against loops, not a security tool. It does not limit what an agent may do.

## Tests

```sh
bun test               # the logic, under a second
bun run test:opencode  # the real OpenCode with a fake model that misbehaves, about a minute
```

The second one needs `opencode` and `bash`. It runs in a temporary folder and does not use your OpenCode
settings or sessions.

## Made with AI

Most of this code, its tests and this text were written by AI agents (mainly Claude). I decided what
to build, and I run an earlier version of it every day on my own PC. This version fixes bugs found while
preparing it for release. If something is wrong, please open an issue.

## License

[MIT](LICENSE)
