# exit-guard

An [OpenCode](https://opencode.ai) v2 plugin that stops agents from looping on shell commands that are
silent, failing or hanging.

I run local models as coding agents on my own PC. A fine-tuned Qwen3.8-27B kept getting stuck in the same few
ways: a command printed nothing, so it ran it again. A command failed, so it ran it again. A command never
finished, so it waited. This plugin makes each of those cases clear to the model, and steps in when it
repeats itself anyway.

I have since moved to Qwen4-35B-A3B, which rarely repeats commands. So how much the plugin helps depends on
your model.

## What it does

| Problem | What the model sees, or what happens |
|---|---|
| It is unclear whether a command worked | Every result ends with `[exit code: N]`, or says `(no output, exit code N)` |
| `curl` prints an error page but exits with 0 | A note that the request failed |
| A command runs for too long | It is stopped after 60 s: `TIMED OUT after 60 s and was stopped. Run long jobs with background: true.` |
| The same command already failed twice | The next run needs your permission, otherwise it is blocked |
| The same background job is started twice | Same: your permission, otherwise it is blocked |
| 3 blocked calls in a row | The session is stopped |
| The model's *thinking* repeats itself | Written to a log. Can also stop the session ([see below](#thinking-loops)) |

OpenCode 2.5 already reports the exit code itself when a command fails or prints nothing. There, the plugin only
adds it to the remaining results and makes the wording the same everywhere.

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

The defaults work without any setup. To change them, put a `settings.json` in the plugin's folder and restart
OpenCode. Git ignores the file, so updating with `git pull` keeps it.

```json
{
  "timeoutSeconds": 120,
  "maxAttempts": 3
}
```

Environment variables work too, and win over the file.

Do not also list the plugin under `plugins` in `opencode.json`: the options given there would be
ignored.

| Setting | Environment variable | Default | Meaning |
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

**How far to trust it:** this part came from Qwen4-35B-A3B, which got stuck like this 3 times in one evening.
I ran the detector over all 1,189 thinking blocks I have recorded, 579 of them long enough to judge. It finds
those 3 loops and raises no false alarms. But it was close: one normal block, full of links, dropped to 45%
for a moment. It has not caught a loop live yet, because none has happened since I added it. That is why the
default is to log. Try it with your model before you turn on `interrupt`.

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
