import { readFileSync } from 'node:fs'

/**
 * Reads an existing JSON object before a read-modify-write update.
 * Only a missing file (ENOENT) or empty file starts fresh; any transient I/O
 * or parse error throws so saving one key never wipes the remaining keys.
 */
export function readJsonObjectForUpdate(
  path: string,
  readFile: (filePath: string, encoding: 'utf8') => string = readFileSync,
): Record<string, unknown> {
  let raw: string
  try {
    raw = readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return {}
    throw new Error('无法读取现有密钥文件，已取消保存以防覆盖其他密钥')
  }
  if (!raw.trim()) return {}
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw new Error('现有密钥文件格式损坏，已取消保存以防覆盖其他密钥')
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('现有密钥文件格式无效，已取消保存以防覆盖其他密钥')
  }
  return value as Record<string, unknown>
}
