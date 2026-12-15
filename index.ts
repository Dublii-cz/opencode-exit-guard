// exit-guard for OpenCode v2: clear shell results, a time limit, and a stop for agents that repeat themselves.
// What it does and how to set it up: README.md. The logic is in lib.ts; this file connects it to OpenCode.
import { Plugin } from "@opencode/plugin"
import { appendFileSync, mkdirSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  AttemptTracker,
  BackgroundJobs,
  BlockCounter,
  ThinkingLoopWatch,
  afterTool,
  blockedText,
  commandKey,
  duplicateText,
  foregroundLimit,
  interruptedText,
  isEditTool,
  isShellTool,
  killTree,
  pidAlive,
  readKey,
  readSettings,
  readSettingsFile,
  type Loop,
} from "./lib"

const LOG_LIMIT = 1_000_000 // bytes; the log starts again when it gets bigger

export default Plugin.define({
  id: "exit-guard",
  async setup(ctx: any) {
    const file = readSettingsFile(join(dirname(fileURLToPath(import.meta.url)), "settings.json"))
    const { settings, problems } = readSettings({ ...file.options, ...ctx.options }, process.env)
    const logFile = settings.logFile || join(homedir(), ".local", "share", "opencode", "exit-guard.log")
    const log = (line: string) => {
      try {
        mkdirSync(dirname(logFile), { recursive: true })
        if ((statSync(logFile, { throwIfNoEntry: false })?.size ?? 0) > LOG_LIMIT) writeFileSync(logFile, "")
        appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`)
      } catch {} // a log that cannot be written must not break the session
    }
    for (const p of [...file.problems, ...problems]) log(`settings: ${p}`)

    const attempts = new AttemptTracker()
    const jobs = new BackgroundJobs(pidAlive)
    const blocks = new BlockCounter()
    const interrupt = (sessionID: string) => Promise.resolve(ctx.session.interrupt({ sessionID }))

    const before = await ctx.tool.hook("execute.before", async (e: any) => {
      if (!isShellTool(e.tool)) return
      const session = e.sessionID
      const key = commandKey(e.input)
      const command = String(e.input?.command ?? "")

      // Asks the user through OpenCode's "doom_loop" permission. False = denied, or nobody is there.
      const allowed = async (metadata: Record<string, unknown>) => {
        try {
          await ctx.permission.assert({ sessionID: session, agent: e.agent, action: "doom_loop", resources: [command], metadata })
          return true
        } catch {
          return false
        }
      }
      const block = (message: string): never => {
        if (settings.maxBlocks === 0 || blocks.blocked(session) < settings.maxBlocks) throw new Error(message)
        setTimeout(() => void interrupt(session).catch(() => {}), 200) // let this error reach the session first
        throw new Error(`${message}\n${interruptedText}`)
      }

      const job = jobs.active(session, key)
      if (job && !(await allowed({ reason: "already running in the background", shellID: job.shellID, pid: job.pid })))
        block(duplicateText(job))

      if (e.input?.background === true) jobs.pending(session, key)
      else {
        const failed = attempts.failures(session, key)
        if (settings.maxAttempts > 0 && failed >= settings.maxAttempts) {
          if (await allowed({ reason: "same command keeps failing", failedAttempts: failed })) attempts.reset(session, key)
          else block(blockedText(failed))
        }
        const limit = foregroundLimit(e.input, settings.timeoutSeconds)
        if (limit !== undefined) e.input = { ...e.input, timeout: limit }
      }
      blocks.passed(session)
    })

    const after = await ctx.tool.hook("execute.after", (e: any) => {
      if (isEditTool(e.tool) && e.status === "completed") attempts.resetAll(e.sessionID)
      if (!isShellTool(e.tool)) return
      const key = commandKey(e.input)
      const outcome = afterTool(e, settings.timeoutSeconds)
      if (outcome.killPid) killTree(outcome.killPid)
      attempts.record(e.sessionID, key, outcome.kind)
      if (outcome.kind === "background") jobs.started(e.sessionID, key, outcome.shellID, outcome.pid)
      else jobs.settle(e.sessionID, key)
    })

    const stop = new AbortController()
    if (settings.thinkingLoop !== "off") void watchThinking(ctx, stop.signal, log, onThinkingLoop)

    async function onThinkingLoop(session: string, loop: Loop) {
      const found = `thinking loop in ${session} after ${loop.chars} characters (${Math.round(loop.share * 100)}% distinct)`
      if (settings.thinkingLoop === "interrupt") {
        const result = await interrupt(session).then(() => "interrupted", (err) => `interrupt failed: ${err?.message ?? err}`)
        return log(`${found}: ${result}`)
      }
      if (settings.thinkingLoop === "answer_now") return log(`${found}: ${await answerNow(session)}`)
      log(found)
    }

    /** Asks Basalt to close the thinking, so the model goes on to its answer or tool call. */
    async function answerNow(session: string): Promise<string> {
      let result = ""
      // Basalt knows a request by the session OpenCode names in its header. For a subagent that can be a parent.
      for (const id of await sessionAndParents(ctx, session)) {
        try {
          const key = readKey(settings.answerNowKeyFile)
          const r = await fetch(`${settings.answerNowUrl}/v1/answer_now`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...(key ? { "x-api-key": key } : {}) },
            body: JSON.stringify({ session_id: id }),
            signal: AbortSignal.timeout(5000),
          })
          result = `answer_now ${r.status}`
          if (r.status !== 404) break
        } catch (err: any) {
          return `answer_now failed: ${String(err?.message ?? err).slice(0, 200)}`
        }
      }
      return result
    }

    return () => {
      stop.abort()
      for (const hook of [before, after]) hook?.dispose?.()
    }
  },
})

async function sessionAndParents(ctx: any, session: string): Promise<string[]> {
  const ids = [session]
  try {
    while (ids.length < 5) {
      const s: any = await ctx.session.get({ sessionID: ids[ids.length - 1] })
      const parent = s?.parentID ?? s?.data?.parentID ?? s?.info?.parentID
      if (!parent || ids.includes(parent)) break
      ids.push(String(parent))
    }
  } catch {}
  return ids
}

// OpenCode can load a plugin several times in one process, once per project folder, and every copy sees every
// session's events. They share this set, so a loop is handled once.
const handled: Set<string> = ((globalThis as any).__exitGuardHandledLoops ??= new Set<string>())

async function watchThinking(
  ctx: any,
  signal: AbortSignal,
  log: (line: string) => void,
  onLoop: (session: string, loop: Loop) => Promise<void>,
) {
  const watch = new ThinkingLoopWatch()
  const types = [
    "session.reasoning.delta",
    "session.execution.succeeded",
    "session.execution.failed",
    "session.execution.interrupted",
    "session.deleted",
  ]
  while (!signal.aborted) {
    try {
      for await (const ev of ctx.event.subscribe({ types, signal })) {
        const d = ev?.data ?? {}
        if (!d.sessionID) continue
        if (ev.type !== "session.reasoning.delta") {
          watch.forget(d.sessionID)
          continue
        }
        const block = `${d.assistantMessageID}/${d.ordinal}`
        const loop = watch.feed(d.sessionID, block, String(d.delta ?? ""))
        if (!loop || handled.has(block)) continue
        if (handled.size > 1000) handled.clear()
        handled.add(block)
        void onLoop(d.sessionID, loop)
      }
    } catch (err: any) {
      if (!signal.aborted) log(`event stream error: ${String(err?.message ?? err).slice(0, 200)}`)
    }
    if (!signal.aborted) await new Promise((r) => setTimeout(r, 2000)) // the stream ended: connect again
  }
}
