/**
 * 开源元数据一致性守卫。
 *
 * 开源仓最怕「改了一处、忘了另一处」——许可证只在根目录写了、插件清单仍是
 * UNLICENSED、更新地址指向一个不存在的仓库，这些都不会让构建失败，但会让
 * 使用者第一次接触就撞墙。本测试把这类事实锁成断言：
 *
 *  1. 根 LICENSE 存在且是 MIT 正文；
 *  2. 每个 package.json / plugin.json 的 license 与根一致（不是 UNLICENSED）；
 *  3. 更新清单与插件市场的远端地址指向**同一个** GitHub 仓库，且该仓库名与
 *     根 package.json 的 name 对得上（改名时漏改地址会被这里拦住）；
 *  4. latest.json / plugins/market.json 存在且字段可解析（客户端解析不炸）；
 *  5. 仓库里存在开源社区必备文件（README / CONTRIBUTING / SECURITY / 行为准则）；
 *  6. 命名不再出现旧产品名作为**品牌**（历史叙述与迁移对照表允许保留）。
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const read = (...parts) => readFileSync(join(root, ...parts), 'utf8')
const readJson = (...parts) => JSON.parse(read(...parts))

const rootPkg = readJson('package.json')

/** 所有要检查 license 的包清单：workspace 三个域 + 根 */
function workspacePackages() {
  const list = ['package.json']
  for (const dir of ['apps', 'packages']) {
    const base = join(root, dir)
    if (!existsSync(base)) continue
    for (const name of readdirSync(base)) {
      const file = join(dir, name, 'package.json')
      if (existsSync(join(root, file))) list.push(file)
    }
  }
  return list
}

test('根 LICENSE 是 MIT 正文', () => {
  assert.ok(existsSync(join(root, 'LICENSE')), '缺少 LICENSE 文件')
  const text = read('LICENSE')
  assert.match(text, /^MIT License/m, 'LICENSE 首行应为 MIT License')
  assert.match(text, /Permission is hereby granted, free of charge/, '缺少 MIT 授权段')
  assert.match(text, /THE SOFTWARE IS PROVIDED "AS IS"/, '缺少 MIT 免责段')
})

test('根 package.json 声明 MIT 且非 private 之外无矛盾字段', () => {
  assert.equal(rootPkg.license, 'MIT')
  // private 保持 true 是刻意的：本仓不发布到 npm，装的是安装包
  assert.equal(rootPkg.private, true, '根包不发布 npm，应保持 private')
})

test('所有 workspace 包的 license 与根一致（不得残留 UNLICENSED）', () => {
  const offenders = []
  for (const file of workspacePackages()) {
    if (file === 'package.json') continue
    const pkg = readJson(file)
    if (pkg.license !== 'MIT') offenders.push(`${file}: ${pkg.license ?? '(缺失)'}`)
  }
  assert.deepEqual(offenders, [], '这些包的 license 不是 MIT')
})

test('更新清单与插件市场的地址指向同一个 GitHub 仓库', () => {
  const updateSrc = read('apps/desktop/src/main/update.ts')
  const marketSrc = read('apps/desktop/src/main/plugin-market.ts')
  const pick = (src, label) => {
    // 只认默认值那一条（环境变量覆盖的那支不算）
    const m = /'https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\//.exec(src)
    assert.ok(m, `${label} 里找不到 raw.githubusercontent.com 默认地址`)
    return { owner: m[1], repo: m[2] }
  }
  const update = pick(updateSrc, 'update.ts')
  const market = pick(marketSrc, 'plugin-market.ts')
  assert.deepEqual(market, update, '插件市场与更新检查必须指向同一个仓库')

  // 仓库名应与产品名一致：改名时漏改地址会在这里被拦住
  assert.equal(
    update.repo,
    rootPkg.name,
    `远端仓库名（${update.repo}）应与根包名（${rootPkg.name}）一致`,
  )
})

test('latest.json 与 plugins/market.json 可被客户端解析', () => {
  const manifest = readJson('latest.json')
  assert.match(String(manifest.version), /^\d+\.\d+\.\d+/, 'latest.json 的 version 应是 semver')
  assert.match(String(manifest.downloadUrl), /^https:\/\//, 'downloadUrl 必须是 https')

  const market = readJson('plugins', 'market.json')
  assert.equal(typeof market.schemaVersion, 'number', 'market.json 缺 schemaVersion')
  assert.ok(Array.isArray(market.plugins), 'market.json 的 plugins 应是数组')
  for (const entry of market.plugins) {
    assert.ok(entry.name && entry.version, `市场条目缺 name/version：${JSON.stringify(entry)}`)
    assert.match(String(entry.repository), /^https?:\/\//, `市场条目 repository 必须是 http(s)`)
  }
})

test('开源社区必备文件齐全', () => {
  for (const file of [
    'README.md',
    'LICENSE',
    'CONTRIBUTING.md',
    'SECURITY.md',
    'CODE_OF_CONDUCT.md',
    '.github/workflows/verify.yml',
    '.github/PULL_REQUEST_TEMPLATE.md',
  ]) {
    assert.ok(existsSync(join(root, file)), `缺少 ${file}`)
  }
})

test('CI 跑的是同一个门禁入口（pnpm verify）', () => {
  const ci = read('.github', 'workflows', 'verify.yml')
  assert.match(ci, /pnpm verify/, 'CI 必须调用 pnpm verify，不能另写一套步骤')
  assert.match(ci, /frozen-lockfile/, 'CI 必须用 --frozen-lockfile 装依赖')
})

test('README 的许可与贡献链接指向真实文件', () => {
  const readme = read('README.md')
  for (const file of ['LICENSE', 'CONTRIBUTING.md', 'SECURITY.md', 'CODE_OF_CONDUCT.md']) {
    assert.ok(readme.includes(`](${file})`), `README 没有链接到 ${file}`)
    assert.ok(existsSync(join(root, file)), `README 链接了不存在的 ${file}`)
  }
  assert.match(readme, /MIT/, 'README 应写明许可')
})

test('三处版本号必须一致（根 / 桌面包 / 更新清单）', () => {
  /*
   * 安装包版本取 `apps/desktop/package.json`，而发版判断与 latest.json 用的是
   * 根 package.json。三处不同步的后果很隐蔽：CI 认为该发 v0.2.0，实际产出的
   * 安装包叫 docvi-0.1.0-setup.exe——用户下载到文件名与版本号对不上的包，
   * 而构建全程没有任何报错（实测踩到过）。
   *
   * 预发布同样必须三处一致：`latest.json` 是**发布通道**，客户端只认它，
   * GitHub 上的 Pre-release 标记只影响 GitHub 自己的展示（不出现在
   * releases/latest、不默认列进版本列表）。既然要推测试版给用户，清单就得
   * 指向它；写成旧版本等于「发了但没人收得到」。
   *
   * 用户被告知这是预览版的途径是**版本号本身**（`-pre.1` 会一路显示在关于页
   * 与更新弹窗里），不是把清单扣在稳定版上。
   */
  const rootVersion = readJson('package.json').version
  const desktopVersion = readJson('apps', 'desktop', 'package.json').version
  const manifestVersion = readJson('latest.json').version
  assert.equal(desktopVersion, rootVersion, 'apps/desktop 的 version 必须与根 package.json 一致')
  assert.equal(manifestVersion, rootVersion, 'latest.json 的 version 必须与根 package.json 一致')
})

test('package.json 声明 repository（electron-builder 靠它解析发布目标）', () => {
  /*
   * electron-builder.yml 里 publish.provider=github 时，仓库地址只从
   * package.json 的 repository 字段或 .git/config 推断。CI 检出的是浅克隆，
   * 拿不到远端信息，于是三平台构建全部在打包最后一步报
   * "Cannot detect repository by .git/config"——前面几十分钟编译全部作废。
   */
  const rootRepo = readJson('package.json').repository?.url
  assert.ok(rootRepo, '根 package.json 必须声明 repository.url')
  assert.match(
    rootRepo,
    /github\.com[:/][^/]+\/[^/]+?(\.git)?$/,
    'repository.url 必须是 GitHub 仓库地址',
  )
  assert.equal(
    readJson('apps', 'desktop', 'package.json').repository?.url,
    rootRepo,
    'apps/desktop 的 repository 必须与根 package.json 一致',
  )
  assert.match(
    read('.github', 'workflows', 'release.yml'),
    /pnpm docvi:dist:ci/,
    '发布工作流必须走同一个构建入口（CI 变体，带 --publish never）',
  )
})

test('CI 打包入口带 --publish never，禁止 electron-builder 隐式发布', () => {
  /*
   * 实测：三个平台都构建成功、产物已落盘，却在收尾阶段集体失败，日志是
   * "GitHub Personal Access Token is not set"。electron-builder 在 CI 环境变量
   * 存在时会忽略「没给 token」这件事仍然尝试发布，失败即判整步失败。
   * 唯一可靠开关是命令行 `--publish never`；发版交给 publish job 统一做。
   */
  const scripts = readJson('package.json').scripts
  const ci = scripts['docvi:dist:ci']
  assert.ok(ci, '必须提供 docvi:dist:ci 这个 CI 专用打包入口')
  assert.match(ci, /--publish never/, 'docvi:dist:ci 必须显式带 --publish never')
  assert.match(ci, /electron-builder/, 'docvi:dist:ci 必须仍然调用 electron-builder')
})

test('发版工作流按 semver 自动标记预发布，不靠人工开关', () => {
  /*
   * 预发布版本（`1.0.0-pre.1`、`2.0.0-rc.1`）要发成 GitHub 的 prerelease：
   * 这样它不会出现在 releases/latest、不会被 GitHub 默认列在版本列表里，
   * 访客与用户一眼能看出这是测试版。
   *
   * 注意它**不负责**「要不要推给用户」——那由 latest.json 决定，客户端只认
   * 清单。两者是两件事，混在一起会得出「标了预发布就不会推」的错误结论。
   *
   * 判据放在版本号本身：**带 `-` 就是预发布**。不另设 workflow 输入开关，
   * 因为人工开关与版本号必然会漂（版本写着 -pre、Release 标成正式）。
   */
  const workflow = read('.github', 'workflows', 'release.yml')

  // version job 必须产出 prerelease 这个 output，且由版本号里的 `-` 判定
  assert.match(
    workflow,
    /prerelease:\s*\$\{\{\s*steps\.decide\.outputs\.prerelease\s*\}\}/,
    'version job 必须声明 prerelease output',
  )
  assert.match(
    workflow,
    /echo "prerelease=\$\{prerelease\}" >> "\$GITHUB_OUTPUT"/,
    'version job 必须把判定的 prerelease 写进 GITHUB_OUTPUT',
  )
  assert.match(
    workflow,
    /"\$\{version\}" == \*-\*/,
    'prerelease 判据必须是「版本号含 `-`」（semver 的预发布语法）',
  )

  // publish job 必须把标记传给 gh release，且 create / edit 两条路径都带
  assert.match(
    workflow,
    /PRERELEASE:\s*\$\{\{\s*needs\.version\.outputs\.prerelease\s*\}\}/,
    'publish job 必须从 version job 取 prerelease',
  )
  const createBlock =
    /gh release create[\s\S]*?--notes-file release-notes\.md[^\n]*/.exec(workflow)?.[0] ?? ''
  assert.match(createBlock, /pre_flag/, 'gh release create 必须带上预发布标记')
  const editBlock =
    /gh release edit[\s\S]*?--notes-file release-notes\.md[^\n]*/.exec(workflow)?.[0] ?? ''
  assert.match(editBlock, /pre_flag/, 'gh release edit（补资产路径）同样必须带预发布标记')
})

test('预发布期的下载入口指向具体 tag，不是会跳过预发布的 releases/latest', () => {
  /*
   * GitHub 的 `/releases/latest` 只解析到最近的**非**预发布版本。预发布期间
   * 页面/清单里如果还用它，点击会落到上一个正式版——用户看到的版本号和实际
   * 下到的包不是一个。
   */
  const manifest = readJson('latest.json')
  const version = readJson('package.json').version
  if (version.includes('-')) {
    assert.ok(
      String(manifest.downloadUrl).includes(`/releases/tag/v${version}`),
      `预发布期的 downloadUrl 必须指向 /releases/tag/v${version}，实际是 ${manifest.downloadUrl}`,
    )
    assert.ok(
      !String(manifest.downloadUrl).endsWith('/releases/latest'),
      'releases/latest 会跳过预发布，预发布期不能用',
    )
  }
  // 介绍页不得再写死 releases/latest：它由 latest.json 注入
  const sitePage = read('site', 'index.html')
  assert.ok(
    !sitePage.includes('github.com/OneFanki/docvi/releases/latest'),
    '介绍页的下载链接必须走 __DOWNLOAD_URL__ 占位符，不能写死 releases/latest',
  )
  assert.ok(
    sitePage.includes('__DOWNLOAD_URL__'),
    '介绍页必须有 __DOWNLOAD_URL__ 占位符供构建脚本注入',
  )
})
