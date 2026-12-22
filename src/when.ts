import type { Trigger } from "./trigger.ts"
import { parseWhen } from "./utils/time.ts"

export interface Claim {
  readonly trigger: Trigger
  readonly rest: string
}

const SPLIT = /\s+/

const SESSION_ID = /^ses_[0-9a-z-]{16,}$/i

export async function claimTrigger(
  input: string,
  list: () => Promise<readonly { id: string; title?: string }[]>,
): Promise<Claim | undefined> {
  const parts = input.trim().split(SPLIT).filter(Boolean)
  for (let count = parts.length; count > 0; count--) {
    try {
      return {
        trigger: { kind: "time", at: parseWhen(parts.slice(0, count).join(" ")) },
        rest: parts.slice(count).join(" "),
      }
    } catch {}
  }
  if (!parts.length) return undefined
  const sessions = await list()
  for (let count = parts.length; count > 0; count--) {
    const value = parts.slice(0, count).join(" ").toLowerCase()
    const pool = value.startsWith("ses_")
      ? sessions.filter((session) => session.id.toLowerCase().startsWith(value))
      : sessions.filter((session) => (session.title ?? "").trim().toLowerCase() === value)
    if (pool.length > 1) return undefined
    const match = pool[0]
    if (match) return { trigger: { kind: "session.idle", sessionID: match.id }, rest: parts.slice(count).join(" ") }
  }
  const [first = "", ...rest] = parts
  const value = first.toLowerCase()
  if (!SESSION_ID.test(value)) return undefined
  if (sessions.filter((session) => session.id.toLowerCase().startsWith(value)).length > 1) return undefined
  return { trigger: { kind: "session.idle", sessionID: first }, rest: rest.join(" ") }
}
