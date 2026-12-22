import { Plugin } from "@opencode/plugin"
import { Goal } from "@opencode/schema/goal"

import { type Job, type ModelSelection, parseJob, Tempus } from "./rpc.ts"
import { isRunnable, isSessionIdleTrigger, isTimeTrigger, type Trigger } from "./trigger.ts"
import { errorMessage } from "./utils/error.ts"
import { extractModelFlag, formatModelSelection } from "./utils/model.ts"
import { splitFirstToken } from "./utils/text.ts"
import { claimTrigger } from "./when.ts"

const tempusPrefix = /^\/tempus(?:\s+|$)/

export default Plugin.define({
  id: "oc-tempus",
  async setup(ctx) {
    const prefix = `jobs/${encodeURIComponent(ctx.location.directory)}/`
    const jobs = new Map<string, Job>()
    const frozen = new Map<string, Job>()
    const parents = new Map<string, string | undefined>()
    const controller = new AbortController()
    const goals = ctx.rpc(Goal.Definition)
    const watches = new Map<string, () => void>()
    const active = new Set<string>()
    let retryAt: number | undefined
    let stopped = false
    let changed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let queue = Promise.resolve()

    type Wake = { kind: "time" } | { kind: "session.idle"; sessionID: string }

    function exclusive<T>(run: () => Promise<T> | T) {
      const result = queue.then(() => {
        if (stopped) throw new Error("Session timer is stopping; reconnect and try again.")
        return run()
      })
      queue = result.then(
        () => {},
        () => {},
      )
      return result
    }

    const track = (job: Job) => {
      changed = true
      jobs.set(job.id, job)
      if (job.kind === "freeze") frozen.set(job.sessionID, job)
    }

    const save = async (job: Job) => {
      await ctx.storage.set(prefix + job.id, job)
      track(job)
    }

    async function remove(job: Job) {
      await ctx.storage.remove(prefix + job.id)
      changed = true
      jobs.delete(job.id)
      if (frozen.get(job.sessionID)?.id === job.id) frozen.delete(job.sessionID)
    }

    async function findFreeze(sessionID: string, ignore?: string) {
      let current: string | undefined = sessionID
      while (current && frozen.size) {
        const job = frozen.get(current)
        if (job && job.id !== ignore) return job
        if (!parents.has(current)) parents.set(current, (await ctx.session.get({ sessionID: current })).parentID)
        current = parents.get(current)
      }
      return undefined
    }

    async function gate(sessionID: string) {
      const job = await findFreeze(sessionID)
      if (!job) return
      const until = isTimeTrigger(job.trigger)
        ? `until ${new Date(job.trigger.at).toISOString()}`
        : isSessionIdleTrigger(job.trigger)
          ? `until session ${job.trigger.sessionID} goes idle`
          : `until its ${job.trigger.kind} event fires`
      throw new Error(`Session frozen ${until} (task ${job.id}). Open the Tempus task list to resume or cancel.`)
    }

    async function interruptTree(sessionID: string) {
      const sessions = [sessionID]
      for (const id of sessions) {
        await ctx.session.interrupt({ sessionID: id, resume: false })
        let cursor: string | undefined
        do {
          const page = await ctx.session.list({ parentID: id, limit: 100, ...(cursor ? { cursor } : {}) })
          sessions.push(...page.data.map((session) => session.id))
          cursor = page.cursor.next ?? undefined
        } while (cursor)
      }
    }

    async function validateCommand(text: string) {
      if (!text.startsWith("/")) return
      const [name] = splitFirstToken(text.slice(1))
      const commands = await ctx.command.list({ location: { directory: ctx.location.directory } })
      if (!commands.data.some((command) => command.name === name))
        throw new Error(`/${name} is not a registered server command. Schedule plain task text instead.`)
    }

    async function validateModel(model: ModelSelection | undefined) {
      if (!model) return
      const models = await ctx.model.list({ location: { directory: ctx.location.directory } })
      const info = models.data.find(
        (candidate) => candidate.providerID === model.providerID && candidate.id === model.id,
      )
      if (!info) throw new Error(`Model ${formatModelSelection(model)} is not available.`)
      const { variant } = model
      if (variant && variant !== "default" && !info.variants.some((candidate) => candidate.id === variant))
        throw new Error(`Variant ${variant} is not available for ${formatModelSelection(model)}.`)
    }

    async function plannedSession(sessionID: string) {
      let after: string | undefined
      do {
        const page = await ctx.storage.scan({ prefix: "jobs/", limit: 100, ...(after ? { after } : {}) })
        for (const entry of page.entries) {
          let job: Job
          try {
            job = parseJob(entry.value)
          } catch {
            continue
          }
          if (
            job.kind === "new" &&
            !job.sessionCreated &&
            job.sessionID === sessionID &&
            entry.key.endsWith(`/${job.id}`) &&
            (job.status === "scheduled" || job.status === "waiting")
          )
            return true
        }
        after = page.next
      } while (after)
      return false
    }

    async function validateTrigger(trigger: Trigger) {
      if (isTimeTrigger(trigger)) {
        if (trigger.at <= Date.now()) throw new Error("Choose a future time.")
        return
      }
      if (isSessionIdleTrigger(trigger)) {
        try {
          await ctx.session.get({ sessionID: trigger.sessionID })
        } catch (error) {
          if (!(await plannedSession(trigger.sessionID))) {
            const detail = errorMessage(error)
            throw new Error(
              `Session ${trigger.sessionID} does not exist and no pending task will create it${
                detail ? ` (${detail})` : ""
              }; schedule the task that creates it first.`,
              { cause: error },
            )
          }
        }
        return
      }
      throw new Error(`Unsupported event kind "${trigger.kind}". This server knows: time, session.idle.`)
    }

    async function listSessions() {
      const sessions = new Map<string, { id: string; title?: string }>()
      let cursor: string | undefined
      do {
        const page = await ctx.session.list({ limit: 100, ...(cursor ? { cursor } : {}) })
        for (const session of page.data)
          sessions.set(session.id, { id: session.id, ...(session.title ? { title: session.title } : {}) })
        cursor = page.cursor.next ?? undefined
      } while (cursor)
      for (const job of jobs.values()) {
        if (job.kind === "new" && !job.sessionCreated && (job.status === "scheduled" || job.status === "waiting"))
          sessions.set(job.sessionID, { id: job.sessionID })
      }
      return [...sessions.values()]
    }

    async function resolve(input: string) {
      const selection = extractModelFlag(input)
      if (selection.error) throw new Error(selection.error)
      const claim = await claimTrigger(selection.input, listSessions)
      return { trigger: claim?.trigger ?? null, text: claim?.rest ?? selection.input, model: selection.model ?? null }
    }

    let after: string | undefined
    do {
      const page = await ctx.storage.scan({ prefix, limit: 100, ...(after ? { after } : {}) })
      for (const entry of page.entries) {
        let job: Job
        try {
          job = parseJob(entry.value)
          if (entry.key !== prefix + job.id) throw new Error(`key does not match job id ${job.id}`)
        } catch (error) {
          console.error("oc-tempus: skipping unreadable stored job:", entry.key, errorMessage(error))
          continue
        }
        if (job.status === "delivering") {
          await save({
            ...job,
            status: "failed",
            error: "The service stopped during delivery. Check the session, then resume explicitly if needed.",
          })
        } else {
          track(job)
        }
      }
      after = page.next
    } while (after)

    function watchSession(sessionID: string) {
      const abort = new AbortController()
      let dead = false
      let retry: ReturnType<typeof setTimeout> | undefined
      const probe = async () => {
        try {
          await ctx.session.wait({ sessionID }, { signal: abort.signal })
        } catch {
          if (!(dead || stopped)) retry = setTimeout(() => void probe(), 30_000)
          return
        }
        if (!(dead || stopped)) drain({ kind: "session.idle", sessionID })
      }
      void probe()
      return () => {
        dead = true
        clearTimeout(retry)
        abort.abort()
      }
    }

    function arm() {
      clearTimeout(timer)
      timer = undefined
      for (const stop of watches.values()) stop()
      watches.clear()
      if (stopped) return
      if (changed) {
        changed = false
        void rpc.events.emit("changed", {}).catch((error) => console.error("oc-tempus:", error))
      }
      const retrying = retryAt !== undefined && retryAt > Date.now()
      let dueAt = retrying ? (retryAt ?? Number.POSITIVE_INFINITY) : Number.POSITIVE_INFINITY
      for (const job of jobs.values()) {
        if (job.status !== "scheduled") continue
        if (isTimeTrigger(job.trigger)) {
          if (!retrying) dueAt = Math.min(dueAt, job.trigger.at)
        } else if (isSessionIdleTrigger(job.trigger) && !retrying) {
          watches.set(job.id, watchSession(job.trigger.sessionID))
        }
      }
      if (!Number.isFinite(dueAt)) return
      timer = setTimeout(() => drain({ kind: "time" }), Math.min(2_147_483_647, Math.max(0, dueAt - Date.now())))
    }

    function drain(wake?: Wake) {
      void exclusive(async () => {
        const now = Date.now()
        if (retryAt !== undefined && retryAt > now) return
        const attempted = new Set<string>()
        let retry = false
        let progress = true
        while (progress) {
          progress = false
          const now = Date.now()
          for (const job of Array.from(jobs.values())) {
            const due =
              job.status === "waiting" ||
              (job.status === "scheduled" &&
                (isTimeTrigger(job.trigger)
                  ? job.trigger.at <= now
                  : isSessionIdleTrigger(job.trigger) &&
                    wake?.kind === "session.idle" &&
                    wake.sessionID === job.trigger.sessionID))
            if (!due || attempted.has(job.id)) continue
            if (job.kind === "freeze") {
              const inherited = await findFreeze(job.sessionID, job.id)
              if (inherited) {
                if (job.status !== "waiting") await save({ ...job, status: "waiting" })
                continue
              }
            }
            attempted.add(job.id)
            progress = true
            try {
              await deliver(job)
            } catch (error) {
              const status = jobs.get(job.id)?.status
              if (status === "scheduled" || status === "waiting") retry = true
              if (!stopped) console.error("oc-tempus:", error)
            }
          }
        }
        retryAt = retry ? Date.now() + 30_000 : undefined
      }).then(
        () => arm(),
        (error) => {
          if (!stopped) console.error("oc-tempus:", error)
          retryAt = Date.now() + 30_000
          arm()
        },
      )
    }

    const toModelRef = (model: ModelSelection) => {
      return {
        providerID: model.providerID,
        id: model.id,
        ...(model.variant ? { variant: model.variant } : {}),
      }
    }

    async function notify(job: Job) {
      try {
        await ctx.experimental.push.send({
          id: `oc-tempus:${job.id}`,
          sessionID: job.sessionID,
          title: "Tempus",
          body:
            job.status === "failed"
              ? `Scheduled task failed: ${job.error ?? "unknown error"}`
              : job.kind === "freeze"
                ? "Scheduled session resumed."
                : "Scheduled session started.",
          attention: job.status === "failed",
        })
      } catch (error) {
        console.error("oc-tempus:", error)
      }
    }

    async function deliver(job: Job, model?: ModelSelection) {
      const selected = model ?? job.model
      job = { ...job, status: "delivering", error: null }
      await save(job)
      active.add(job.id)
      try {
        if (job.kind === "new") {
          await validateCommand(job.text)
          if (!job.sessionCreated) {
            await ctx.session.create({
              id: job.sessionID,
              ...(selected ? { model: toModelRef(selected) } : {}),
              title: job.text.slice(0, 100),
              location: { directory: ctx.location.directory },
            })
            job = { ...job, sessionCreated: true }
            await save(job)
          }
        }
        await interruptTree(job.sessionID)
        if (selected) await ctx.session.switchModel({ sessionID: job.sessionID, model: toModelRef(selected) })
        if (frozen.get(job.sessionID)?.id === job.id) frozen.delete(job.sessionID)
        if (job.kind === "freeze") {
          const goal = job.goalID ? await goals.get({ sessionID: job.sessionID }) : null
          const resumeGoal = goal?.id === job.goalID && goal?.status === "paused"
          await ctx.session.synthetic({
            sessionID: job.sessionID,
            id: `msg_${job.id}`,
            text: job.text,
            description: "Scheduled session resume",
            delivery: "queue",
            resume: !resumeGoal,
          })
          if (resumeGoal)
            await ctx.session.command({ sessionID: job.sessionID, name: "goal", text: "resume", delivery: "queue" })
        } else if (job.text.startsWith("/")) {
          const [name, text] = splitFirstToken(job.text.slice(1))
          await ctx.session.command({ sessionID: job.sessionID, name, text, delivery: "queue" })
        } else {
          await ctx.session.prompt({
            sessionID: job.sessionID,
            id: `msg_${job.id}`,
            text: job.text,
            delivery: "queue",
            resume: true,
          })
        }
        await remove(job)
      } catch (error) {
        const failed: Job = { ...job, status: "failed", error: errorMessage(error) }
        await save(failed)
        if (job.kind === "freeze") {
          await interruptTree(job.sessionID).catch((interruption) => {
            console.error("oc-tempus:", interruption)
          })
        }
        try {
          await rpc.events.emit("failed", failed)
        } catch (emitError) {
          console.error("oc-tempus:", emitError)
        }
        await notify(failed)
        throw error
      } finally {
        active.delete(job.id)
      }
      try {
        await rpc.events.emit("started", job)
      } catch (error) {
        console.error("oc-tempus:", error)
      }
      await notify(job)
      return { started: true, sessionID: job.sessionID }
    }

    async function freezeJob(input: {
      sessionID: string
      trigger: Trigger
      text?: string | undefined
      model?: ModelSelection | undefined
    }) {
      await validateTrigger(input.trigger)
      await validateModel(input.model)
      await ctx.session.get({ sessionID: input.sessionID })
      const previous = frozen.get(input.sessionID)
      const model = input.model ?? previous?.model
      const goal = await goals.get({ sessionID: input.sessionID })
      const job: Job = {
        id: previous?.id ?? crypto.randomUUID(),
        kind: "freeze",
        sessionID: input.sessionID,
        sessionCreated: true,
        goalID: goal?.status === "active" ? goal.id : (previous?.goalID ?? null),
        trigger: input.trigger,
        createdAt: previous?.createdAt ?? Date.now(),
        text: input.text?.trim() || "The scheduled freeze has ended. Continue the unfinished task in this session.",
        status: "scheduled",
        error: null,
        model: model ?? null,
      }
      await save(job)
      arm()
      try {
        await interruptTree(job.sessionID)
      } catch (error) {
        await save({ ...job, status: "failed", error: errorMessage(error) })
        arm()
        throw error
      }
      return job
    }

    async function scheduleJob(input: { trigger: Trigger; text: string; model?: ModelSelection | undefined }) {
      await validateTrigger(input.trigger)
      await validateModel(input.model)
      await validateCommand(input.text)
      const id = crypto.randomUUID()
      const job: Job = {
        id,
        kind: "new",
        sessionID: `ses_${id}`,
        sessionCreated: false,
        goalID: null,
        trigger: input.trigger,
        createdAt: Date.now(),
        text: input.text,
        status: "scheduled",
        error: null,
        model: input.model ?? null,
      }
      await save(job)
      arm()
      return job
    }

    const rpc = await ctx.rpc.register(Tempus, {
      resolve: ({ input }, context) =>
        resolve(input).catch((error) => {
          // oxlint-disable-next-line typescript/only-throw-error
          throw context.error("rejected", errorMessage(error))
        }),
      freeze: (input, context) =>
        exclusive(() => freezeJob(input)).catch((error) => {
          // oxlint-disable-next-line typescript/only-throw-error
          throw context.error("rejected", errorMessage(error))
        }),
      schedule: (input, context) =>
        exclusive(() => scheduleJob(input)).catch((error) => {
          // oxlint-disable-next-line typescript/only-throw-error
          throw context.error("rejected", errorMessage(error))
        }),
      list: () =>
        exclusive(() =>
          Array.from(jobs.values()).sort(
            (left, right) =>
              (isTimeTrigger(left.trigger) ? left.trigger.at : Number.MAX_SAFE_INTEGER) -
              (isTimeTrigger(right.trigger) ? right.trigger.at : Number.MAX_SAFE_INTEGER),
          ),
        ),
      run: (input, context) =>
        exclusive(async () => {
          const job = jobs.get(input.id)
          if (!job || active.has(job.id) || !(input.force || isRunnable(job, Date.now()))) return { started: false }
          const inherited = job.kind === "freeze" ? await findFreeze(job.sessionID, job.id) : undefined
          if (inherited) throw new Error(`The parent session is still frozen (task ${inherited.id}).`)
          await validateModel(input.model)
          const result = await deliver(job, input.model)
          if (job.kind === "freeze") drain()
          else arm()
          return result
        }).catch((error) => {
          // oxlint-disable-next-line typescript/only-throw-error
          throw context.error("rejected", errorMessage(error))
        }),
      cancel: (input) =>
        exclusive(async () => {
          const job = jobs.get(input.id)
          if (!job) return false
          await remove(job)
          if (job.kind === "freeze") drain()
          else arm()
          return true
        }),
    })

    const pending = new Map<string, { sessionID: string; reply: (value: string) => Promise<void> }>()
    const tempus = ctx.rpc(Tempus)
    const command = await ctx.command.transform((editor) => {
      editor.add({
        name: "tempus",
        description: "Manage tasks, freeze this session or schedule a new task",
        execute: async ({ sessionID, prompt }) => {
          const ask = async (
            title: string,
            options: { value: string; label: string; description?: string }[] | undefined,
            reply: (value: string) => Promise<void>,
          ) => {
            if (stopped) return
            const id = `frm_${crypto.randomUUID()}`
            pending.set(id, { sessionID, reply })
            try {
              await ctx.session.form.create({
                sessionID,
                id,
                title: "Tempus",
                fields: [{ type: "string", key: "choice", title, required: true, ...(options && { options }) }],
              })
            } catch (error) {
              pending.delete(id)
              throw error
            }
          }
          const close = { value: "close", label: "Close" }
          const schedule = async (value: string) => {
            const [verb, rest] = splitFirstToken(value)
            const isNew = verb === "new"
            const { trigger, text, model } = await resolve(isNew ? rest : value)
            if (!trigger) throw new Error("Enter a time or session reference, e.g. 3h check progress.")
            if (isNew && !text) throw new Error("A new scheduled task needs prompt text.")
            const options = { trigger, text, model: model ?? undefined }
            await exclusive(() => (isNew ? scheduleJob(options) : freezeJob({ ...options, sessionID })))
          }
          const list = async () => {
            const tasks = await tempus.list({})
            await ask(
              tasks.length ? `Tasks (${tasks.length})` : "No scheduled tasks",
              [
                ...tasks.map((job) => {
                  return {
                    value: job.id,
                    label: `${job.kind} · ${job.status} · ${isTimeTrigger(job.trigger) ? new Date(job.trigger.at).toLocaleString() : isSessionIdleTrigger(job.trigger) ? job.trigger.sessionID : job.trigger.kind}`,
                    description: (job.error || job.text || job.sessionID).slice(0, 160),
                  }
                }),
                close,
              ],
              async (id) => {
                const job = tasks.find((item) => item.id === id)
                if (!job) return
                await ask(
                  job.text.slice(0, 200) || job.sessionID,
                  [close, { value: "run", label: "Run now" }, { value: "cancel", label: "Cancel task" }],
                  async (action) => {
                    if (action === "cancel") {
                      if (!(await tempus.cancel({ id }))) throw new Error("Task no longer available.")
                    } else if (action === "run") {
                      if (!(await tempus.run({ id, force: true })).started)
                        throw new Error("Task could not be started.")
                    } else return
                    await list()
                  },
                )
              },
            )
          }
          const input = prompt.text.trim().replace(tempusPrefix, "")
          if (input === "list") return list()
          if (input === "id") return ask(sessionID, [close], async () => {})
          if (input && input !== "help") return schedule(input)
          await ask(
            [
              "Usage: /tempus <command>",
              "",
              "list · Manage scheduled tasks",
              "id · Show this session’s ID",
              "new <when> <prompt> · Schedule a new session",
              "<when> <prompt> · Freeze this session until then",
            ].join("\n"),
            [close],
            async () => {},
          )
        },
      })
    })
    await ctx.command.reload()

    const hooks = await Promise.all([
      ctx.session.hook("prompt", (event) => gate(event.sessionID)),
      ctx.session.hook("model.request", (event) => gate(event.sessionID)),
      ctx.session.hook("retry", async (event) => {
        if (await findFreeze(event.sessionID)) event.decision = { retry: false }
      }),
    ])

    void (async () => {
      for await (const event of ctx.event.subscribe({
        types: [
          "form.replied",
          "form.cancelled",
          "session.deleted",
          "session.execution.succeeded",
          "session.execution.failed",
          "session.execution.interrupted",
          "session.execution.started",
        ] as const,
        signal: controller.signal,
      })) {
        try {
          if (event.type === "form.replied" || event.type === "form.cancelled") {
            const item = pending.get(event.data.id)
            if (!item || item.sessionID !== event.data.sessionID) continue
            pending.delete(event.data.id)
            if (event.type !== "form.replied") continue
            const { choice } = event.data.answer
            if (typeof choice === "string") {
              void item
                .reply(choice)
                .catch(async (error) => {
                  if (!stopped)
                    await ctx.session.form.create({
                      sessionID: item.sessionID,
                      title: "Tempus",
                      fields: [
                        {
                          type: "string",
                          key: "close",
                          title: errorMessage(error),
                          options: [{ value: "close", label: "Close" }],
                        },
                      ],
                    })
                })
                .catch(console.error)
            }
          } else if (event.type === "session.deleted") {
            for (const [id, item] of pending) if (item.sessionID === event.data.sessionID) pending.delete(id)
            parents.clear()
            await exclusive(async () => {
              for (const job of jobs.values()) {
                if (
                  job.sessionID !== event.data.sessionID &&
                  !(isSessionIdleTrigger(job.trigger) && job.trigger.sessionID === event.data.sessionID)
                )
                  continue
                await remove(job)
              }
            })
            drain()
          } else if (event.type === "session.execution.started") {
            await exclusive(async () => {
              const job = await findFreeze(event.data.sessionID)
              if (job) await ctx.session.interrupt({ sessionID: event.data.sessionID, resume: false })
            })
          } else if (event.type === "session.execution.interrupted") {
            if (event.data.reason !== "shutdown") drain({ kind: "session.idle", sessionID: event.data.sessionID })
          } else if (event.type === "session.execution.succeeded" || event.type === "session.execution.failed") {
            drain({ kind: "session.idle", sessionID: event.data.sessionID })
          }
        } catch (error) {
          if (!stopped) console.error("oc-tempus:", error)
        }
      }
    })().catch((error) => {
      if (!controller.signal.aborted) console.error("oc-tempus:", error)
    })

    for (const job of frozen.values()) {
      try {
        await interruptTree(job.sessionID)
      } catch (error) {
        await save({ ...job, status: "failed", error: errorMessage(error) })
      }
    }
    drain()

    return async () => {
      stopped = true
      clearTimeout(timer)
      controller.abort()
      for (const stop of watches.values()) stop()
      watches.clear()
      await Promise.all(
        Array.from(pending, ([formID, { sessionID }]) =>
          ctx.session.form.cancel({ sessionID, formID }).catch(() => {}),
        ),
      )
      pending.clear()
      await queue
      await Promise.all([rpc.dispose(), command.dispose(), ...hooks.map((hook) => hook.dispose())])
    }
  },
})
