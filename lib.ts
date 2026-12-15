// exit-guard: the logic, with no OpenCode imports, so `bun test` can run it on its own.
// index.ts connects it to OpenCode.

import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"

// ---- settings ----

export type ThinkingLoopAction = "log" | "interrupt" | "answer_now" | "off"

export type Settings = {
  /** Foreground shell commands are stopped after this many seconds. 0 = leave OpenCode's own timeout alone. */
  timeoutSeconds: number
  /** Failed runs of the same command before the next one needs permission. 0 = never ask. */
  maxAttempts: number
  /** Blocked calls in a row before the session is interrupted. 0 = never interrupt. */
  maxBlocks: number
  /** What to do when the model's thinking repeats itself. */
  thinkingLoop: ThinkingLoopAction
  /** For "answer_now": the Basalt server, e.g. "http://127.0.0.1:8093". */
  answerNowUrl: string
  /** For "answer_now": a file whose first line is the server's API key. Empty = no key. */
  answerNowKeyFile: string
  /** Empty = ~/.local/share/opencode/exit-guard.log */
  logFile: string
}

export const DEFAULTS: Settings = {
  timeoutSeconds: 60,
  maxAttempts: 2,
  maxBlocks: 3,
  thinkingLoop: "log",
  answerNowUrl: "",
  answerNowKeyFile: "",
  logFile: "",
}

const ACTIONS: ThinkingLoopAction[] = ["log", "interrupt", "answer_now", "off"]

const ENV: Record<keyof Settings, string> = {
  timeoutSeconds: "EXIT_GUARD_TIMEOUT_SECONDS",
  maxAttempts: "EXIT_GUARD_MAX_ATTEMPTS",
  maxBlocks: "EXIT_GUARD_MAX_BLOCKS",
  thinkingLoop: "EXIT_GUARD_THINKING_LOOP",
  answerNowUrl: "EXIT_GUARD_ANSWER_NOW_URL",
  answerNowKeyFile: "EXIT_GUARD_ANSWER_NOW_KEY_FILE",
  logFile: "EXIT_GUARD_LOG_FILE",
}

/**
 * Settings from options (settings.json or opencode.json), then from environment variables (which win).
 * An invalid value is ignored and reported in `problems`, so a typo never switches the guard off silently.
 */
export function readSettings(
  options: Record<string, unknown> = {},
  env: Record<string, string | undefined> = {},
): { settings: Settings; problems: string[] } {
  const settings: any = { ...DEFAULTS }
  const problems: string[] = []
  const apply = (key: keyof Settings, value: unknown, source: string) => {
    if (typeof DEFAULTS[key] === "number") {
      const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value
      if (typeof n === "number" && Number.isFinite(n) && n >= 0) settings[key] = n
      else problems.push(`${source}: expected a number of 0 or more`)
    } else if (key === "thinkingLoop") {
      if (ACTIONS.includes(value as ThinkingLoopAction)) settings[key] = value
      else problems.push(`${source}: expected one of ${ACTIONS.join(", ")}`)
    } else if (typeof value === "string") settings[key] = value
    else problems.push(`${source}: expected text`)
  }
  for (const key of Object.keys(options))
    if (key in DEFAULTS) apply(key as keyof Settings, options[key], `option "${key}"`)
    else problems.push(`option "${key}": no such setting`)
  for (const key of Object.keys(ENV) as (keyof Settings)[]) {
    const value = env[ENV[key]]
    if (value !== undefined && value !== "") apply(key, value, ENV[key])
  }
  settings.answerNowUrl = settings.answerNowUrl.replace(/\/+$/, "")
  if (settings.thinkingLoop === "answer_now" && !settings.answerNowUrl) {
    problems.push(`thinkingLoop is "answer_now" but answerNowUrl is not set: loops are only logged`)
    settings.thinkingLoop = "log"
  }
  return { settings, problems }
}

/** Reads settings.json next to the plugin, if there is one. */
export function readSettingsFile(file: string): { options: Record<string, unknown>; problems: string[] } {
  let text: string
  try {
    text = readFileSync(file, "utf8")
  } catch {
    return { options: {}, problems: [] } // no file: nothing to change
  }
  try {
    const options = JSON.parse(text.replace(/^\uFEFF/, "")) // Windows editors can add a byte order mark
    if (options && typeof options === "object" && !Array.isArray(options)) return { options, problems: [] }
  } catch {}
  return { options: {}, problems: [`${file} is not a JSON object: ignored`] }
}

/** First line of a key file, read on every use so a changed key needs no restart. */
export function readKey(file: string): string {
  if (!file) return ""
  try {
    return readFileSync(file, "utf8").split(/\r?\n/)[0].trim()
  } catch {
    return ""
  }
}

// ---- shell results ----

export const isShellTool = (tool: unknown) => tool === "shell" || tool === "bash"

/** Tools that change files. After one succeeds, running a failed command again is a new attempt. */
export const isEditTool = (tool: unknown) =>
  tool === "edit" || tool === "write" || tool === "patch" || tool === "apply_patch" || tool === "multiedit"

/**
 * Time limit for a foreground command, in milliseconds: the agent's own timeout, capped at the setting.
 * undefined = leave the call alone (background job, or the limit is switched off).
 *
 * Only `input.timeout` is changed, never the command. OpenCode checks its permission rules against the
 * command, so wrapping it in `timeout 60 ...` would stop a rule like "rm *" from matching.
 */
export function foregroundLimit(input: any, timeoutSeconds: number): number | undefined {
  if (!input || typeof input.command !== "string" || input.background === true || timeoutSeconds <= 0) return undefined
  const cap = timeoutSeconds * 1000
  return typeof input.timeout === "number" && input.timeout > 0 ? Math.min(input.timeout, cap) : cap
}

export const timeoutText = (ms: number) =>
  `TIMED OUT after ${Number((ms / 1000).toFixed(1))} s and was stopped. Run long jobs with background: true.`

export const CURL_NOTE =
  "[note: the response above is an HTTP error. curl exits 0 for HTTP errors unless -f/--fail is used, so treat this as a FAILED request]"
const CURL = /(^|[\s;&|(])curl(\.exe)?(\s|$)/i
// --fail, or a group of short options with a lowercase f (-f, -sf, -sSfL)
const CURL_FAIL_FLAG = /(^|\s)(--fail(-with-body)?|-[a-zA-Z]{0,4}f[a-zA-Z]{0,4})(\s|$)/
const HTTP_ERROR_BODY =
  /^\s*\{\s*"(error|errors|detail)"\s*:|\b(400 Bad Request|401 Unauthorized|403 Forbidden|404 Not Found|405 Method Not Allowed|500 Internal Server Error|502 Bad Gateway|503 Service Unavailable)\b|Cannot (GET|POST) \//i

/** curl without --fail printed an HTTP error page but exited 0. */
export const isCurlHttpError = (command: string, output: string) =>
  CURL.test(command) && !CURL_FAIL_FLAG.test(command) && HTTP_ERROR_BODY.test(output)

export type Outcome = {
  kind: "ok" | "failed" | "timeout" | "background" | "untouched"
  /** kind "timeout": the process to stop. */
  killPid?: number
  /** kind "background": the job that is now running. */
  shellID?: string
  pid?: number
}

const EXIT_PART = /^Exit code: -?\d+\s*$/
// OpenCode's own words for "nothing was printed": "(no output)", and since 2.5 "(no output, exit code 0)"
const NO_OUTPUT = /^(\(no output(, exit code -?\d+)?\))?$/
const ERROR_NOTE = "[exit code: none — tool error, the command did not complete]"

/**
 * Rewrites a finished shell call so the model cannot misread it. Changes the event in place.
 * Shape of the event in OpenCode 2.4 and 2.5:
 *   { tool, input: { command, workdir?, timeout?, background? }, status: "completed" | "error",
 *     result: { output: { exitCode, wallTimeSeconds, output, shellID?, pid? },
 *               content: [{ type: "text", text }, { type: "text", text: "Exit code: N" }?], metadata: { exit } },
 *     error: { message, error: { message } } }
 */
export function afterTool(e: any, timeoutSeconds: number = DEFAULTS.timeoutSeconds): Outcome {
  if (!e || !isShellTool(e.tool)) return { kind: "untouched" }

  if (e.status === "error") {
    // Add to the message in place. OpenCode re-throws e.error, so it must stay OpenCode's own error
    // object: replacing it with a plain Error crashes the tool call.
    const annotate = (o: any) => {
      try {
        if (!o || typeof o.message !== "string") return false
        if (!o.message.includes(ERROR_NOTE)) o.message = `${o.message}\n${ERROR_NOTE}`
        return o.message.includes(ERROR_NOTE)
      } catch {
        return false // a read-only message stays as it is
      }
    }
    if (!annotate(e.error?.error)) annotate(e.error)
    return { kind: "failed" }
  }

  if (e.status !== "completed" || !e.result) return { kind: "untouched" }
  const r = e.result
  const out = r.output && typeof r.output === "object" ? r.output : undefined
  const exit: unknown = out?.exitCode ?? r.metadata?.exit
  const pid = typeof out?.pid === "number" ? out.pid : undefined

  // No exit code but a shell ID: the command is now in the background. Either the agent asked for that,
  // or the time limit ran out (OpenCode moves such a command to the background instead of stopping it),
  // or the user moved it there before the limit.
  if (out?.shellID && (exit === null || exit === undefined)) {
    const limit = foregroundLimit(e.input, timeoutSeconds)
    const ranMs = typeof out.wallTimeSeconds === "number" ? out.wallTimeSeconds * 1000 : 0
    if (limit === undefined || ranMs < limit * 0.9) return { kind: "background", shellID: String(out.shellID), pid }
    const text = timeoutText(limit)
    out.output = text
    r.content = [{ type: "text", text }] // also drops OpenCode's "you will be notified" text
    return { kind: "timeout", killPid: pid }
  }

  if (typeof exit !== "number") return { kind: "untouched" }

  const parts: any[] = Array.isArray(r.content) ? r.content : []
  const first = parts[0]?.type === "text" ? String(parts[0].text) : String(out?.output ?? "")
  const body = first.replace(/\s+$/, "")
  const curlError = exit === 0 && isCurlHttpError(String(e.input?.command ?? ""), body)
  const text =
    NO_OUTPUT.test(body)
      ? `(no output, exit code ${exit})`
      : `${body}\n[exit code: ${exit}]${curlError ? `\n${CURL_NOTE}` : ""}`

  // keep any other parts, but not OpenCode's own "Exit code: N"
  r.content = [{ type: "text", text }, ...parts.slice(1).filter((p) => !(p?.type === "text" && EXIT_PART.test(String(p.text))))]
  if (out) out.output = text
  else if (typeof r.output === "string") r.output = text
  return { kind: exit === 0 && !curlError ? "ok" : "failed" }
}

// ---- repeated commands ----

/** The same command in the same folder counts as the same attempt. */
export const commandKey = (input: any) => `${input?.workdir ?? ""}\u0000${String(input?.command ?? "").trim()}`

const MAX_SESSIONS = 500

/** A small per-session store that cannot grow without limit: the oldest session is dropped first. */
class PerSession<T> {
  private sessions = new Map<string, T>()
  constructor(private create: () => T) {}
  get(id: string): T {
    let value = this.sessions.get(id)
    if (value === undefined) {
      if (this.sessions.size >= MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value!)
      value = this.create()
      this.sessions.set(id, value)
    }
    return value
  }
  delete(id: string) {
    this.sessions.delete(id)
  }
}

/** Counts failed runs of each command. A success, or an edit to any file, starts the count again. */
export class AttemptTracker {
  private fails = new PerSession(() => new Map<string, number>())
  failures(session: string, key: string) {
    return this.fails.get(session).get(key) ?? 0
  }
  record(session: string, key: string, outcome: Outcome["kind"]) {
    const s = this.fails.get(session)
    if (outcome === "ok") s.delete(key)
    else if (outcome === "failed" || outcome === "timeout") s.set(key, (s.get(key) ?? 0) + 1)
  }
  reset(session: string, key: string) {
    this.fails.get(session).delete(key)
  }
  /** Something changed (a file was edited), so running a failed command again makes sense. */
  resetAll(session: string) {
    this.fails.delete(session)
  }
}

/** Counts blocked calls in a row. */
export class BlockCounter {
  private count = new PerSession(() => ({ n: 0 }))
  blocked(session: string) {
    return ++this.count.get(session).n
  }
  passed(session: string) {
    this.count.delete(session)
  }
}

export type Job = { shellID?: string; pid?: number; since: number }

/**
 * Background jobs, so the same command is not started again while it still runs. A job is "pending" from
 * the moment it is launched until OpenCode reports its process, which also catches two launches at once.
 */
export class BackgroundJobs {
  private jobs = new PerSession(() => new Map<string, Job>())
  constructor(
    private isAlive: (pid: number) => boolean,
    private now: () => number = Date.now,
    private pendingMs = 30_000,
  ) {}
  /** The running or just launched job for this command, if any. */
  active(session: string, key: string): Job | undefined {
    const s = this.jobs.get(session)
    const job = s.get(key)
    if (!job) return undefined
    if (job.pid === undefined ? this.now() - job.since < this.pendingMs : this.isAlive(job.pid)) return job
    s.delete(key)
    return undefined
  }
  pending(session: string, key: string) {
    this.jobs.get(session).set(key, { since: this.now() })
  }
  started(session: string, key: string, shellID?: string, pid?: number) {
    if (pid === undefined) this.jobs.get(session).delete(key)
    else this.jobs.get(session).set(key, { shellID, pid, since: this.now() })
  }
  /** The launch did not leave a job running. A job that is already running stays. */
  settle(session: string, key: string) {
    const s = this.jobs.get(session)
    if (s.get(key)?.pid === undefined) s.delete(key)
  }
}

export const pidAlive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (err: any) {
    return err?.code === "EPERM" // it exists but belongs to someone else
  }
}

/** Stops a process and everything it started. */
export const killTree = (pid: number) => {
  try {
    if (process.platform === "win32")
      spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => {})
    else
      try {
        process.kill(-pid, "SIGKILL") // the whole process group, when the command leads one
      } catch {
        process.kill(pid, "SIGKILL")
      }
  } catch {} // already gone
}

export const duplicateText = (job: Job) =>
  `BLOCKED by exit-guard: this exact command is already running in the background` +
  (job.shellID ? ` (shell ID: ${job.shellID}${job.pid ? `, PID: ${job.pid}` : ""})` : "") +
  `. Do not start another copy. Wait for its result, or continue with other work.`

export const blockedText = (n: number) =>
  `BLOCKED by exit-guard: this exact command already failed ${n} times and no file was edited since. ` +
  `Do not run it again. Change your approach (a different command, tool or input), or stop and report the failure to the user.`

export const interruptedText = `Too many blocked calls in a row: the session is being stopped. Report to the user.`

// ---- thinking loops ----
// A model can get stuck inside its own thinking, writing the same short lines again and again ("Let me
// make the call. OK. Going. Sending.") and never reaching the tool call. No tool runs, so a check on tool
// calls cannot see it. This one reads the thinking as it streams and measures how many of the last
// sentences are distinct.
//
// Checked on 1,189 recorded thinking blocks (579 long enough to judge, nearly all from Qwen4-35B-A3B): it
// finds the 3 real loops and nothing else. One normal block, full of links, touched 0.45 once, so
// LOOP_CONFIRM matters. Going round in circles in full, different sentences is NOT caught.
export const LOOP_WINDOW = 40 // sentences looked at
export const LOOP_MAX_DISTINCT = 0.45 // a loop when at most this share of them is distinct
export const LOOP_CONFIRM = 2 // ... on this many checks in a row
export const LOOP_CHECK_EVERY = 300 // characters of new thinking between checks
export const LOOP_TAIL_CHARS = 6000 // only the end of the thinking is kept

/** Splits thinking into comparable sentences: lowercase, letters and digits only, at least 2 letters. */
export function thoughtUnits(text: string): string[] {
  const out: string[] = []
  for (const raw of text.split(/[\n.!?;:]+/)) {
    const unit = raw.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()
    if ((unit.match(/\p{L}/gu)?.length ?? 0) >= 2) out.push(unit)
  }
  return out
}

/** Share of distinct sentences among the last LOOP_WINDOW; undefined while there are fewer. */
export function distinctShare(text: string): number | undefined {
  const units = thoughtUnits(text.slice(-LOOP_TAIL_CHARS))
  if (units.length < LOOP_WINDOW) return undefined
  return new Set(units.slice(-LOOP_WINDOW)).size / LOOP_WINDOW
}

export type Loop = { chars: number; share: number }

/** Follows the thinking block that each session is streaming. */
export class ThinkingLoopWatch {
  private blocks = new PerSession(() => ({ key: "", tail: "", total: 0, sinceCheck: 0, hits: 0, fired: false }))
  /** Feed one piece of a thinking block. Returns the loop once per block, when it is confirmed. */
  feed(session: string, blockKey: string, delta: string): Loop | undefined {
    let b = this.blocks.get(session)
    if (b.key !== blockKey) {
      this.blocks.delete(session)
      b = this.blocks.get(session)
      b.key = blockKey
    }
    b.tail = (b.tail + delta).slice(-LOOP_TAIL_CHARS)
    b.total += delta.length
    b.sinceCheck += delta.length
    if (b.fired || b.sinceCheck < LOOP_CHECK_EVERY) return undefined
    b.sinceCheck = 0
    const share = distinctShare(b.tail)
    b.hits = share !== undefined && share <= LOOP_MAX_DISTINCT ? b.hits + 1 : 0
    if (b.hits < LOOP_CONFIRM) return undefined
    b.fired = true
    return { chars: b.total, share: share! }
  }
  forget(session: string) {
    this.blocks.delete(session)
  }
}
