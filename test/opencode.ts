// Runs the plugin inside the real OpenCode, against a fake model server that misbehaves on purpose.
//   bun test/opencode.ts            (needs `opencode` v2 and `bash` on PATH; takes about a minute)
// Everything lives in a temporary folder: your OpenCode config, plugins and sessions are not used.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

type Step = { tool?: string; args?: any; think?: string; text?: string }
const shell = (command: string, extra: any = {}): Step => ({ tool: "shell", args: { command, ...extra } })

/** Plays the steps one by one, like a model would, and keeps what OpenCode sends back. */
function fakeModel(steps: Step[]) {
  const seen = { results: [] as string[], answerNow: [] as any[], requests: 0, thinkingClosed: false }
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 120,
    async fetch(req) {
      const body: any = await req.json().catch(() => ({}))
      if (new URL(req.url).pathname === "/v1/answer_now") {
        seen.answerNow.push({ ...body, key: req.headers.get("x-api-key") })
        return Response.json({ ok: true })
      }
      const chunk = (delta: any, finish: string | null = null) =>
        `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "fake", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
      const reply = (...chunks: string[]) =>
        new Response(chunks.join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })

      if (!body.tools?.length) return reply(chunk({ role: "assistant", content: "Title" }), chunk({}, "stop"))
      const last = body.messages.at(-1)
      if (last.role === "tool")
        seen.results.push(typeof last.content === "string" ? last.content : last.content.map((p: any) => p.text).join(""))
      const step = steps[seen.requests++] ?? { text: "Done." }
      await Bun.sleep(300) // even a fast model needs a moment to answer

      if (step.think) {
        // Thinks in a loop until someone closes the thinking or hangs up.
        const stream = new ReadableStream({
          async start(out) {
            const send = (s: string) => out.enqueue(new TextEncoder().encode(s))
            try {
              for (let i = 0; i < 600 && !seen.answerNow.length && !req.signal.aborted; i++) {
                send(chunk({ role: "assistant", reasoning_content: step.think }))
                await Bun.sleep(10)
              }
              seen.thinkingClosed = seen.answerNow.length > 0 || req.signal.aborted
              send(chunk({ content: "Done." }) + chunk({}, "stop") + "data: [DONE]\n\n")
              out.close()
            } catch {
              seen.thinkingClosed = true
            }
          },
        })
        return new Response(stream, { headers: { "content-type": "text/event-stream" } })
      }
      if (step.text) return reply(chunk({ role: "assistant", content: step.text }), chunk({}, "stop"))
      const call = { index: 0, id: `call_${seen.requests}`, type: "function", function: { name: step.tool, arguments: JSON.stringify(step.args) } }
      return reply(chunk({ role: "assistant", tool_calls: [call] }), chunk({}, "tool_calls"))
    },
  })
  return { seen, server, url: `http://127.0.0.1:${server.port}` }
}

async function run(steps: Step[], env: Record<string, string> = {}, settings?: object) {
  const root = mkdtempSync(join(tmpdir(), "exit-guard-"))
  const model = fakeModel(steps)
  try {
    const home = join(root, "home")
    const work = join(root, "work")
    const plugin = join(home, ".config", "opencode", "plugins", "exit-guard")
    mkdirSync(plugin, { recursive: true })
    mkdirSync(work)
    for (const f of ["index.ts", "lib.ts", "package.json"]) cpSync(resolve(import.meta.dir, "..", f), join(plugin, f))
    if (settings) writeFileSync(join(plugin, "settings.json"), JSON.stringify(settings))
    writeFileSync(
      join(home, ".config", "opencode", "opencode.json"),
      JSON.stringify({
        model: "fake/fake",
        shell: "bash",
        permissions: [{ action: "doom_loop", resource: "*", effect: "ask" }],
        providers: {
          fake: {
            name: "Fake",
            package: "@opencode/ai/providers/openai-compatible",
            settings: { baseURL: `${model.url}/v1` },
            headers: { "x-api-key": "none" },
            compatibility: { reasoningField: "reasoning_content" },
            models: {
              fake: {
                name: "Fake",
                capabilities: { tools: true, input: ["text"], output: ["text"], reasoning: { supported: true } },
                limit: { context: 100_000, output: 8_000 },
              },
            },
          },
        },
      }),
    )
    const logFile = join(root, "exit-guard.log")
    const p = Bun.spawn(["opencode", "--standalone", "run", "go"], {
      cwd: work,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        XDG_CONFIG_HOME: join(home, ".config"),
        XDG_DATA_HOME: join(home, "data"),
        XDG_CACHE_HOME: join(home, "cache"),
        XDG_STATE_HOME: join(home, "state"),
        OPENCODE_TEST_HOME: home,
        OPENCODE_DISABLE_PROJECT_CONFIG: "1", // or it finds ~/.opencode by walking up from the temp folder
        OPENCODE_CONFIG_PROJECT_DISABLE: "1",
        OPENCODE_DISABLE_CLAUDE_CODE: "1",
        OPENCODE_DISABLE_AUTOUPDATE: "1",
        EXIT_GUARD_LOG_FILE: logFile,
        ...Object.fromEntries(Object.entries(env).map(([k, v]) => [k, v.replace("{model}", model.url).replace("{root}", root)])),
      },
    })
    const timer = setTimeout(() => p.kill(), 90_000)
    const output = (await new Response(p.stdout).text()) + (await new Response(p.stderr).text())
    await p.exited
    clearTimeout(timer)
    const read = (f: string) => (existsSync(f) ? readFileSync(f, "utf8") : "")
    const files = Object.fromEntries(readdirSync(work).map((f) => [f, read(join(work, f))]))
    return { ...model.seen, output, log: read(logFile), file: (name: string) => files[name] ?? "" }
  } finally {
    model.server.stop(true)
    for (let i = 0; i < 10; i++)
      try {
        rmSync(root, { recursive: true, force: true })
        break
      } catch {
        await Bun.sleep(500) // Windows: a process that is just ending still holds a file
      }
  }
}

let failed = 0
const only = process.argv[2]
async function check(name: string, body: () => Promise<[unknown, string][]>) {
  if (only && !name.includes(only)) return
  const bad = (await body()).filter(([ok]) => !ok).map(([, what]) => what)
  console.log(`${bad.length ? "FAIL" : "ok  "} ${name}${bad.map((b) => `\n       ${b}`).join("")}`)
  if (bad.length) failed++
}
const show = (x: unknown) => JSON.stringify(x)?.slice(0, 600)

await check("exit codes are added, and the 3rd run of a failing command is blocked", async () => {
  const r = await run([shell("echo hi"), shell("false"), shell("false"), shell("false"), shell("true")])
  return [
    [r.results[0] === "hi\n[exit code: 0]", `1st result: ${show(r.results[0])}`],
    [r.results[1] === "(no output, exit code 1)", `2nd result: ${show(r.results[1])}`],
    [r.results[3]?.includes("already failed 2 times"), `4th result: ${show(r.results[3])}`],
    [r.results[4] === "(no output, exit code 0)", `5th result: ${show(r.results[4])}`],
  ]
})

await check("editing a file allows the command again", async () => {
  const edit: Step = { tool: "write", args: { path: "fix.txt", content: "fixed" } }
  const r = await run([shell("test -f nothing"), shell("test -f nothing"), edit, shell("test -f nothing")])
  return [
    [r.file("fix.txt") === "fixed", `the edit did not happen: ${show(r.results[2])}`],
    [r.results[3] === "(no output, exit code 1)", `result after the edit: ${show(r.results[3])}`],
  ]
})

await check("3 blocked calls in a row stop the session", async () => {
  const r = await run(Array.from({ length: 12 }, () => shell("false")))
  return [
    [r.requests <= 6, `the model was asked ${r.requests} times, expected at most 6`],
    [r.output.includes("Session interrupted"), "the session was not interrupted"],
  ]
})

await check("a slow command is stopped at the limit", async () => {
  const r = await run(
    [shell("for i in 1 2 3 4 5 6 7 8 9; do echo $i >> ticks; sleep 1; done"), shell("sleep 3; cp ticks after1"), shell("sleep 3; cp ticks after2")],
    { EXIT_GUARD_TIMEOUT_SECONDS: "4" },
  )
  return [
    [r.results[0]?.startsWith("TIMED OUT after 4 s"), `result: ${show(r.results[0])}`],
    [r.file("after1") !== "" && r.file("after1") === r.file("after2"), "the command was still running after it was stopped"],
  ]
})

await check("a background job outlives the limit, and cannot be started twice", async () => {
  const job = shell("for i in 1 2 3 4 5 6 7 8; do echo $i >> ticks; sleep 1; done", { background: true, timeout: 300_000 })
  const r = await run([job, job, shell("sleep 3"), shell("sleep 3 "), shell("sleep 3.5"), shell("sleep 2")], { EXIT_GUARD_TIMEOUT_SECONDS: "4" })
  const ticks = r.file("ticks").trim().split("\n").length
  return [
    [ticks === 8, `the job got to ${ticks} of 8`],
    [r.results[1]?.includes("already running in the background"), `2nd launch: ${show(r.results[1])}`],
  ]
})

await check("settings.json next to the plugin is used", async () => {
  const r = await run([shell("sleep 6")], {}, { timeoutSeconds: 2 })
  return [[r.results[0]?.startsWith("TIMED OUT after 2 s"), `result: ${show(r.results[0])}`]]
})

const loop: Step = { think: "Let me make the call. OK. Going. Sending. Final. " }

await check("a thinking loop is logged", async () => {
  const r = await run([loop])
  return [[/thinking loop in ses_\w+ after \d+ characters/.test(r.log), `log: ${show(r.log)}`]]
})

await check("a thinking loop is interrupted", async () => {
  const r = await run([loop], { EXIT_GUARD_THINKING_LOOP: "interrupt" })
  return [
    [r.log.includes(": interrupted"), `log: ${show(r.log)}`],
    [r.thinkingClosed, "the model kept thinking"],
  ]
})

await check("answer_now is called with the session and the key", async () => {
  const keyFile = join(mkdtempSync(join(tmpdir(), "exit-guard-key-")), "key.txt")
  writeFileSync(keyFile, "test-key\n")
  const r = await run([loop], {
    EXIT_GUARD_THINKING_LOOP: "answer_now",
    EXIT_GUARD_ANSWER_NOW_URL: "{model}",
    EXIT_GUARD_ANSWER_NOW_KEY_FILE: keyFile,
  })
  rmSync(join(keyFile, ".."), { recursive: true, force: true })
  return [
    [r.answerNow.length === 1, `answer_now was called ${r.answerNow.length} times`],
    [/^ses_/.test(r.answerNow[0]?.session_id ?? "") && r.answerNow[0]?.key === "test-key", `request: ${show(r.answerNow[0])}`],
    [r.log.includes("answer_now 200"), `log: ${show(r.log)}`],
  ]
})

console.log(failed ? `\n${failed} failed` : "\nAll passed")
process.exit(failed ? 1 : 0)
