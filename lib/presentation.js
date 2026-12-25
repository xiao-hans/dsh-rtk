/**
 * DSH 0.3.0-rc.5 tool-card presentation helpers (`presentCall` / `presentResult`).
 *
 * Pure functions with zero runtime dependencies. Hosts without UI presentation
 * support simply ignore these properties on the registered tool definition.
 */

function singleTextBlock(result) {
  const content = result?.content
  if (!Array.isArray(content) || content.length !== 1) return undefined
  const block = content[0]
  return block && block.type === 'text' && typeof block.text === 'string' ? block.text : undefined
}

export function presentRtkCall(args) {
  const raw = typeof args?.command === 'string' ? args.command.trim() : ''
  const title = raw ? (/^rtk\s/i.test(raw) ? raw : `rtk ${raw}`) : 'rtk'
  return {
    card: 'terminal',
    title,
    ...(typeof args?.description === 'string' && args.description.length > 0 ? { description: args.description } : {}),
    ...(typeof args?.workdir === 'string' && args.workdir.length > 0 ? { cwd: args.workdir } : {})
  }
}

/**
 * Parse trailing `[killed by signal: SIG]` or `[exit code: N]` markers emitted
 * by `renderForeground`, matching `@deepseek-ai/dsh-shell`'s `parseExitStatus`.
 */
function parseExitStatus(text) {
  const signal = /(?:^|\n)\[killed by signal: ([^\]\n]+)\]$/.exec(text)
  if (signal?.[1] !== undefined) {
    return { body: text.slice(0, signal.index), signal: signal[1] }
  }
  const exit = /(?:^|\n)\[exit code: (-?\d+)\]$/.exec(text)
  if (exit?.[1] !== undefined) {
    return { body: text.slice(0, exit.index), exitCode: Number(exit[1]) }
  }
  return { body: text, exitCode: 0 }
}

export function presentTerminalResult(_args, result) {
  const text = singleTextBlock(result)
  if (text === undefined) return undefined
  if (result?.isError) {
    return {
      card: 'generic',
      content: [{ type: 'text', text: `\`\`\`console\n${text.replace(/\n+$/, '')}\n\`\`\`` }]
    }
  }
  const parsed = parseExitStatus(text)
  if (parsed.signal !== undefined) {
    return {
      card: 'terminal',
      output: parsed.body,
      signal: parsed.signal
    }
  }
  const explicitExit =
    typeof result?.meta?.exitCode === 'number'
      ? result.meta.exitCode
      : (typeof result?.value?.exitCode === 'number' ? result.value.exitCode : undefined)
  return {
    card: 'terminal',
    output: parsed.body,
    exitCode: parsed.exitCode !== 0 ? parsed.exitCode : (explicitExit ?? 0)
  }
}

export function presentStatsCall(args) {
  const action = typeof args?.action === 'string' && args.action.length > 0 ? args.action : 'gain'
  return {
    card: 'generic',
    title: `RTK stats · ${action}`,
    kind: 'read',
    rawInput: JSON.stringify(args ?? {})
  }
}

export function presentRecallCall(args) {
  const title = args?.list === true ? 'RTK recall · list' : `RTK recall · ${String(args?.hash ?? '')}`
  return {
    card: 'generic',
    title,
    kind: 'read',
    rawInput: JSON.stringify(args ?? {})
  }
}

export function presentGenericResult(_args, result) {
  const text = singleTextBlock(result)
  if (text === undefined) return undefined
  return {
    card: 'generic',
    content: [{ type: 'text', text }]
  }
}
