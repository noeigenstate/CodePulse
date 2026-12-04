import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

// Hook processes are launched by CLIs that may never close stdin (or die while
// holding it). These tests keep stdin open on purpose and require every hook to
// leave on its own within a few seconds, so orphaned hooks can never pile up.

const HOOK_BIN = resolve('packages/hooks/bin')
/** Upper bound for "exits on its own"; the hooks' own backstop is 5 seconds. */
const EXIT_LIMIT_MS = 7_000
/** A hook that received complete JSON should not wait for stdin to close. */
const COMPLETE_INPUT_LIMIT_MS = 3_000

const STATUSLINE_INPUT = {
  session_id: 'exit-test-session',
  model: { id: 'claude-opus', display_name: 'Opus' },
  workspace: { current_dir: '/synthetic/exit-project' },
  context_window: { used_percentage: 42, total_input_tokens: 1200, total_output_tokens: 34 },
}

/**
 * Starts a loopback CodePulse stand-in that records forwarded hook events.
 *
 * @returns {Promise<{ url: string, events: any[], close: () => Promise<void> }>}
 */
async function startEventServer() {
  /** @type {any[]} */
  const events = []
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      try {
        events.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        events.push(null)
      }
      res.writeHead(204, { connection: 'close' })
      res.end()
    })
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', () => done(undefined)))
  const address = /** @type {import('node:net').AddressInfo} */ (server.address())
  return {
    url: `http://127.0.0.1:${address.port}`,
    events,
    close: () =>
      new Promise((done) => {
        server.closeAllConnections?.()
        server.close(() => done(undefined))
      }),
  }
}

/**
 * Builds an isolated environment: no real home, credentials or local server.
 *
 * @param {string} url Event server URL.
 * @returns {Promise<NodeJS.ProcessEnv>}
 */
async function isolatedEnv(url) {
  const home = await mkdtemp(join(tmpdir(), 'codepulse-hook-exit-'))
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    GROK_HOME: join(home, '.grok'),
    KIMI_CODE_HOME: join(home, '.kimi-code'),
    CODEPULSE_URL: url,
    CODEPULSE_TOKEN: 'synthetic-hook-exit-token',
    ANTHROPIC_BASE_URL: url,
  }
}

/**
 * Runs a command whose stdin may stay open forever and reports how it ended.
 * The test (not the hook) is the parent holding the stdin write end.
 *
 * @param {string[]} args Node arguments.
 * @param {{ env: NodeJS.ProcessEnv, input?: string, closeStdin?: boolean, limitMs?: number }} options
 * @returns {Promise<{ exited: boolean, code: number | null, ms: number, stdout: string, stderr: string }>}
 */
function runNode(args, { env, input, closeStdin = false, limitMs = EXIT_LIMIT_MS }) {
  return new Promise((done) => {
    const startedAt = Date.now()
    const child = spawn(process.execPath, args, {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk))
    child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk))
    child.stdin.on('error', () => undefined)
    if (input != null) child.stdin.write(input)
    if (closeStdin) child.stdin.end()
    const killer = setTimeout(() => {
      child.kill()
      done({ exited: false, code: null, ms: Date.now() - startedAt, stdout, stderr })
    }, limitMs)
    child.on('close', (code) => {
      clearTimeout(killer)
      child.stdin.destroy()
      done({ exited: true, code, ms: Date.now() - startedAt, stdout, stderr })
    })
  })
}

test('statusline exits with its line when stdin delivers JSON but never closes', async (t) => {
  const server = await startEventServer()
  t.after(server.close)
  const result = await runNode([join(HOOK_BIN, 'claude-statusline.js')], {
    env: await isolatedEnv(server.url),
    input: JSON.stringify(STATUSLINE_INPUT),
  })
  assert.equal(result.exited, true, `statusline hung with stdin open (${result.ms} ms)`)
  assert.equal(result.code, 0, result.stderr)
  assert.ok(result.ms < COMPLETE_INPUT_LIMIT_MS, `complete JSON took ${result.ms} ms`)
  assert.equal(result.stdout, '⏺ Opus · exit-project · ctx 42%')
  const sent = server.events.find((event) => event?.channel === 'statusline')
  assert.equal(sent?.session_id, 'exit-test-session')
  assert.equal(sent?.source, 'claude_code')
  assert.equal(sent?.context_used_percent, 42)
})

test('statusline exits with a fallback line when stdin stays silent and open', async (t) => {
  const server = await startEventServer()
  t.after(server.close)
  const result = await runNode([join(HOOK_BIN, 'claude-statusline.js')], {
    env: await isolatedEnv(server.url),
  })
  assert.equal(result.exited, true, `statusline hung with silent stdin (${result.ms} ms)`)
  assert.equal(result.code, 0, result.stderr)
  assert.equal(result.stdout, '⏺ Claude')
})

test('statusline normal path keeps its output and forwarded data', async (t) => {
  const server = await startEventServer()
  t.after(server.close)
  const result = await runNode([join(HOOK_BIN, 'claude-statusline.js')], {
    env: await isolatedEnv(server.url),
    input: JSON.stringify(STATUSLINE_INPUT),
    closeStdin: true,
  })
  assert.equal(result.exited, true)
  assert.equal(result.code, 0, result.stderr)
  assert.ok(result.ms < COMPLETE_INPUT_LIMIT_MS, `normal path took ${result.ms} ms`)
  assert.equal(result.stdout, '⏺ Opus · exit-project · ctx 42%')
  assert.equal(server.events.length, 1)
  const sent = server.events[0]
  assert.equal(sent.session_id, 'exit-test-session')
  assert.deepEqual(sent.model, STATUSLINE_INPUT.model)
  assert.deepEqual(sent.usage, { input_tokens: 1200, output_tokens: 34, total_tokens: 1234 })
})

test('statusline backstop still prints a line when quota/event delivery never settles', async (t) => {
  const server = await startEventServer()
  t.after(server.close)
  // Simulates a network call that ignores its abort signal forever while keeping
  // the event loop busy, so only the hook's own deadline can end the process.
  const script = `globalThis.fetch=()=>new Promise(()=>{setInterval(()=>{},1000)});await import(${JSON.stringify(
    pathToFileURL(join(HOOK_BIN, 'claude-statusline.js')).href,
  )})`
  const result = await runNode(['--input-type=module', '-e', script], {
    env: await isolatedEnv(server.url),
    input: JSON.stringify(STATUSLINE_INPUT),
    closeStdin: true,
  })
  assert.equal(result.exited, true, `statusline hung on a stuck request (${result.ms} ms)`)
  assert.equal(result.code, 0, result.stderr)
  assert.equal(result.stdout, '⏺ Opus · exit-project · ctx 42%')
})

test('statusline still prints a line when a request leaves nothing to wait on', async (t) => {
  const server = await startEventServer()
  t.after(server.close)
  // A promise that never settles and holds no handle would otherwise end the
  // process with an "unsettled top-level await" error and no status line.
  const script = `globalThis.fetch=()=>new Promise(()=>{});await import(${JSON.stringify(
    pathToFileURL(join(HOOK_BIN, 'claude-statusline.js')).href,
  )})`
  const result = await runNode(['--input-type=module', '-e', script], {
    env: await isolatedEnv(server.url),
    input: JSON.stringify(STATUSLINE_INPUT),
    closeStdin: true,
  })
  assert.equal(result.exited, true)
  assert.equal(result.code, 0, result.stderr)
  assert.equal(result.stdout, '⏺ Opus · exit-project · ctx 42%')
})

const LIFECYCLE_HOOKS = [
  { file: 'claude-hook.js', source: 'claude_code' },
  { file: 'codex-hook.js', source: 'codex' },
  { file: 'grok-hook.js', source: 'grok' },
  { file: 'kimi-hook.js', source: 'kimi' },
  { file: 'antigravity-hook.js', source: 'antigravity', args: ['PreToolUse'] },
]

for (const hook of LIFECYCLE_HOOKS) {
  test(`${hook.file} forwards and exits when stdin never closes`, async (t) => {
    const server = await startEventServer()
    t.after(server.close)
    const input = {
      session_id: 'exit-test-session',
      conversationId: 'exit-test-session',
      hook_event_name: 'Stop',
      cwd: '/synthetic/exit-project',
    }
    const result = await runNode([join(HOOK_BIN, hook.file), ...(hook.args ?? [])], {
      env: await isolatedEnv(server.url),
      input: JSON.stringify(input),
    })
    assert.equal(result.exited, true, `${hook.file} hung with stdin open (${result.ms} ms)`)
    assert.equal(result.code, 0, result.stderr)
    assert.ok(result.ms < COMPLETE_INPUT_LIMIT_MS, `${hook.file} took ${result.ms} ms`)
    assert.equal(server.events.length, 1)
    assert.equal(server.events[0].source, hook.source)
    if (hook.file === 'antigravity-hook.js') {
      assert.deepEqual(JSON.parse(result.stdout), { decision: 'allow' })
    }
  })

  test(`${hook.file} exits when stdin stays silent and open`, async (t) => {
    const server = await startEventServer()
    t.after(server.close)
    const result = await runNode([join(HOOK_BIN, hook.file), ...(hook.args ?? [])], {
      env: await isolatedEnv(server.url),
    })
    assert.equal(result.exited, true, `${hook.file} hung with silent stdin (${result.ms} ms)`)
    assert.equal(result.code, 0, result.stderr)
  })
}

/**
 * Whether a process with this PID still exists.
 *
 * @param {number} pid Process ID.
 * @returns {boolean}
 */
function processExists(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return /** @type {{ code?: string }} */ (error)?.code === 'EPERM'
  }
}

test('statusline exits once its launcher is gone', async (t) => {
  const server = await startEventServer()
  t.after(server.close)
  // The launcher hands its stdin (held open by this test) to the hook, reports the
  // hook PID and exits at once, leaving an orphaned hook behind.
  const launcher = `const { spawn } = require('node:child_process');
const child = spawn(process.execPath, [${JSON.stringify(join(HOOK_BIN, 'claude-statusline.js'))}], { stdio: ['inherit', 'ignore', 'ignore'], windowsHide: true });
child.unref();
process.stdout.write(String(child.pid), () => process.exit(0))`
  const launched = await runNode(['-e', launcher], { env: await isolatedEnv(server.url) })
  assert.equal(launched.exited, true, launched.stderr)
  const pid = Number(launched.stdout)
  assert.ok(pid > 0, `launcher did not report a hook PID: ${launched.stdout}`)
  const startedAt = Date.now()
  while (processExists(pid) && Date.now() - startedAt < EXIT_LIMIT_MS) {
    await new Promise((done) => setTimeout(done, 50))
  }
  const ms = Date.now() - startedAt
  if (processExists(pid)) process.kill(pid)
  assert.ok(ms < EXIT_LIMIT_MS, `orphaned statusline hung (${ms} ms)`)
  if (process.platform !== 'win32') {
    // POSIX keeps the pipe open; only noticing the missing parent beats the 1.5 s
    // stdin timeout. (Windows closes the inherited pipe with the launcher.)
    assert.ok(ms < 1_400, `orphaned statusline took ${ms} ms`)
  }
})
