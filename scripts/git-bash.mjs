/**
 * Git Bash (MSYS) discovery for live verification.
 *
 * On Windows, `bash` on PATH or in `C:\Windows\System32\bash.exe` may be WSL:
 * WSL runs a Linux distro where the Windows `rtk.exe` is absent, so a bare
 * `echo ok` succeeds while `rtk rewrite` inside bash fails. These helpers
 * derive Git's MSYS `bin/bash.exe` from the Git installation location and
 * verify with a real probe that `rtk` resolves and runs inside that bash.
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, dirname, join, resolve } from 'node:path'

/** True for Windows System32 / Sysnative bash.exe (WSL launcher), never Git Bash. */
export function isWslSystemBash(candidate) {
  if (!candidate || typeof candidate !== 'string') return false
  const p = candidate.trim().replaceAll('/', '\\')
  if (/^[a-z]:\\windows\\(system32|sysnative)\\bash\.exe$/i.test(p)) return true
  return /^\\\\[^\\]+\\[^\\]+\\windows\\(system32|sysnative)\\bash\.exe$/i.test(p)
}

/**
 * Pure candidate derivation from git executable paths.
 * Handles `D:\Git\cmd\git.exe`, `D:\Git\mingw64\bin\git.exe`, `D:\Git\bin\git.exe`
 * and POSIX `/usr/bin/git` layouts without hardcoding drive letters.
 *
 * @param {string[]} gitPaths
 * @param {{ platform?: string }} [options]
 * @returns {string[]}
 */
export function deriveGitBashCandidates(gitPaths, { platform = process.platform } = {}) {
  const out = []
  const push = (candidate) => {
    if (!candidate) return
    if (platform === 'win32' && isWslSystemBash(candidate)) return
    if (!out.some((c) => c.toLowerCase() === candidate.toLowerCase())) out.push(candidate)
  }

  for (const raw of Array.isArray(gitPaths) ? gitPaths : []) {
    if (typeof raw !== 'string' || !raw.trim()) continue
    let dir = dirname(resolve(raw.trim()))
    for (let depth = 0; depth < 4; depth += 1) {
      if (platform === 'win32') {
        push(join(dir, 'bin', 'bash.exe'))
        push(join(dir, 'usr', 'bin', 'bash.exe'))
      } else {
        push(join(dir, 'bin', 'bash'))
      }
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  return out
}

function listGitExecutables(spawn, env, platform) {
  const probeCmd = platform === 'win32' ? 'where' : 'which'
  const probeArgs = ['git']
  try {
    const res = spawn(probeCmd, probeArgs, { encoding: 'utf8', env, windowsHide: true, timeout: 10000 })
    if (res && res.status === 0 && typeof res.stdout === 'string') {
      return res.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && !line.includes('('))
    }
  } catch {
    // Fall through to PATH inspection below.
  }
  const gitName = platform === 'win32' ? 'git.exe' : 'git'
  return String(env?.PATH || '')
    .split(delimiter)
    .filter(Boolean)
    .map((dir) => join(dir, gitName))
    .filter((candidate) => {
      try {
        return existsSync(candidate)
      } catch {
        return false
      }
    })
}

/**
 * Find an absolute Git Bash executable in which `rtk` actually runs.
 * Returns `{ bashPath, rtkVersion }` or `null` when unavailable (never falls
 * back to System32 WSL bash silently counting as a pass).
 */
export function findGitBashWithRtk({ spawn = spawnSync, env = process.env, platform = process.platform, exists = existsSync } = {}) {
  const gitPaths = listGitExecutables(spawn, env, platform)
  const candidates = deriveGitBashCandidates(gitPaths, { platform })
  // On POSIX, also consider `bash` from PATH as a secondary candidate.
  if (platform !== 'win32') {
    for (const dir of String(env?.PATH || '').split(delimiter).filter(Boolean)) {
      const candidate = join(dir, 'bash')
      if (!candidates.includes(candidate)) candidates.push(candidate)
    }
  }
  for (const bashPath of candidates) {
    try {
      if (!exists(bashPath)) continue
      const probe = spawn(bashPath, ['-c', 'command -v rtk >/dev/null 2>&1 && rtk --version'], {
        encoding: 'utf8',
        env,
        windowsHide: true,
        timeout: 15000
      })
      const stdout = typeof probe?.stdout === 'string' ? probe.stdout.trim() : ''
      if (probe && probe.status === 0 && /rtk\s+\d/i.test(stdout)) {
        return { bashPath, rtkVersion: stdout }
      }
    } catch {
      // Try next candidate.
    }
  }
  return null
}
