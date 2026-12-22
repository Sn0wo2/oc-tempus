import { Model } from "@opencode/schema/model"

import type { ModelSelection } from "../rpc.ts"

const FLAG = "--model"
const WHITESPACE = /\s+/

export const formatModelSelection = (model: ModelSelection) =>
  `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`

export const parseModelSelection = (value: string): ModelSelection => {
  const ref = Model.Ref.parse(value)
  return {
    providerID: ref.providerID,
    id: ref.id,
    variant: ref.variant ?? null,
  }
}

export function extractModelFlag(input: string): { input: string; model?: ModelSelection; error?: string } {
  let modelValue: string | undefined
  const rest: string[] = []
  const tokens = input.trim().split(WHITESPACE).filter(Boolean)

  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]
    if (!token) continue
    if (token === FLAG || token.startsWith(`${FLAG}=`)) {
      const value = token === FLAG ? (tokens[index + 1] ?? "") : token.slice(FLAG.length + 1)
      if (!value) return { input: "", error: `--model needs a value in provider/model[#variant] format.` }
      if (modelValue !== undefined) return { input: "", error: `--model can only be set once.` }
      modelValue = value
      if (token === FLAG) index++
      continue
    }
    rest.push(token)
  }

  if (modelValue === undefined) return { input: rest.join(" ") }
  try {
    return { input: rest.join(" "), model: parseModelSelection(modelValue) }
  } catch {
    return { input: "", error: `--model must use the format provider/model[#variant], got "${modelValue}".` }
  }
}
