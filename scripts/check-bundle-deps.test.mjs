/**
 * 产物自包含门禁的契约测试。
 *
 * 这套逻辑决定「安装包能不能启动」：安装包里没有 node_modules，产物里只要留下
 * 一个裸包 import，用户双击就是 ERR_MODULE_NOT_FOUND 弹窗（v1.0.0-pre.1 实测）。
 *
 * 断言分两类：
 *  1. **能抓**：真实裸包引用必须被识别出来（否则门禁是摆设）；
 *  2. **不误报**：注释里的示例、Node 内建、相对路径都不能算问题——误报会逼人
 *     往 exclude 里塞没用的包，久了就没人看这个检查了。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const { findUnbundledDeps } = await import('../scripts/check-bundle-deps.mjs')

/** 建一个临时产物目录，写入若干 .js 文件 */
function fixture(files) {
  const dir = mkdtempSync(join(tmpdir(), 'docvi-bundle-'))
  mkdirSync(dir, { recursive: true })
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content)
  }
  return dir
}

test('能抓到裸包 import（安装包里没有 node_modules）', () => {
  const dir = fixture({
    'index.js': "import { validateManifest } from '@docvi/plugin-runtime'\n",
  })
  try {
    const { offenders } = findUnbundledDeps(dir)
    assert.equal(offenders.length, 1)
    assert.equal(offenders[0].spec, '@docvi/plugin-runtime')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('能抓到 require 与动态 import 的裸包', () => {
  const dir = fixture({
    'a.js': "const x = require('some-lib')\n",
    'b.js': "const y = await import('another-lib')\n",
  })
  try {
    const { offenders } = findUnbundledDeps(dir)
    assert.deepEqual(offenders.map(item => item.spec).sort(), ['another-lib', 'some-lib'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Node 内建与 electron 不算裸包（运行时自带）', () => {
  const dir = fixture({
    'index.js': [
      "import { readFileSync } from 'node:fs'",
      "import { join } from 'node:path'",
      "import { app, BrowserWindow } from 'electron'",
    ].join('\n'),
  })
  try {
    const { offenders } = findUnbundledDeps(dir)
    assert.deepEqual(offenders, [], `不该误报，实际：${JSON.stringify(offenders)}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('相对路径与 file: 不算裸包', () => {
  const dir = fixture({
    'index.js': ["import './chunk-a.js'", "import '../lib/util.js'", "import 'file:///x.js'"].join(
      '\n',
    ),
  })
  try {
    assert.deepEqual(findUnbundledDeps(dir).offenders, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('注释里的示例调用不算引用（实测踩到过 tlds 假阳性）', () => {
  const dir = fixture({
    'index.js': [
      '// 用法： .tlds(require("tlds"))  // Reload with full TLD list',
      '/* import x from "commented-out-pkg" */',
      "const real = 'not a module'",
    ].join('\n'),
  })
  try {
    assert.deepEqual(
      findUnbundledDeps(dir).offenders,
      [],
      '把注释里的示例当依赖会逼人往 exclude 加根本没引用的包',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('字符串里的 import 文本不算引用（字符串拼接动态模块名不在本门禁范围）', () => {
  const dir = fixture({
    'index.js': "const text = \"import x from 'fake-pkg'\";\nconst t2 = `require('fake2')`\n",
  })
  try {
    assert.deepEqual(findUnbundledDeps(dir).offenders, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('产物目录不存在时给出明确错误，而不是静默通过', () => {
  const missing = join(tmpdir(), 'docvi-bundle-does-not-exist-' + Date.now())
  const result = findUnbundledDeps(missing)
  assert.ok(result.error, '目录不存在必须报错：静默通过等于门禁失效')
})

test('清理干净的产物通过', () => {
  const dir = fixture({
    'index.js': "import { readFileSync } from 'node:fs'\nimport { a } from './chunk.js'\n",
    'chunk.js': 'export const a = 1\n',
  })
  try {
    const result = findUnbundledDeps(dir)
    assert.equal(result.files, 2)
    assert.deepEqual(result.offenders, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
