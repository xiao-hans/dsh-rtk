import { isAbsolute, resolve } from 'node:path'
import { resolveSandboxPolicy, resolveWorkspaceRoot, runShellForeground, withRtkDbEnv } from './rewrite.js'
import { canonicalResult, renderForeground } from './pwsh-tool.js'
import { FOREGROUND_OUTPUT_SCHEMA } from './foreground-schema.js'

function resolveWorkdir(modelWorkdir, exec) {
  const headerCwd = exec.agent?.session.header.cwd
  if (modelWorkdir === undefined) return headerCwd
  if (headerCwd !== undefined && !isAbsolute(modelWorkdir)) return resolve(headerCwd, modelWorkdir)
  return modelWorkdir
}

function validateArgs(args) {
  if (typeof args.command !== 'string' || args.command.trim().length === 0) {
    throw new Error('invalid command: expected a non-empty string')
  }
  if (typeof args.description !== 'string' || args.description.trim().length === 0) {
    throw new Error('invalid description: expected a non-empty string')
  }
  if (args.timeoutMs !== undefined && (!Number.isFinite(args.timeoutMs) || args.timeoutMs <= 0)) {
    throw new Error(`invalid timeoutMs: expected a positive number, got ${JSON.stringify(args.timeoutMs)}`)
  }
}

/**
 * Register the dedicated `rtk` tool.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - context to register on.
 * @param {{ shell: object, shellEnv: object, subprocess?: object, sandboxPolicy?: (() => object | undefined) | object }} services
 *   Runtime services captured once from the apply context, so the execute
 *   closure never has to resolve services from a possibly-unscoped agent ctx.
 */
export function registerRtkTool(ctx, services) {
  const { shell, shellEnv, sandboxPolicy, dedicatedRedirect = true } = services
  ctx.tools.register({
    name: 'rtk',
    description: 'Run a command through RTK (Rust Token Killer) to reduce token usage. Pass the command without the `rtk` prefix, e.g. "git status".',
    parameters: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: 'The command to run through RTK, e.g. "git status", "find . -maxdepth 2", "read src/main.rs".'
        },
        description: {
          type: 'string',
          description: 'Clear, concise description of what this command does in active voice, 5-10 words (shown in the UI).'
        },
        timeoutMs: {
          type: 'number',
          description: 'Timeout in milliseconds. The executor applies its configured default and cap, and kills the command on expiry.'
        },
        workdir: {
          type: 'string',
          description: 'Working directory for this command. Defaults to the session workspace; a relative path is resolved against it.'
        }
      },
      required: ['command', 'description']
    },
    output: {
      schema: FOREGROUND_OUTPUT_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: renderForeground(value)
      }]
    },
    async execute(args, exec) {
      validateArgs(args)

      const workdir = resolveWorkdir(args.workdir, exec)
      const dshEnv = shellEnv?.collect(exec) ?? {}
      const policy = resolveSandboxPolicy(sandboxPolicy, exec)

      const base = args.command.trim()
      const rtkCommand = /^rtk\s/i.test(base) ? base : `rtk ${base}`
      const command = dedicatedRedirect
        ? withRtkDbEnv(rtkCommand, {
            disabledWarning: true,
            workspaceRoot: resolveWorkspaceRoot(policy, exec),
            sandboxMode: policy?.mode,
            cmdCrossCheck: policy?.mode === 'workspace-write'
          })
        : rtkCommand

      const request = {
        command,
        ...(workdir !== undefined ? { workdir } : {}),
        ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
        dshEnv,
        signal: exec.signal,
        ...(policy === undefined ? {} : { sandboxPolicy: policy })
      }

      const result = await runShellForeground(shell, request)
      return canonicalResult(result)
    }
  })
}
