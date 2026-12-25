#!/usr/bin/env node
/**
 * Repeatable RTK compatibility & filtering benchmark (probe-only).
 *
 * What it does:
 *   1. Probes `rtk rewrite -- <command>` via argv (never through a shell)
 *      for the sample matrix: git status/log/diff, npm test, cargo test,
 *      rg, Get-ChildItem, compound pipes, RTK_DISABLED, leading `--help`.
 *      SAMPLE COMMANDS ARE NEVER EXECUTED — only `rtk rewrite` is called.
 *      `RTK_REWRITE_HOST` is stripped from the child env and every probe is
 *      run twice to verify the plugin's no-cache contract (rule hot-edit
 *      probe in a temporary project checks allow/deny immediately).
 *   2. Benchmarks `rtk pipe` on deterministic synthetic fixtures that
 *      represent typical verbose outputs (git-status paths, compiler
 *      warnings, numbered list logs). These fixtures are piped directly
 *      into `rtk pipe` via stdin — sample shell commands are still NOT
 *      executed. Fixture savings are measured in UTF-8 bytes (and reported
 *      with bytes-per-token estimates at 4 B/token, explicitly labeled as an
 *      estimate, not a tokenizer count).
 *
 * Options:
 *   --json          Print one JSON document on stdout (table suppressed).
 *   --no-bench      Run rewrite probes only (skip `rtk pipe` fixtures).
 *   --timeout <ms>  Per-spawn timeout in ms (default 10000).
 *
 * Exit code: 1 if the local rtk violates the compatibility contract or
 * `rtk` is missing/unusable; 0 otherwise. Sample rewrites are NOT required
 * to succeed — rtk is allowed to pass any sample through (exit 1).
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { verifyRewrite } from '../lib/verify.js'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))

function parseArgs(argv) {
  const out = { json: false, bench: true, timeoutMs: 10000 }
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--json') out.json = true
    else if (argv[i] === '--no-bench') out.bench = false
    else if (argv[i] === '--timeout' && argv[i + 1]) {
      const n = Number(argv[i + 1])
      if (Number.isFinite(n) && n > 0) out.timeoutMs = n
      i += 1
    }
  }
  return out
}

function cleanEnv() {
  const env = { ...process.env }
  delete env.RTK_REWRITE_HOST
  return env
}

function runArgv(argv, { cwd = repoRoot, input, timeoutMs } = {}) {
  const started = process.hrtime.bigint()
  const res = spawnSync(argv[0], argv.slice(1), {
    cwd,
    input,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    timeout: timeoutMs,
    env: cleanEnv(),
    windowsHide: true
  })
  const durationMs = Number(process.hrtime.bigint() - started) / 1e6
  return {
    exitCode: typeof res.status === 'number' ? res.status : null,
    signal: res.signal ?? null,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    error: res.error ? String(res.error.message || res.error) : null,
    durationMs: Math.round(durationMs * 100) / 100
  }
}

const SAMPLE_MATRIX = [
  { group: 'git', command: 'git status' },
  { group: 'git', command: 'git status --short' },
  { group: 'git', command: 'git log --oneline -20' },
  { group: 'git', command: 'git diff --stat' },
  { group: 'npm', command: 'npm test' },
  { group: 'npx', command: 'npx tsc --noEmit' },
  { group: 'npx', command: 'npx eslint src/' },
  { group: 'npx', command: 'npx vitest run' },
  { group: 'pnpm', command: 'pnpm exec tsc --noEmit' },
  { group: 'read', command: 'cat package.json' },
  { group: 'read', command: 'head -n 20 README.md' },
  { group: 'read', command: 'tail -n 20 README.md' },
  { group: 'cargo', command: 'cargo test' },
  { group: 'search', command: 'rg function lib/' },
  { group: 'powershell', command: 'Get-ChildItem -Recurse -File' },
  { group: 'pipe', command: 'git log --oneline -50 | head -20' },
  { group: 'compound', command: 'git status && git diff --stat' },
  { group: 'escape-hatch', command: 'RTK_DISABLED=1 git status' },
  { group: 'leading-flag', command: '--help' }
]

const BYTE_PER_TOKEN_ESTIMATE = 4

function fixtures() {
  return [
    {
      name: 'git-status-short-paths',
      // Note: `rtk pipe` auto-detection is extension/format-sensitive (some
      // extensions pass through unchanged); `.txt` paths match its status filter.
      source: 'synthetic `M src/fileNNN.txt` lines (300)',
      text: Array.from({ length: 300 }, (_, i) => `M src/file${String(i).padStart(3, '0')}.txt`).join('\n') + '\n'
    },
    {
      name: 'compiler-warnings',
      source: 'synthetic rustc unused-variable warning blocks (200)',
      text: Array.from(
        { length: 200 },
        (_, i) =>
          `warning: unused variable: \`x${i}\`\n --> src/main.rs:${i}:9\n  |\n${i} |     let x${i} = ${i};\n  |         ^\n  |\n  = note: #[warn(unused_variables)] on by default\n`
      ).join('\n')
    },
    {
      name: 'numbered-repeat-list',
      source: 'synthetic `DIR src/pkg/subN` repeated lines (400)',
      text: Array.from({ length: 400 }, (_, i) => `DIR src/pkg/subdir/module_${i}.ts`).join('\n') + '\n'
    }
  ]
}

function percentReduction(inBytes, outBytes) {
  if (inBytes <= 0) return 0
  return Math.round(((inBytes - outBytes) / inBytes) * 10000) / 100
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  const ver = runArgv(['rtk', '--version'], { timeoutMs: opts.timeoutMs })
  if (ver.exitCode !== 0) {
    console.error('dsh-rtk compat-bench: `rtk --version` failed or is not on PATH. Nothing else was run.')
    process.exit(1)
  }
  const versionText = ver.stdout.trim() || ver.stderr.trim()

  const failures = []
  const samples = SAMPLE_MATRIX.map((entry) => {
    const r1 = runArgv(['rtk', 'rewrite', '--', entry.command], { timeoutMs: opts.timeoutMs })
    const r2 = runArgv(['rtk', 'rewrite', '--', entry.command], { timeoutMs: opts.timeoutMs })
    const proposal = r1.stdout.trim()
    const deterministic =
      r1.exitCode === r2.exitCode && proposal === r2.stdout.trim() && r1.stderr === r2.stderr
    if (!deterministic) {
      failures.push(`non-deterministic rewrite for ${JSON.stringify(entry.command)}: ${r1.exitCode}/${r2.exitCode}`)
    }
    if (r1.exitCode === 2 && r1.stderr.length === 0 && proposal !== '') {
      failures.push(`exit 2 produced stdout for ${JSON.stringify(entry.command)}`)
    }

    let semanticOk = null
    if (proposal && (r1.exitCode === 0 || r1.exitCode === 3)) {
      semanticOk = verifyRewrite(entry.command, proposal).ok
      if (!semanticOk) {
        failures.push(`semantic guard rejected rtk proposal for ${JSON.stringify(entry.command)} -> ${proposal}`)
      }
    }
    if (entry.group === 'leading-flag' && (proposal.includes('Usage:') || r1.exitCode !== 1)) {
      failures.push(`leading --help must not return rtk help/exit != 1, got exit=${r1.exitCode} out=${proposal.slice(0, 80)}`)
    }
    if (entry.group === 'escape-hatch' && proposal !== '') {
      failures.push(`RTK_DISABLED=1 must pass through without stdout rewrite, got ${JSON.stringify(proposal)}`)
    }

    return {
      group: entry.group,
      command: entry.command,
      executed: false,
      exitCode: r1.exitCode,
      proposal: proposal || null,
      stderr: r1.stderr.trim() || null,
      deterministicAcrossTwoCalls: deterministic,
      semanticGuardOk: semanticOk,
      probeDurationMs: [r1.durationMs, r2.durationMs],
      avgProbeMs: Math.round(((r1.durationMs + r2.durationMs) / 2) * 100) / 100
    }
  })

  // Project-rule hot-edit probe (allow -> deny on the same command text, no cache).
  const ruleDir = mkdtempSync(join(tmpdir(), 'dsh-rtk-compat-'))
  let ruleProbe = null
  try {
    mkdirSync(join(ruleDir, '.claude'), { recursive: true })
    writeFileSync(join(ruleDir, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: ['Bash(git status)'] } }))
    const allowRes = runArgv(['rtk', 'rewrite', '--', 'git status'], { cwd: ruleDir, timeoutMs: opts.timeoutMs })
    writeFileSync(join(ruleDir, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: ['Bash(git status)'] } }))
    const denyRes = runArgv(['rtk', 'rewrite', '--', 'git status'], { cwd: ruleDir, timeoutMs: opts.timeoutMs })
    ruleProbe = {
      executed: false,
      allowExit: allowRes.exitCode,
      denyExit: denyRes.exitCode,
      ok: allowRes.exitCode === 0 && denyRes.exitCode === 2
    }
    if (!ruleProbe.ok) {
      failures.push(`project allow/deny rule probe failed: allow=${allowRes.exitCode}, deny=${denyRes.exitCode}`)
    }
  } finally {
    rmSync(ruleDir, { recursive: true, force: true })
  }

  const benchResults = []
  if (opts.bench) {
    for (const fixture of fixtures()) {
      const run1 = runArgv(['rtk', 'pipe'], { input: fixture.text, timeoutMs: opts.timeoutMs })
      const run2 = runArgv(['rtk', 'pipe'], { input: fixture.text, timeoutMs: opts.timeoutMs })
      if (run1.exitCode !== 0 || run2.exitCode !== 0) {
        failures.push(`rtk pipe failed on fixture ${fixture.name}: exit=${run1.exitCode}/${run2.exitCode} ${run1.stderr}`)
        continue
      }
      const inBytes = Buffer.byteLength(fixture.text, 'utf8')
      const outBytes = Buffer.byteLength(run1.stdout, 'utf8')
      benchResults.push({
        fixture: fixture.name,
        source: fixture.source,
        executedCommand: false,
        inputBytes: inBytes,
        outputBytes: outBytes,
        savedBytes: inBytes - outBytes,
        savedPercent: percentReduction(inBytes, outBytes),
        estimatedTokensBefore: Math.round(inBytes / BYTE_PER_TOKEN_ESTIMATE),
        estimatedTokensAfter: Math.round(outBytes / BYTE_PER_TOKEN_ESTIMATE),
        durationMs: [run1.durationMs, run2.durationMs],
        avgDurationMs: Math.round(((run1.durationMs + run2.durationMs) / 2) * 100) / 100,
        hasRecallHash: /rtk recall [0-9a-f]{4,64}/i.test(run1.stdout)
      })
    }
  }

  const report = {
    scope: 'probe-only (sample commands are NEVER executed; pipe benchmark uses synthetic stdin fixtures only)',
    rtkVersion: versionText,
    nodeVersion: process.version,
    samples,
    ruleHotEditProbe: ruleProbe,
    pipeBenchmark: benchResults,
    failures
  }

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else {
    console.log(`RTK compatibility & pipe benchmark — ${versionText} (node ${process.version})`)
    console.log('Scope: PROBE-ONLY. Sample shell commands are NEVER executed; `rtk pipe` runs on synthetic stdin fixtures.\n')
    console.log('group          command                              exit  proposal                                         sem   avgProbeMs')
    for (const s of samples) {
      const prop = (s.proposal ?? '-') + (s.stderr ? ' [stderr]' : '')
      console.log(
        `${s.group.padEnd(14)} ${s.command.padEnd(36).slice(0, 36)} ${String(s.exitCode).padEnd(5)} ${prop.padEnd(48).slice(0, 48)} ${String(s.semanticGuardOk ?? '-').padEnd(5)} ${s.avgProbeMs}`
      )
    }
    if (ruleProbe) {
      console.log(`\nProject rule hot-edit probe (allow -> deny, same command): allow exit=${ruleProbe.allowExit}, deny exit=${ruleProbe.denyExit}, ok=${ruleProbe.ok}`)
    }
    if (benchResults.length > 0) {
      console.log('\n`rtk pipe` fixture benchmark (UTF-8 bytes; tokens estimated at ~4 B/token):')
      console.log('fixture                     in(B)   out(B)  saved(B)  saved%    estTokB->A       avgPipeMs  recallHash')
      for (const b of benchResults) {
        console.log(
          `${b.fixture.padEnd(27)} ${String(b.inputBytes).padStart(7)} ${String(b.outputBytes).padStart(8)} ${String(b.savedBytes).padStart(9)} ${String(b.savedPercent).padStart(8)}% ${`${b.estimatedTokensBefore}->${b.estimatedTokensAfter}`.padEnd(17)} ${String(b.avgDurationMs).padEnd(10)} ${b.hasRecallHash}`
        )
      }
    }
    if (failures.length > 0) {
      console.error('\nCompatibility failures:')
      for (const f of failures) console.error(`  - ${f}`)
    } else {
      console.log('\nCompatibility probes passed.')
    }
  }

  if (failures.length > 0) process.exit(1)
}

main()
