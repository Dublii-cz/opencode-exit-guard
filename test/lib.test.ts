import { describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  AttemptTracker,
  BackgroundJobs,
  BlockCounter,
  CURL_NOTE,
  DEFAULTS,
  LOOP_WINDOW,
  ThinkingLoopWatch,
  afterTool,
  commandKey,
  distinctShare,
  foregroundLimit,
  isCurlHttpError,
  isEditTool,
  killTree,
  pidAlive,
  readKey,
  readSettings,
  readSettingsFile,
  thoughtUnits,
} from "../lib"

/** A finished shell call, shaped like OpenCode's event. */
const call = (command: string, output: string, exitCode: number | null, extra: any = {}) => ({
  tool: "shell",
  status: "completed",
  input: { command, ...extra.input },
  result: {
    output: { exitCode, wallTimeSeconds: 0.1, output, ...extra.output },
    content: [{ type: "text", text: output }, ...(extra.parts ?? [])],
    metadata: { exit: exitCode },
  },
})
const text = (e: any) => e.result.content.map((p: any) => p.text).join("|")

describe("settings", () => {
  test("defaults", () => {
    expect(readSettings()).toEqual({ settings: DEFAULTS, problems: [] })
  })
  test("options apply and the environment wins", () => {
    const { settings, problems } = readSettings({ timeoutSeconds: 30, maxAttempts: 5 }, { EXIT_GUARD_TIMEOUT_SECONDS: "10" })
    expect(settings.timeoutSeconds).toBe(10)
    expect(settings.maxAttempts).toBe(5)
    expect(problems).toEqual([])
  })
  test("bad values are reported and the default stays", () => {
    const { settings, problems } = readSettings(
      { timeoutSeconds: "soon", maxBlocks: -1, thinkingLoop: "explode", timeout: 5 },
      { EXIT_GUARD_MAX_ATTEMPTS: "two" },
    )
    expect(settings).toEqual(DEFAULTS)
    expect(problems).toHaveLength(5)
  })
  test("answer_now needs a server address", () => {
    const bad = readSettings({ thinkingLoop: "answer_now" })
    expect(bad.settings.thinkingLoop).toBe("log")
    expect(bad.problems).toHaveLength(1)
    const good = readSettings({ thinkingLoop: "answer_now", answerNowUrl: "http://127.0.0.1:8093/" })
    expect(good.settings.answerNowUrl).toBe("http://127.0.0.1:8093")
    expect(good.settings.thinkingLoop).toBe("answer_now")
  })
  test("settings file: read, missing, or broken", () => {
    const dir = mkdtempSync(join(tmpdir(), "exit-guard-"))
    try {
      const file = join(dir, "settings.json")
      expect(readSettingsFile(file)).toEqual({ options: {}, problems: [] })
      writeFileSync(file, '\uFEFF{ "timeoutSeconds": 5 }')
      expect(readSettingsFile(file)).toEqual({ options: { timeoutSeconds: 5 }, problems: [] })
      for (const broken of ["{ timeoutSeconds: 5", "[1]", "null"]) {
        writeFileSync(file, broken)
        expect(readSettingsFile(file)).toMatchObject({ options: {}, problems: [expect.any(String)] })
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
  test("key file: first line, or empty when it is missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "exit-guard-"))
    try {
      writeFileSync(join(dir, "key.txt"), "  not-a-real-key \r\nsecond line\r\n")
      expect(readKey(join(dir, "key.txt"))).toBe("not-a-real-key")
      expect(readKey(join(dir, "missing.txt"))).toBe("")
      expect(readKey("")).toBe("")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("time limit", () => {
  test("caps a longer timeout, keeps a shorter one, adds a missing one", () => {
    expect(foregroundLimit({ command: "x", timeout: 600_000 }, 60)).toBe(60_000)
    expect(foregroundLimit({ command: "x", timeout: 5_000 }, 60)).toBe(5_000)
    expect(foregroundLimit({ command: "x" }, 60)).toBe(60_000)
  })
  test("leaves background jobs alone, even with their own timeout", () => {
    expect(foregroundLimit({ command: "x", background: true }, 60)).toBeUndefined()
    expect(foregroundLimit({ command: "x", background: true, timeout: 300_000 }, 60)).toBeUndefined()
  })
  test("0 switches it off", () => {
    expect(foregroundLimit({ command: "x" }, 0)).toBeUndefined()
  })
})

describe("shell results", () => {
  test("adds the exit code", () => {
    const e = call("ls", "a\nb\n", 0)
    expect(afterTool(e)).toEqual({ kind: "ok" })
    expect(text(e)).toBe("a\nb\n[exit code: 0]")
    expect(e.result.output.output).toBe("a\nb\n[exit code: 0]")
  })
  test("says so when there was no output", () => {
    for (const empty of ["", "\n", "(no output)", "(no output, exit code 1)"]) {
      const e = call("false", empty, 1)
      expect(afterTool(e)).toEqual({ kind: "failed" })
      expect(text(e)).toBe("(no output, exit code 1)")
    }
  })
  test("replaces OpenCode's own exit code line and keeps other parts", () => {
    const e = call("make", "oops", 2, { parts: [{ type: "text", text: "Exit code: 2" }, { type: "text", text: "other" }] })
    afterTool(e)
    expect(text(e)).toBe("oops\n[exit code: 2]|other")
  })
  test("a tool error keeps OpenCode's own error object", () => {
    const error = { message: "outer", error: new Error("spawn failed") }
    const e = { tool: "shell", status: "error", input: { command: "x" }, error }
    expect(afterTool(e)).toEqual({ kind: "failed" })
    afterTool(e) // a second copy of the plugin must not add the note twice
    expect(e.error).toBe(error)
    expect(error.error.message.match(/exit code: none/g)).toHaveLength(1)
  })
  test("a read-only error message does not crash", () => {
    const e = { tool: "shell", status: "error", input: {}, error: Object.freeze({ message: "denied" }) }
    expect(afterTool(e)).toEqual({ kind: "failed" })
  })
  test("other tools are not touched", () => {
    const e = { ...call("x", "y", 0), tool: "read" }
    expect(afterTool(e)).toEqual({ kind: "untouched" })
    expect(text(e)).toBe("y")
  })
})

describe("timeout or background job", () => {
  const moved = (input: any, wallTimeSeconds: number) =>
    call("job", "Command moved to the background", null, { input, output: { shellID: "sh_1", pid: 42, wallTimeSeconds } })

  test("the limit ran out: say so and stop it", () => {
    const e = moved({ timeout: 60_000 }, 60.1)
    expect(afterTool(e)).toEqual({ kind: "timeout", killPid: 42 })
    expect(text(e)).toStartWith("TIMED OUT after 60 s")
  })
  test("the agent's own short limit ran out", () => {
    const e = moved({ timeout: 4_000 }, 4.05)
    expect(afterTool(e).kind).toBe("timeout")
    expect(text(e)).toStartWith("TIMED OUT after 4 s")
  })
  test("the agent asked for a background job", () => {
    const e = moved({ background: true, timeout: 300_000 }, 0.02)
    expect(afterTool(e)).toEqual({ kind: "background", shellID: "sh_1", pid: 42 })
    expect(text(e)).toBe("Command moved to the background")
  })
  test("the user moved it to the background before the limit", () => {
    expect(afterTool(moved({ timeout: 60_000 }, 12)).kind).toBe("background")
  })
})

describe("curl", () => {
  test("an HTTP error page with exit code 0 is a failure", () => {
    const e = call("curl -s http://localhost/x", '{"error":"not found"}', 0)
    expect(afterTool(e).kind).toBe("failed")
    expect(text(e)).toContain(CURL_NOTE)
  })
  test("only for curl, only without --fail, only for error pages", () => {
    expect(isCurlHttpError("curl -s localhost", "<h1>404 Not Found</h1>")).toBe(true)
    expect(isCurlHttpError("curl -sf localhost", "<h1>404 Not Found</h1>")).toBe(false)
    expect(isCurlHttpError("curl --fail localhost", "<h1>404 Not Found</h1>")).toBe(false)
    expect(isCurlHttpError("curl -s localhost", '{"ok":true}')).toBe(false)
    expect(isCurlHttpError("cat curls.txt", "404 Not Found")).toBe(false)
  })
})

describe("repeated commands", () => {
  const key = commandKey({ command: "npm test" })

  test("counts failures per session and starts again after a success", () => {
    const t = new AttemptTracker()
    t.record("a", key, "failed")
    t.record("a", key, "timeout")
    t.record("b", key, "failed")
    expect(t.failures("a", key)).toBe(2)
    expect(t.failures("b", key)).toBe(1)
    t.record("a", key, "ok")
    expect(t.failures("a", key)).toBe(0)
  })
  test("editing a file starts again, so test-edit-test is not blocked", () => {
    const t = new AttemptTracker()
    t.record("a", key, "failed")
    t.record("a", key, "failed")
    expect(isEditTool("edit") && isEditTool("write")).toBe(true)
    expect(isEditTool("read") || isEditTool("shell")).toBe(false)
    t.resetAll("a")
    expect(t.failures("a", key)).toBe(0)
  })
  test("the folder is part of the command, spaces around it are not", () => {
    expect(commandKey({ command: " npm test ", workdir: "x" })).toBe(commandKey({ command: "npm test", workdir: "x" }))
    expect(commandKey({ command: "npm test", workdir: "y" })).not.toBe(commandKey({ command: "npm test", workdir: "x" }))
  })
  test("a passed call ends the row of blocked ones", () => {
    const b = new BlockCounter()
    expect([b.blocked("a"), b.blocked("a")]).toEqual([1, 2])
    b.passed("a")
    expect(b.blocked("a")).toBe(1)
  })
  test("old sessions are dropped, the newest stay", () => {
    const t = new AttemptTracker()
    for (let i = 0; i <= 500; i++) t.record(`s${i}`, key, "failed")
    expect(t.failures("s500", key)).toBe(1)
    expect(t.failures("s0", key)).toBe(0)
  })
})

describe("background jobs", () => {
  test("active while the process lives", () => {
    const alive = new Set([7])
    const j = new BackgroundJobs((pid) => alive.has(pid))
    j.pending("a", "k")
    j.started("a", "k", "sh_7", 7)
    expect(j.active("a", "k")).toMatchObject({ shellID: "sh_7", pid: 7 })
    expect(j.active("b", "k")).toBeUndefined()
    alive.delete(7)
    expect(j.active("a", "k")).toBeUndefined()
  })
  test("a launch is remembered for 30 s, or until it fails", () => {
    let now = 0
    const j = new BackgroundJobs(() => true, () => now)
    j.pending("a", "k")
    expect(j.active("a", "k")).toBeDefined()
    now = 31_000
    expect(j.active("a", "k")).toBeUndefined()
    j.pending("a", "k")
    j.settle("a", "k")
    expect(j.active("a", "k")).toBeUndefined()
  })
  test("pidAlive", async () => {
    expect(pidAlive(process.pid)).toBe(true)
    const p = Bun.spawn([process.execPath, "--version"], { stdout: "ignore" })
    await p.exited
    expect(pidAlive(p.pid)).toBe(false)
  })
})

test("killTree stops a process and its child", async () => {
  // a parent that starts a child, prints the child's PID, and waits
  const child = `setTimeout(() => {}, 60000)`
  const code = `const c = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(child)}], { stdio: "ignore" }); console.log(c.pid); setTimeout(() => {}, 60000)`
  const parent = spawn(process.execPath, ["-e", code], { detached: process.platform !== "win32", stdio: ["ignore", "pipe", "ignore"], windowsHide: true })
  const childPid = Number(await new Promise<string>((done) => parent.stdout!.once("data", (d) => done(String(d)))))
  expect(pidAlive(parent.pid!) && pidAlive(childPid)).toBe(true)
  killTree(parent.pid!)
  for (let i = 0; i < 50 && (pidAlive(parent.pid!) || pidAlive(childPid)); i++) await Bun.sleep(100)
  expect(pidAlive(parent.pid!)).toBe(false)
  expect(pidAlive(childPid)).toBe(false)
}, 15_000)

describe("thinking loops", () => {
  const LOOP = "Let me make the call. OK. Going. Sending. Final. "
  const NORMAL = Array.from({ length: 300 }, (_, i) => `Step ${i} looks at file number ${i * 7} and compares it. `).join("")
  const stream = (w: ThinkingLoopWatch, s: string, block: string, all: string) => {
    const found = []
    for (let i = 0; i < all.length; i += 17) found.push(w.feed(s, block, all.slice(i, i + 17)))
    return found.filter((x) => x !== undefined)
  }

  test("sentences are compared without case and punctuation", () => {
    expect(thoughtUnits("OK!\nLet me GO... 42. ok")).toEqual(["ok", "let me go", "ok"])
    expect(distinctShare("OK. ".repeat(LOOP_WINDOW - 1))).toBeUndefined()
  })
  test("a loop is found once per block", () => {
    const found = stream(new ThinkingLoopWatch(), "a", "m/0", NORMAL + LOOP.repeat(100))
    expect(found).toHaveLength(1)
    expect(found[0]!.share).toBeLessThanOrEqual(0.45)
    expect(found[0]!.chars).toBeLessThan(NORMAL.length + 3000)
  })
  test("normal thinking is left alone", () => {
    expect(stream(new ThinkingLoopWatch(), "a", "m/0", NORMAL)).toEqual([])
  })
  test("a new block starts from nothing", () => {
    const w = new ThinkingLoopWatch()
    for (let i = 0; i < 20; i++) expect(stream(w, "a", `m/${i}`, LOOP.repeat(5))).toEqual([])
  })
})
