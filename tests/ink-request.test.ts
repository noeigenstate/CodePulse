import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import type { DeviceStatusV1 } from '@codepulse/shared'
import { INK_USER_CHANNELS, InkUserRequest } from '../apps/desktop/src/main/ink-request.js'

const status = { protocolVersion: 1, revision: 'base' } as unknown as DeviceStatusV1

test('a status without a user choice is unchanged', () => {
  assert.equal(new InkUserRequest(() => 1000).stamp(status), status)
})

test('each choice gives a newer time and a new revision, even within one millisecond', () => {
  const request = new InkUserRequest(() => 1000)
  request.record()
  const first = request.stamp(status)
  assert.equal(first.displayRequestedAt, 1000)
  assert.deepEqual(request.stamp(status), first)
  request.record()
  const second = request.stamp(status)
  assert.equal(second.displayRequestedAt, 1001)
  assert.notEqual(second.revision, first.revision)
  assert.notEqual(first.revision, status.revision)
})

test('only display choices are tracked, before their handler publishes a status', async () => {
  const handlers = new Map<string, (...args: any[]) => unknown>()
  const request = new InkUserRequest(() => 1000)
  const ipc = request.track({
    handle: (channel: string, listener: any) => void handlers.set(channel, listener),
  } as any)
  ipc.handle('codepulse:ambient-get', () => request.stamp(status).displayRequestedAt)
  ipc.handle('codepulse:ambient-show', (_event, id: string) => [
    id,
    request.stamp(status).displayRequestedAt,
  ])
  assert.equal(await handlers.get('codepulse:ambient-get')!({}), undefined)
  assert.deepEqual(await handlers.get('codepulse:ambient-show')!({}, 'pet'), ['pet', 1000])
})

test('every tracked channel exists and is registered through the tracker', () => {
  const dir = resolve('apps/desktop/src/main')
  const source = readdirSync(dir)
    .filter((name) => name.endsWith('.ts') && name !== 'ink-request.ts')
    .map((name) => readFileSync(join(dir, name), 'utf8'))
    .join('\n')
  for (const channel of INK_USER_CHANNELS) {
    const todo = channel.replace('codepulse:assistant-', '')
    assert.ok(source.includes(`'${channel}'`) || source.includes(`handle('${todo}'`), channel)
    assert.ok(!source.includes(`ipcMain.handle('${channel}'`), `${channel} bypasses the tracker`)
  }
  assert.doesNotMatch(source, /register(?:Ambient|Assistant|Product)Ipc\(\s*ipcMain,/)
})
