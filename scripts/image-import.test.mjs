/**
 * 图片入库的回归测试。
 *
 * 用户需求：图片要能粘贴 / 拖拽进去，而不是手写 Markdown 路径。
 * 字节由渲染进程读出来、主进程落盘——这条路必须守住三件事：
 *  1. 素材落在**文档同级**的 assets/（写错位置图片必然破图）；
 *  2. 文件名里的路径分隔符被剥掉（否则能借文件名写到内容根外面）；
 *  3. 重名不覆盖（同一张图 paste 两次不该弄丢前一张）。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync, rmSync, mkdirSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const { importImage, importImageBytes, MAX_IMAGE_BYTES } =
  await import('../apps/desktop/src/main/image-import.ts')

/** 1×1 PNG（67 字节） */
const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'docvi-img-'))
  mkdirSync(join(root, 'docs'), { recursive: true })
  return root
}

test('图片落在文档同级的 assets/，返回文档相对路径', () => {
  const root = workspace()
  try {
    const result = importImage(root, {
      workspaceId: 'w',
      docRelPath: 'docs/a.md',
      name: '截图.png',
      data: PNG,
    })
    assert.equal(result.relPath, 'assets/截图.png')
    assert.ok(existsSync(join(root, 'docs/assets/截图.png')))
    assert.deepEqual(readFileSync(join(root, 'docs/assets/截图.png')), Buffer.from(PNG, 'base64'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('根目录文档：素材落在根级 assets/', () => {
  const root = workspace()
  try {
    const result = importImage(root, {
      workspaceId: 'w',
      docRelPath: 'index.md',
      name: 'a.png',
      data: PNG,
    })
    assert.equal(result.relPath, 'assets/a.png')
    assert.ok(existsSync(join(root, 'assets/a.png')))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('重名不覆盖：自动加序号', () => {
  const root = workspace()
  try {
    const first = importImage(root, {
      workspaceId: 'w',
      docRelPath: 'index.md',
      name: 'a.png',
      data: PNG,
    })
    const second = importImage(root, {
      workspaceId: 'w',
      docRelPath: 'index.md',
      name: 'a.png',
      data: PNG,
    })
    assert.equal(first.relPath, 'assets/a.png')
    assert.equal(second.relPath, 'assets/a-2.png')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('文件名里的路径分隔符被剥掉（不能借文件名写到内容根外）', () => {
  const root = workspace()
  try {
    const result = importImage(root, {
      workspaceId: 'w',
      docRelPath: 'index.md',
      name: '../../evil.png',
      data: PNG,
    })
    assert.ok(!result.relPath.includes('..'), result.relPath)
    const escaped = join(root, '..', 'evil.png')
    assert.ok(!existsSync(escaped), '图片不该被写到内容根外面')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('非图片扩展名被拒绝', () => {
  const root = workspace()
  try {
    assert.throws(
      () => importImage(root, { workspaceId: 'w', docRelPath: 'a.md', name: 'x.exe', data: PNG }),
      /不支持的图片格式/,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('空内容被拒绝', () => {
  const root = workspace()
  try {
    assert.throws(
      () => importImage(root, { workspaceId: 'w', docRelPath: 'a.md', name: 'x.png', data: '' }),
      /为空/,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('data URL 前缀会被剥离', () => {
  const root = workspace()
  try {
    const result = importImage(root, {
      workspaceId: 'w',
      docRelPath: 'a.md',
      name: 'x.png',
      data: `data:image/png;base64,${PNG}`,
    })
    assert.equal(result.size, Buffer.from(PNG, 'base64').length)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('importImageBytes：直接写入 Buffer 且超限时拒绝', () => {
  const root = workspace()
  try {
    const raw = Buffer.from(PNG, 'base64')
    const result = importImageBytes(root, {
      docRelPath: 'docs/a.md',
      name: 'direct.png',
      bytes: raw,
    })
    assert.equal(result.relPath, 'assets/direct.png')
    assert.deepEqual(readFileSync(join(root, 'docs/assets/direct.png')), raw)

    assert.throws(
      () =>
        importImageBytes(root, {
          docRelPath: 'docs/a.md',
          name: 'big.png',
          bytes: new Uint8Array(MAX_IMAGE_BYTES + 1),
        }),
      error => error.code === 'E_TOO_LARGE',
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('importImage：超长 base64 在解码前即报 E_TOO_LARGE', () => {
  const root = workspace()
  try {
    const oversized = 'A'.repeat(Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 8)
    assert.throws(
      () =>
        importImage(root, {
          workspaceId: 'w',
          docRelPath: 'a.md',
          name: 'huge.png',
          data: oversized,
        }),
      error => error.code === 'E_TOO_LARGE',
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('assets 软链接指向工作区外时拒绝写入', t => {
  const root = workspace()
  const outside = mkdtempSync(join(tmpdir(), 'docvi-img-outside-'))
  try {
    try {
      symlinkSync(outside, join(root, 'docs', 'assets'), 'junction')
    } catch {
      t.skip('当前环境不支持创建符号链接')
      return
    }
    assert.throws(
      () =>
        importImage(root, {
          workspaceId: 'w',
          docRelPath: 'docs/a.md',
          name: 'escape.png',
          data: PNG,
        }),
      error => error.code === 'E_FORBIDDEN',
    )
    assert.equal(existsSync(join(outside, 'escape.png')), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})
