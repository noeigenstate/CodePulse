import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readJsonObjectForUpdate } from '../apps/desktop/src/main/secret-file.js'

test('readJsonObjectForUpdate starts fresh only on ENOENT or empty content', () => {
  const enoent = Object.assign(new Error('not found'), { code: 'ENOENT' })
  assert.deepEqual(
    readJsonObjectForUpdate('keys.json', () => {
      throw enoent
    }),
    {},
  )
  assert.deepEqual(
    readJsonObjectForUpdate('keys.json', () => '   '),
    {},
  )
  assert.deepEqual(
    readJsonObjectForUpdate('keys.json', () => '{"speechToken":"enc","llm:glm":"enc2"}'),
    { speechToken: 'enc', 'llm:glm': 'enc2' },
  )
})

test('readJsonObjectForUpdate throws on transient read errors or corrupt JSON instead of wiping keys', () => {
  const ebusy = Object.assign(new Error('busy'), { code: 'EBUSY' })
  assert.throws(
    () =>
      readJsonObjectForUpdate('keys.json', () => {
        throw ebusy
      }),
    /无法读取现有密钥文件/,
  )
  assert.throws(() => readJsonObjectForUpdate('keys.json', () => '{corrupt'), /格式损坏/)
  assert.throws(() => readJsonObjectForUpdate('keys.json', () => '[]'), /格式无效/)
})
