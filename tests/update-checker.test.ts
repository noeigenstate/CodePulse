import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  buildDownloadCandidates,
  buildUpdateInfo,
  compareVersions,
  computeUpdateSnoozeUntil,
  isCompleteCachedFile,
  isNewerVersion,
  isUpdateSnoozed,
  parseReleaseNotes,
  planByteRanges,
  sha256File,
  UPDATE_CHECK_INTERVAL_MS,
  UPDATE_SNOOZE_MS,
  verifyDownloadedFile,
} from '../apps/desktop/src/main/update-checker.js'

test('update check policy is every 6h with 24h dismiss snooze', () => {
  assert.equal(UPDATE_CHECK_INTERVAL_MS, 6 * 60 * 60_000)
  assert.equal(UPDATE_SNOOZE_MS, 24 * 60 * 60_000)

  const now = 1_000_000_000_000
  const until = computeUpdateSnoozeUntil(now)
  assert.equal(until, now + UPDATE_SNOOZE_MS)
  assert.equal(isUpdateSnoozed(until, now), true)
  assert.equal(isUpdateSnoozed(until, now + UPDATE_SNOOZE_MS - 1), true)
  assert.equal(isUpdateSnoozed(until, now + UPDATE_SNOOZE_MS), false)
  assert.equal(isUpdateSnoozed(undefined, now), false)
  assert.equal(isUpdateSnoozed(NaN, now), false)
})

test('compareVersions handles multi-digit semver parts', () => {
  assert.equal(compareVersions('0.1.10', '0.1.9'), 1)
  assert.equal(compareVersions('v1.0.0', '1.0.0'), 0)
  assert.equal(compareVersions('1.2.0', '1.2.1'), -1)
})

test('isNewerVersion rejects equal, older, and malformed versions', () => {
  assert.equal(isNewerVersion('0.1.6', '0.1.5'), true)
  assert.equal(isNewerVersion('0.1.5', '0.1.5'), false)
  assert.equal(isNewerVersion('0.1.4', '0.1.5'), false)
  assert.equal(isNewerVersion('latest', '0.1.5'), false)
})

test('buildUpdateInfo selects the latest Windows installer asset', () => {
  const info = buildUpdateInfo(
    {
      tag_name: 'v0.1.6',
      html_url: 'https://github.com/noeigenstate/CodePulse/releases/tag/v0.1.6',
      body: '## v0.1.6\n\n### 更新内容\n\n- 修复更新下载\n- 优化界面\n',
      assets: [
        {
          name: 'CodePulse_0.1.6_x64-setup.exe.blockmap',
          browser_download_url: 'https://example.test/blockmap',
        },
        {
          name: 'CodePulse_0.1.6_x64-setup.exe',
          browser_download_url: 'https://example.test/installer',
        },
      ],
    },
    '0.1.5',
    'win32',
  )

  assert.deepEqual(info, {
    currentVersion: '0.1.5',
    version: '0.1.6',
    tag: 'v0.1.6',
    releaseUrl: 'https://github.com/noeigenstate/CodePulse/releases/tag/v0.1.6',
    installable: true,
    installerName: 'CodePulse_0.1.6_x64-setup.exe',
    installerUrl: 'https://example.test/installer',
    releaseNotes: ['修复更新下载', '优化界面'],
  })
})

test('parseReleaseNotes extracts markdown bullet lines', () => {
  assert.deepEqual(
    parseReleaseNotes(`## v1.0.2

### 更新内容

- 修复 Codex 额度显示
- 保留 **ffmpeg** 依赖
- 见 [文档](https://example.test)
`),
    ['修复 Codex 额度显示', '保留 ffmpeg 依赖', '见 文档'],
  )
  assert.deepEqual(parseReleaseNotes(''), [])
})

test('buildUpdateInfo returns null when release is not newer', () => {
  assert.equal(
    buildUpdateInfo(
      {
        tag_name: 'v0.1.5',
        html_url: 'https://github.com/noeigenstate/CodePulse/releases/tag/v0.1.5',
        assets: [
          {
            name: 'CodePulse_0.1.5_x64-setup.exe',
            browser_download_url: 'https://example.test/installer',
          },
        ],
      },
      '0.1.5',
    ),
    null,
  )
})

test('buildUpdateInfo still reports newer releases without a matching installer', () => {
  const info = buildUpdateInfo(
    {
      tag_name: 'v0.1.6',
      html_url: 'https://github.com/noeigenstate/CodePulse/releases/tag/v0.1.6',
      assets: [{ name: 'latest.yml', browser_download_url: 'https://example.test/latest.yml' }],
    },
    '0.1.5',
    'win32',
  )

  assert.equal(info?.releaseNotes, undefined)
  assert.deepEqual(info, {
    currentVersion: '0.1.5',
    version: '0.1.6',
    tag: 'v0.1.6',
    releaseUrl: 'https://github.com/noeigenstate/CodePulse/releases/tag/v0.1.6',
    installable: false,
    installerName: undefined,
    installerUrl: undefined,
  })
})

test('buildUpdateInfo does not auto-install mismatched installer assets', () => {
  const info = buildUpdateInfo(
    {
      tag_name: 'v0.1.6',
      html_url: 'https://github.com/noeigenstate/CodePulse/releases/tag/v0.1.6',
      assets: [
        {
          name: 'CodePulse_0.1.5_x64-setup.exe',
          browser_download_url: 'https://example.test/installer',
        },
      ],
    },
    '0.1.5',
    'win32',
  )

  assert.equal(info?.installable, false)
  assert.equal(info?.installerName, undefined)
  assert.equal(info?.installerUrl, undefined)
})

test('buildUpdateInfo never offers a Windows installer on Linux', () => {
  const info = buildUpdateInfo(
    {
      tag_name: 'v0.1.6',
      assets: [
        {
          name: 'CodePulse_0.1.6_x64-setup.exe',
          browser_download_url: 'https://example.test/installer',
        },
        {
          name: 'CodePulse_0.1.6_x86_64.AppImage',
          browser_download_url: 'https://example.test/appimage',
        },
      ],
    },
    '0.1.5',
    'linux',
  )

  assert.equal(info?.installable, false)
  assert.equal(info?.installerName, undefined)
  assert.equal(info?.installerUrl, undefined)
})

test('buildDownloadCandidates prefers GitHub mirrors before official URL', () => {
  const url =
    'https://github.com/noeigenstate/CodePulse/releases/download/v0.1.9/CodePulse_0.1.9_x64-setup.exe'
  const candidates = buildDownloadCandidates(url)
  assert.ok(candidates[0]?.includes('ghfast.top'))
  assert.ok(candidates.some((item) => item.includes('gh-proxy.com')))
  assert.equal(candidates.at(-1), url)
  assert.deepEqual(buildDownloadCandidates('https://example.test/app.exe'), [
    'https://example.test/app.exe',
  ])
})

test('planByteRanges covers the full installer without gaps or overlaps', () => {
  const total = 1_000_000
  const ranges = planByteRanges(total, 4)
  assert.equal(ranges.length, 4)
  assert.equal(ranges[0]?.start, 0)
  assert.equal(ranges.at(-1)?.end, total - 1)

  let cursor = 0
  for (const range of ranges) {
    assert.equal(range.start, cursor)
    assert.ok(range.end >= range.start)
    cursor = range.end + 1
  }
  assert.equal(cursor, total)
})

test('buildUpdateInfo extracts digest and size and rejects prefix-only version matches', () => {
  const digestHex = 'a'.repeat(64)
  const mismatched = buildUpdateInfo(
    {
      tag_name: 'v1.9.2',
      html_url: 'https://github.com/noeigenstate/CodePulse/releases/tag/v1.9.2',
      assets: [
        {
          name: 'CodePulse-1.9.20.exe',
          browser_download_url: 'https://example.test/1.9.20.exe',
          size: 20_000_000,
          digest: `sha256:${digestHex}`,
        },
        {
          name: 'CodePulse-11.9.2.exe',
          browser_download_url: 'https://example.test/11.9.2.exe',
          size: 20_000_000,
          digest: `sha256:${digestHex}`,
        },
      ],
    },
    '1.9.1',
    'win32',
  )
  assert.equal(mismatched?.installable, false)

  const exact = buildUpdateInfo(
    {
      tag_name: 'v1.9.2',
      html_url: 'https://github.com/noeigenstate/CodePulse/releases/tag/v1.9.2',
      assets: [
        {
          name: 'CodePulse-1.9.20.exe',
          browser_download_url: 'https://example.test/1.9.20.exe',
        },
        {
          name: 'CodePulse_1.9.2_x64-setup.exe',
          browser_download_url: 'https://example.test/1.9.2.exe',
          size: 12_345_678,
          digest: `sha256:${digestHex.toUpperCase()}`,
        },
      ],
    },
    '1.9.1',
    'win32',
  )
  assert.equal(exact?.installable, true)
  assert.equal(exact?.installerName, 'CodePulse_1.9.2_x64-setup.exe')
  assert.equal(exact?.installerSha256, digestHex)
  assert.equal(exact?.installerSize, 12_345_678)
})

test('installer cache reuse and verification enforce SHA-256 digest when published', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codepulse-update-test-'))
  try {
    const file = join(dir, 'setup.exe')
    const payload = Buffer.from('codepulse-installer-bytes')
    writeFileSync(file, payload)
    const digest = createHash('sha256').update(payload).digest('hex')

    assert.equal(await sha256File(file), digest)
    assert.equal(await isCompleteCachedFile(file, { size: payload.length }), false)
    assert.equal(
      await isCompleteCachedFile(file, { sha256: '0'.repeat(64), size: payload.length }),
      false,
    )
    assert.equal(
      await isCompleteCachedFile(file, { sha256: digest, size: payload.length + 1 }),
      false,
    )
    assert.equal(await isCompleteCachedFile(file, { sha256: digest, size: payload.length }), true)

    await verifyDownloadedFile(file, { sha256: digest, size: payload.length })
    await assert.rejects(
      verifyDownloadedFile(file, { sha256: '0'.repeat(64), size: payload.length }),
      /SHA-256/,
    )
    await assert.rejects(
      verifyDownloadedFile(file, { sha256: digest, size: payload.length + 1 }),
      /size mismatch/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
