import { app, BrowserWindow, ipcMain, nativeTheme, net, protocol, screen, shell } from 'electron'
import { realpathSync, statSync } from 'node:fs'
import { join, normalize, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { IPC, type MenuAction } from '@docvi/shared'

import { registerIpc, createStore, createRecent, type DesktopHostOptions } from './ipc.ts'
import type { WorkspaceStore } from './store.ts'
import { ensureDefaultWorkspace } from './default-workspace.ts'
import { createLocalAssetRegistry, type LocalAssetRegistry } from './local-assets.ts'
import { pruneUpdateCache, startUpdateWatcher, stopUpdateWatcher } from './update.ts'
import { readAutostart, writeAutostart } from './autostart.ts'
import { createFileWatcher } from './fs-watch.ts'
import { isContentRelPath, isPathInside } from './content.ts'
import { createPluginStore, resolvePluginAsset, type PluginStore } from './plugin-store.ts'
import { createServiceManager, serviceEntryPath } from './service.ts'
import { createServiceBridge } from './service-bridge.ts'
import { shareThemeFromSettings } from './share-theme.ts'
import { createSettingsStore, sessionFilePath, settingsFilePath } from './settings-store.ts'
import { DEV_APP_NAME, devDataDir } from './dev-data.ts'
import { createTray, focusWindow, markQuitting, shouldHideOnClose } from './tray.ts'
import { dataDir, documentsDir } from './paths.ts'
import { flushPerfSamples } from './perf-log.ts'
import { installApplicationMenu } from './menu.ts'
import { installNativeContextMenu } from './context-menu.ts'
import { readWindowState, trackWindowState } from './window-state.ts'

/**
 * docvi 主进程入口。
 *
 * 启动顺序有硬约束：自定义协议必须在 app.ready 之前声明为 privileged，
 * 否则注册时已错过 Chromium 的 scheme 决策窗口，模块脚本会被当成不透明资源。
 */

/**
 * dev / prod 的判定不能只看 isPackaged：直接 `electron .` 跑构建产物时
 * isPackaged 也是 false，会误加载 Vite dev server（端口没开就白屏）。
 * 因此以「显式设置 DOCVI_RENDERER_URL」作为 dev 的唯一开关。
 */
const DEV_URL = process.env.DOCVI_RENDERER_URL
const RENDERER_DIST = join(__dirname, '../renderer')

/**
 * 图解沙箱页的路径（渲染层 public 下，构建后与 index.html 同级）。
 *
 * 它是唯一允许开成应用内新窗口的页面：HtmlEmbed 的图解 HTML 必须由独立文档
 * 承载（srcdoc / blob: 会继承应用 CSP，内联脚本被拦），而该文档在 `docvi://`
 * 下系统浏览器打不开。判定按**完整路径**而不是前缀，避免 `/embed-sandbox.html`
 * 被拿来当通配前缀。
 */
const EMBED_SANDBOX_FILE = 'embed-sandbox.html'

function isEmbedSandboxUrl(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl)
    if (!url.pathname.endsWith(`/${EMBED_SANDBOX_FILE}`)) return false
    if (DEV_URL) {
      const dev = new URL(DEV_URL)
      return url.origin === dev.origin
    }
    return url.protocol === 'docvi:' && url.host === 'app'
  } catch {
    return false
  }
}

/**
 * 开发版独立数据目录：必须在任何 getPath('userData') / 单实例锁之前定稿。
 *
 * 规则与理由见 `dev-data.ts`。这里的顺序不能动：先算隔离目录，再定应用名，
 * 最后才可能 setPath——单实例锁就建在 userData 里，晚一步就会与安装版撞上。
 */
const isolatedDevDir = devDataDir({
  packaged: app.isPackaged,
  appDataDir: app.getPath('appData'),
  argv: process.argv,
  envOverride: process.env.DOCVI_DATA_DIR,
})
/** 这次运行是否是「开发版独立身份」（标题栏、托盘、日志据此区分） */
const isolatedDev = isolatedDevDir !== undefined

/**
 * 身份必须在任何 getPath('userData') / 单实例锁之前确定。
 *
 * 不设的话 Electron 会用 package.json 的 name（`@docvi/desktop`）拼数据目录，
 * 得到 `%APPDATA%/@docvi/desktop` 这种带斜杠的路径——既难看又会与后续版本
 * 迁移规则对不上。
 *
 * `DOCVI_INSTANCE` 覆盖：单实例锁按应用名全局生效，自动化验收要与用户实例
 * 并存就必须换名字（配合 `DOCVI_DATA_DIR` 隔离数据）。
 * 开发版换成 `docvi dev`：不改名的话它的单实例锁会与安装版互顶（见 dev-data.ts）。
 */
app.setName(process.env.DOCVI_INSTANCE?.trim() || (isolatedDev ? DEV_APP_NAME : 'docvi'))

/*
 * `DOCVI_DATA_DIR` 生效时，把 Electron 自己的 userData 也指过去。
 *
 * 只覆盖 `dataDir()`（设置、会话、插件）是不够的：Chromium 仍会往
 * `%APPDATA%/<instance>` 写 Cache / GPUCache / Local Storage 等几十个目录。
 * 自动化跑一次就留一坨，长跑下去能攒出上百个（实测一次清理出 96 个）。
 *
 * 必须在 app ready **之前**调用：session 与 partition 的存储位置都从它派生，
 * 晚了会分裂成两处。
 *
 * 开发版走 else 分支落到 `appData/docvi-dev`：与安装版的 `appData/docvi` 分开，
 * 工作区列表、设置、会话、（将来若有）profile 都不会互相踩。
 */
if (process.env.DOCVI_DATA_DIR?.trim()) {
  app.setPath('userData', process.env.DOCVI_DATA_DIR.trim())
} else if (isolatedDevDir) {
  app.setPath('userData', isolatedDevDir)
}

/**
 * 覆盖式滚动条。
 *
 * 不开这个特性时，Windows 上即使写 `scrollbar-width: thin` 也还是经典滚动条，
 * 会实打实占掉 10px 布局宽度——标签条被压矮、正文被挤窄都源于此；而且它只有
 * 系统样式，压不住。开启后滚动条浮在内容之上、随滚动自动淡出，`scrollbar-color`
 * 也能生效（Chromium 152 实测：占位 0px）。
 */
app.commandLine.appendSwitch('enable-features', 'OverlayScrollbar')

/**
 * 远程调试端口：只在**显式设置环境变量**时开启。
 *
 * 验收脚本要用 CDP 驱动真实窗口（工具栏 tooltip、标签拖拽这类只能在真窗口里
 * 验的行为）。默认关闭，避免打包产物永远开着一个调试入口。
 */
if (process.env.DOCVI_DEBUG_PORT) {
  const port = Number(process.env.DOCVI_DEBUG_PORT)
  if (Number.isInteger(port) && port > 0 && port < 65536) {
    app.commandLine.appendSwitch('remote-debugging-port', String(port))
  }
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'docvi',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
  },
])

/**
 * 从启动参数里挑出要打开的 Markdown 文件。
 *
 * `electron .` 会把应用目录作为 argv[1]；打包后第二个实例由系统带文件路径
 * （文件关联双击）。因此只认「存在且以 .md 结尾」的参数，其余一律忽略——
 * 不去猜 Chromium 的开关参数，避免把 `--user-data-dir=...` 当成文档打开。
 */
function markdownArgs(argv: string[]): string[] {
  return argv.filter(arg => !arg.startsWith('-') && isMarkdownPath(arg))
}

/**
 * 文件关联声明了 `md` 与 `markdown` 两种扩展名，识别也必须用同一份规则。
 * 只写 `.md$` 时，双击 `.markdown` 会被 `open-file` 静默丢掉。
 */
function isMarkdownPath(path: string): boolean {
  return /\.(md|markdown)$/i.test(path)
}

/**
 * 无头运行：自动化截图与验收专用。
 *
 * 为什么是环境变量而不是设置项：这是**测试夹具的关注点**，不是用户会去切的
 * 开关。一次截图要开十几次应用，每次都弹一个窗口到最前面，等于把正在用电脑的
 * 人按住；而截图走的 CDP 完全不需要窗口可见。
 *
 * 开启后不建托盘图标、窗口停到屏幕之外、不抢焦点。与 `DOCVI_DATA_DIR` /
 * `DOCVI_INSTANCE` 配合使用，保证不碰真实数据。
 */
const HEADLESS = process.env.DOCVI_HEADLESS === '1'

/**
 * 把窗口停到所有显示器之外。
 *
 * 只改原点不改尺寸：CDP 截图与 `getBoundingClientRect` 都依赖真实布局尺寸。
 * 而完全 `show: false` 的窗口在部分 Windows 驱动下拿不到合成帧（截图全黑），
 * 所以这里真的把窗口显示出来，只是放在任何显示器都够不到的位置，且用
 * `showInactive` 不抢焦点。
 */
function parkWindowOffscreen(win: BrowserWindow): void {
  if (win.isDestroyed()) return
  const bounds = win.getBounds()
  win.setBounds({ ...bounds, x: -32_000, y: -32_000 })
  win.setSkipTaskbar(true)
  win.webContents.setBackgroundThrottling(false)
  win.showInactive()
}

// 单实例：第二次启动只唤起已有窗口，不新开进程
if (!app.requestSingleInstanceLock()) {
  app.quit()
}

let mainWindow: BrowserWindow | null = null
/** 窗口未就绪前收到的打开请求先排队，渲染进程就绪后统一投递 */
let pendingPaths: string[] = []
/** 窗口/渲染层尚未就绪时收到的菜单动作，等渲染层拉取队列时再投 */
let pendingMenuAction: MenuAction | null = null
/** 渲染进程是否已挂载监听（以它拉取队列为信号，避免 send 丢消息） */
let rendererReady = false

/** 关闭窗口是否留在托盘。由设置驱动，close 处理器读它（所以必须是模块级） */
let closeToTrayEnabled = false
let trayHandle: ReturnType<typeof createTray> | null = null

/**
 * 窗口按钮（最小化/最大化/关闭）的当前配色。
 *
 * Windows 的 titleBarOverlay 是**原生**绘制，不读页面的 CSS 变量：主题切到浅色后
 * 页面变白了，窗口按钮仍是深色底 + 浅色符号，右上角永远是一块黑。必须由主进程
 * 显式 setTitleBarOverlay 换色——这里与 `--dv-ui-bg` / `--dv-ui-text` 保持同值。
 */
type WindowAppearance = 'light' | 'dark'
/**
 * 当前明暗。主进程只认明暗，不认主题 id——插件主题是运行期才注册的，
 * 主进程按 id 猜不到深浅；渲染层切换主题时通过 IPC 推解析后的结果。
 */
let windowAppearance: WindowAppearance = 'dark'

function windowChromeColors(appearance: WindowAppearance): {
  color: string
  symbolColor: string
} {
  /*
   * 与 theme.css 的 `--dv-ui-bg` / `--dv-ui-text` 同值（默认主题 slate / mist）。
   * 内置主题从暖色改中性后这里必须同步，否则窗口按钮底色与页面顶栏差一档色。
   */
  return appearance === 'light'
    ? { color: '#f7f8fa', symbolColor: '#1a1d22' }
    : { color: '#14161a', symbolColor: '#c3c7ce' }
}

/** 应用窗口 chrome 配色（Windows 才有 overlay；其余平台是系统自绘） */
function applyWindowAppearance(appearance: WindowAppearance): void {
  windowAppearance = appearance
  /*
   * 系统外观也要跟着应用主题走：macOS 的打开面板、右键菜单、滚动条等原生控件
   * 读的是 NSAppearance。只改页面 CSS 的话，深色应用里会弹出浅色系统面板。
   */
  nativeTheme.themeSource = appearance
  if (process.platform !== 'win32' || !mainWindow) return
  try {
    mainWindow.setTitleBarOverlay({ ...windowChromeColors(appearance), height: 44 })
  } catch {
    // 窗口已销毁：下一次创建时按 windowAppearance 重来
  }
}

/** 当前所有屏幕的可用工作区；窗口坐标的记忆与恢复都以它为准 */
function displayAreas(): Electron.Rectangle[] {
  return screen.getAllDisplays().map(display => display.workArea)
}

/** 窗口状态文件（与 session.json 分开：这份是纯窗口现场，不参与设置导出） */
function windowStateFile(): string {
  return join(dataDir(), 'window-state.json')
}

function createWindow(): void {
  const chrome = windowChromeColors(windowAppearance)
  /*
   * 窗口现场优先：尺寸 / 位置 / 最大化都从上一次退出时恢复。
   * 显示器被拔掉的情况由 normalizeWindowState 处理（坐标落在屏幕外就丢弃）。
   */
  const state = readWindowState(windowStateFile(), displayAreas())
  mainWindow = new BrowserWindow({
    width: state.width,
    height: state.height,
    minWidth: 880,
    minHeight: 560,
    ...(state.x !== undefined && state.y !== undefined ? { x: state.x, y: state.y } : {}),
    show: false,
    title: isolatedDev ? DEV_APP_NAME : 'docvi',
    backgroundColor: chrome.color,
    titleBarStyle: 'hidden',
    ...(process.platform === 'win32' ? { titleBarOverlay: { ...chrome, height: 44 } } : {}),
    ...(process.platform === 'darwin' ? { trafficLightPosition: { x: 12, y: 14 } } : {}),
    webPreferences: {
      // CJS：sandbox 渲染进程只认 CommonJS preload（ESM 会被静默忽略）
      preload: join(__dirname, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
    },
  })

  mainWindow.once('ready-to-show', () => {
    if (!mainWindow) return
    if (state.maximized) mainWindow.maximize()
    if (HEADLESS) parkWindowOffscreen(mainWindow)
    else mainWindow.show()
  })

  // 文本右键菜单：复制 / 粘贴 / 拼写建议（Electron 默认一个都不给）
  installNativeContextMenu(mainWindow)

  // 无头夹具的窗口停在屏幕外，记下来的坐标没有意义，也会污染真实会话
  const stopTrackingWindowState = HEADLESS
    ? null
    : trackWindowState(mainWindow, windowStateFile(), displayAreas)

  /*
   * 关闭窗口的决策只在这里做：
   * 「关闭留托盘」开启时，关窗口只是隐藏——服务进程继续跑，MCP 与分享不断。
   * 用户从托盘菜单点「退出」时 markQuitting() 已置位，这里放行真正关闭。
   */
  mainWindow.on('close', event => {
    if (!shouldHideOnClose(closeToTrayEnabled, trayHandle !== null)) return
    event.preventDefault()
    mainWindow?.hide()
  })

  mainWindow.on('closed', () => {
    stopTrackingWindowState?.()
    mainWindow = null
    rendererReady = false
  })

  /*
   * 新窗口：只放行应用自己的图解沙箱页，其余外链交给系统浏览器。
   *
   * 图解内容不能塞进 Blob / data:（CSP 会被子帧继承，内联脚本全被拦），
   * 只能由一个独立文档承载；而那个文档在 `docvi://` 下，系统浏览器打不开。
   * 唯一可行路径就是让它在应用内开成独立窗口——因此这里按**精确路径**白名单
   * 放行，其余一律 deny：多认一个路径，就等于给文档内容留一个开窗入口。
   *
   * ⚠️ overrideBrowserWindowOptions 里**禁止**出现 `webPreferences`：
   * 不写时子窗口是干净的（实测 `window.docvi` / `require` / `process` 全为
   * undefined）；一旦写进去，Electron 会照它重建 webPreferences，把 preload
   * 注入到承载文档内容的窗口上。这里只允许窗口外观字段。
   */
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isEmbedSandboxUrl(url)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 1280,
          height: 900,
          minWidth: 480,
          minHeight: 360,
          autoHideMenuBar: true,
          // 子窗口只承载图解：不要继承应用的隐藏标题栏（否则没有关闭入口）
          titleBarStyle: 'default',
          backgroundColor: '#f2f3f5',
        },
      }
    }
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })

  /*
   * 兜住「整窗导航」：SPA 里任何漏拦的链接都会把当前页换成目标地址——
   * 应用界面、标签状态、路由历史一起消失，用户看到的就是「点一下界面空了」。
   * 渲染层已经逐个接管正文链接，这里是最后一道防线：
   * 只允许应用自己的入口（dev server / docvi://app），外链交系统浏览器。
   */
  mainWindow.webContents.on('will-navigate', (event, url) => {
    let allowed = false
    try {
      const target = new URL(url)
      if (DEV_URL) {
        allowed = target.origin === new URL(DEV_URL).origin
      } else {
        allowed = target.protocol === 'docvi:' && target.host === 'app'
      }
    } catch {
      allowed = false
    }
    if (allowed) return
    event.preventDefault()
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
  })

  if (DEV_URL) {
    void mainWindow.loadURL(DEV_URL)
  } else {
    void mainWindow.loadURL('docvi://app/index.html')
  }
}

/**
 * 把待打开路径投递给渲染进程。
 *
 * 渲染进程尚未挂载监听时 send 会丢消息，因此只认它自己拉取队列那一刻
 * （`appPendingPaths`）作为「已就绪」——这是命令行带文件启动能否生效的时序关键。
 */
function flushPendingPaths(): void {
  if (!mainWindow || mainWindow.isDestroyed() || !rendererReady || !pendingPaths.length) return
  const paths = pendingPaths
  pendingPaths = []
  for (const path of paths) {
    // macOS「最近使用」/ Dock 菜单的数据源；Windows/Linux 上该调用是空操作
    if (process.platform === 'darwin') app.addRecentDocument(path)
    if (!mainWindow.isDestroyed()) mainWindow.webContents.send(IPC.appOpenPath, path)
  }
}

function openPath(path: string): void {
  pendingPaths.push(path)
  /*
   * macOS 上「应用还活着但没有窗口」是常态：关闭窗口后进程不退，Dock 图标仍在。
   * 这时双击 .md / 从 Finder 拖文件过来，必须真的把窗口建出来或显示出来，
   * 只 push 队列会让用户看到「应用激活了，但文件没打开」。
   */
  if (!mainWindow) {
    if (app.isReady()) createWindow()
    return
  }
  if (!mainWindow.isVisible()) mainWindow.show()
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.focus()
  flushPendingPaths()
}

/** 渲染进程启动时拉取队列：同时把它标记为已就绪 */
function takePendingPaths(): string[] {
  rendererReady = true
  if (pendingMenuAction) {
    const action = pendingMenuAction
    pendingMenuAction = null
    // 等这次 invoke 的响应先回到渲染层，再推事件
    setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(IPC.appMenuAction, action)
      }
    }, 0)
  }
  const paths = pendingPaths
  pendingPaths = []
  return paths
}

/**
 * 把菜单动作交给渲染层执行。
 *
 * 窗口不存在时要先建窗（macOS 菜单栏在无窗口时依然可用）；渲染层还没挂好监听
 * 就先排队，由 `takePendingPaths` 统一冲掉。
 */
function sendMenuAction(action: MenuAction): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    pendingMenuAction = action
    if (app.isReady()) createWindow()
    return
  }
  if (!mainWindow.isVisible()) mainWindow.show()
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.focus()
  if (rendererReady && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(IPC.appMenuAction, action)
  } else {
    pendingMenuAction = action
  }
}

function safeDecodeComponent(value: string): string | null {
  try {
    return decodeURIComponent(value)
  } catch {
    return null
  }
}

function safeDecodeSegments(segments: string[]): string[] | null {
  const decoded: string[] = []
  for (const segment of segments) {
    const value = safeDecodeComponent(segment)
    if (value === null) return null
    decoded.push(value)
  }
  return decoded
}

/**
 * 插件资源协议。
 *
 * `docvi://plugin/<pluginId>/<包内相对路径>` → 插件目录内的文件。
 * 三道防线：
 *  1. 插件 id 必须能在 store 里查到（不用 URL 里的路径拼目录）；
 *  2. 相对路径经 resolvePluginAsset 规范化后必须仍在插件目录内；
 *  3. 只服务存在的普通文件。
 */
function handlePluginRequest(url: URL, plugins: PluginStore): Promise<Response> | Response {
  const segments = url.pathname.split('/').filter(Boolean)
  const rawPluginId = segments.shift()
  if (!rawPluginId) return new Response('Not Found', { status: 404 })
  const pluginId = safeDecodeComponent(rawPluginId)
  if (pluginId === null) return new Response('Bad Request', { status: 400 })
  const record = plugins.find(pluginId)
  if (!record) return new Response('Not Found', { status: 404 })
  const decodedSegments = safeDecodeSegments(segments)
  if (decodedSegments === null) return new Response('Bad Request', { status: 400 })
  const rel = decodedSegments.join('/')
  const target = resolvePluginAsset(record.dir, rel)
  if (!target) return new Response('Forbidden', { status: 403 })
  return net.fetch(pathToFileURL(target).toString())
}

/**
 * 把「根目录 + 包内相对路径」解析成一个可以安全伺服的绝对路径。
 *
 * 三道判定，缺一不可：
 *  1. 规范化后必须仍在根内（挡住 `..`）；
 *  2. `realpath` 后再判一次（挡住「根内放一个软链接指向根外」——字符串前缀
 *     检查对软链接完全无效，这是唯一能拦住它的地方）；
 *  3. 真实路径必须是普通文件（目录与设备文件不伺服）。
 *
 * 三个自定义协议（asset / local / plugin）都走这一个函数：早先 asset 只做了
 * 第 1 步、local 三步齐全，同一个逃逸手法在两个入口下表现不同。
 *
 * 返回 null 表示拒绝，调用方按 403/404 回应（不区分，避免泄露存在性）。
 */
function resolveServableFile(root: string, rel: string): string | null {
  if (!rel || rel.includes('\0')) return null
  let realRoot: string
  try {
    realRoot = realpathSync(root)
  } catch {
    return null
  }
  const target = resolve(realRoot, rel)
  if (!isPathInside(target, realRoot)) return null
  let real: string
  try {
    real = realpathSync(target)
  } catch {
    return null
  }
  if (!isPathInside(real, realRoot)) return null
  try {
    if (!statSync(real).isFile()) return null
  } catch {
    return null
  }
  return real
}

/**
 * 正文资产协议：`docvi://asset/<工作区 id>/<内容根内路径>`。
 *
 * 文档里的 `![](img/a.png)` 被渲染管线归一成**根相对**路径（`/img/a.png`），
 * 这是「从内容根伺服资产」的约定。桌面版没有 URL 空间，若不对接，图片会落到
 * `docvi://app/img/a.png`——那是渲染产物目录，必然 404（用户看到的是一张破图）。
 *
 * 只按**登记过的工作区 id** 取根，绝不接受绝对路径：URL 里没有磁盘路径可注入。
 * 解析后统一走 resolveServableFile（含 realpath 判定）。
 */
async function handleAssetRequest(url: URL, workspaces: WorkspaceStore): Promise<Response> {
  const segments = url.pathname.split('/').filter(Boolean)
  const rawWorkspaceId = segments.shift()
  if (!rawWorkspaceId) return new Response('Not Found', { status: 404 })
  const workspaceId = safeDecodeComponent(rawWorkspaceId)
  if (workspaceId === null) return new Response('Bad Request', { status: 400 })
  const entry = workspaces.find(workspaceId)
  if (!entry) return new Response('Not Found', { status: 404 })

  const decodedSegments = safeDecodeSegments(segments)
  if (decodedSegments === null) return new Response('Bad Request', { status: 400 })
  const rel = decodedSegments.join('/')
  const real = resolveServableFile(entry.root, rel)
  if (!real) return new Response('Forbidden', { status: 403 })
  return net.fetch(pathToFileURL(real).toString())
}

/**
 * 单文件文档的资产请求：`docvi://local/<id>/<文件名>`。
 *
 * id 由主进程在 `fileRead` 时登记（见 local-assets.ts），协议侧只做反查 +
 * containment。渲染层无法凭空构造一个可访问的根：id 是路径摘要，猜不出来，
 * 且只登记用户真正打开过的文档。
 */
async function handleLocalAssetRequest(
  url: URL,
  localAssets: LocalAssetRegistry,
): Promise<Response> {
  const segments = url.pathname.split('/').filter(Boolean)
  const rawId = segments.shift()
  if (!rawId) return new Response('Not Found', { status: 404 })
  const id = safeDecodeComponent(rawId)
  if (id === null) return new Response('Bad Request', { status: 400 })
  const root = localAssets.rootOf(id)
  if (!root) return new Response('Not Found', { status: 404 })

  const decodedSegments = safeDecodeSegments(segments)
  if (decodedSegments === null) return new Response('Bad Request', { status: 400 })
  const rel = decodedSegments.join('/')
  const real = resolveServableFile(root, rel)
  if (!real) return new Response('Forbidden', { status: 403 })
  return net.fetch(pathToFileURL(real).toString())
}

function registerProtocol(
  plugins: PluginStore,
  workspaces: WorkspaceStore,
  localAssets: LocalAssetRegistry,
): void {
  protocol.handle('docvi', request => {
    const url = new URL(request.url)
    if (url.host === 'plugin') return handlePluginRequest(url, plugins)
    if (url.host === 'asset') return handleAssetRequest(url, workspaces)
    if (url.host === 'local') return handleLocalAssetRequest(url, localAssets)
    if (url.host !== 'app') return new Response('Not Found', { status: 404 })

    const decodedPath = safeDecodeComponent(url.pathname)
    if (decodedPath === null) return new Response('Bad Request', { status: 400 })
    const rel = normalize(decodedPath).replace(/^([/\\])+/, '')
    // 路径穿越防线：规范化后仍包含 .. 段一律拒绝
    if (rel.split(/[/\\]/).some(seg => seg === '..')) {
      return new Response('Forbidden', { status: 403 })
    }
    return net.fetch(pathToFileURL(join(RENDERER_DIST, rel)).toString())
  })
}

app.on('second-instance', (_event, argv) => {
  /*
   * ⚠️ 不能 `if (!mainWindow) return`。
   *
   * 第二次启动可能在主进程还没走到 `createWindow()` 时到达（启动早期，窗口尚在
   * 初始化）。早先这里直接 return，那次「双击文件打开」就被静默吞掉——用户看到
   * 应用起来了，但打开的不是他点的那个文件。
   *
   * 正确做法：路径先进队列（`openPath` 内部先 push 再尝试 flush），窗口此刻不存在
   * 也没关系——渲染进程挂载后会主动拉 `appPendingPaths` 取走。
   */
  if (mainWindow) {
    if (!mainWindow.isVisible()) mainWindow.show()
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  } else if (app.isReady()) {
    createWindow()
  }
  for (const path of markdownArgs(argv)) openPath(path)
})

// macOS：双击关联文件 / 拖到 Dock 图标
app.on('open-file', (event, path) => {
  event.preventDefault()
  if (isMarkdownPath(path)) openPath(path)
})

app.whenReady().then(() => {
  /*
   * 清理上一次更新留下的半成品（`.part` / 安装脚本）。
   * 必须早于任何窗口创建：这些文件只是临时产物，留着占空间还容易被误点。
   */
  pruneUpdateCache()

  const plugins = createPluginStore({
    // 内置插件包不再随安装包分发（2026-11-24 组件系统退役）：打包态该目录不存在，
    // 扫描器拿到空列表即可。用户安装的插件走 userDir，与这里无关。
    builtinDir: app.isPackaged
      ? join(process.resourcesPath, 'plugins')
      : join(__dirname, '../../../../plugins'),
    userDir: join(dataDir(), 'plugins'),
    stateFile: join(dataDir(), 'plugins-state.json'),
  })

  // 工作区表要在协议注册前建好：`docvi://asset/<id>/…` 靠它把 id 换成根目录
  const workspaces = createStore()
  // 单文件文档的资产根：同样必须在协议注册前存在
  const localAssets = createLocalAssetRegistry()

  registerProtocol(plugins, workspaces, localAssets)

  /*
   * 命令行带文件启动（双击 .md / 从终端打开）必须在建窗**之前**入队：
   * `openPath` 会尝试 flush，但那一刻窗口还没有、渲染进程也没就绪，flush 会
   * 直接返回；靠的就是渲染进程挂载后主动拉取这份队列（`appPendingPaths`）。
   */
  const initialPaths = markdownArgs(process.argv)
  if (initialPaths.length) pendingPaths.push(...initialPaths)

  /*
   * 窗口在这里就创建，而不是等下面全部初始化完。
   *
   * 为什么能提前：窗口本身只依赖 `windowAppearance`（从 settings 同步读的一次）
   * 与已注册的 `docvi://` 协议；而下面那些步骤（文件监视器、设置存储、默认工作区
   * 播种、服务桥、IPC 注册）彼此独立，且全是**同步磁盘 IO**（插件目录扫描、
   * 工作区表与设置文件的 readFileSync）。原先它们在 `createWindow()` 之前串行
   * 跑完，期间窗口还不存在——用户看到的是「点了文件，应用半天没反应」。
   *
   * 提前之后，渲染进程的加载与这些初始化并行，窗口能更早出现。协议必须已经注册
   * （上面那行），否则页面首次请求 `docvi://app/index.html` 会 404 白屏。
   *
   * IPC handler 晚于窗口创建注册是安全的：渲染进程要等 preload 与页面脚本就绪
   * 才会发消息，而它拉取的第一个东西（`appPendingPaths`）在下面同步注册完毕。
   */
  createWindow()

  const watcher = createFileWatcher(
    path => {
      // 只推给窗口：由渲染层判断「缓冲区是否有改动」，主进程不持有编辑状态
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(IPC.docExternalChange, path)
      }
    },
    change => {
      /*
       * 目录结构变化：推给所有窗口。
       *
       * 用 getAllWindows 而不是 mainWindow：ipc.ts 里 settings 的同类推送也这么做，
       * 主进程不该假设「哪个窗口是主窗口」。多窗口时每个都要重扫自己的树。
       */
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed()) window.webContents.send(IPC.workspaceFilesChanged, change)
      }
    },
    // 排除规则必须与目录扫描共用一份：否则 .git 里的写入会触发整树重扫
    { isRelevant: isContentRelPath },
  )

  const settings = createSettingsStore({
    settingsFile: settingsFilePath(dataDir()),
    sessionFile: sessionFilePath(dataDir()),
  })

  /*
   * 内建默认工作区（`<文档>/docvi`）：只播种一次，给 AI 一个「不指定位置也能落笔」
   * 的地方。必须在 createServiceBridge 之前——首份服务快照要带上它的 default 标记。
   * 失败只记日志：为一个便利功能让应用起不来是本末倒置。
   *
   * 已知边界：Electron 的 `documents` 路径在用户移动/重定向「文档」目录后会变，
   * 此时旧记录仍指向旧位置、不会被自动迁移——那属于用户的文件管理决定，不代劳。
   */
  const defaultRoot = ensureDefaultWorkspace({
    store: workspaces,
    documentsDir: documentsDir(),
    isSeeded: () => settings.get().defaultWorkspaceSeeded,
    markSeeded: () => settings.update({ defaultWorkspaceSeeded: true }),
    log: message => console.log(`[default-workspace] ${message}`),
  }).root

  const service = createServiceBridge(
    createServiceManager(serviceEntryPath(__dirname)),
    workspaces,
    plugins,
    dataDir(),
    defaultRoot,
    // 分享页要跟着本机当前主题：快照在服务进程里只能以数据形式存在
    () => shareThemeFromSettings(settings.get(), plugins.list()),
  )
  // 服务状态变化 → 渲染层（启动失败、端口顺延、崩溃重启都要能被看见）
  service.onState(state => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(IPC.serviceChanged, state)
    }
  })

  /*
   * 外壳行为（自启动 / 关闭留托盘）。
   *
   * 托盘只在「关闭留托盘」开启时创建：没开却常驻一个托盘图标，用户会觉得
   * 关不干净。自启动读注册表实际值——设置文件只是愿望，注册表才是事实
   * （用户可能手动删掉了 Run 键，这时 UI 必须显示为「关闭」）。
   */
  closeToTrayEnabled = settings.get().desktop.closeToTray
  // 建窗之前先定好配色：否则浅色主题启动会闪一帧深色窗口按钮
  applyWindowAppearance(settings.get().theme === 'paper' ? 'light' : 'dark')

  const showWindow = (): void => {
    if (!mainWindow) {
      createWindow()
      return
    }
    focusWindow(mainWindow)
  }

  const ensureTray = (): void => {
    // 无头运行时托盘图标本身就是桌面上的可见残留，而它也没有东西可点
    if (HEADLESS) return
    if (closeToTrayEnabled && !trayHandle) {
      trayHandle = createTray({
        statusLabel: () => {
          const state = service.state()
          return state.running ? `MCP :${state.port}` : '服务未运行'
        },
        show: showWindow,
        quit: () => {
          markQuitting()
          app.quit()
        },
      })
    }
  }
  ensureTray()

  /*
   * macOS 应用菜单必须在窗口与 showWindow 都就绪之后装：菜单里的「设置 / 打开
   * 主窗口 / 关闭标签」都要么走 IPC、要么直接操作窗口。
   */
  installApplicationMenu({
    isDev: !app.isPackaged,
    send: sendMenuAction,
    showWindow,
  })

  // 启动时按设置文件里的愿望对齐注册表：两边不一致时以愿望为准修一次
  void (async () => {
    const desired = settings.get().desktop.autostart
    const actual = await readAutostart()
    if (actual.error) return
    if (desired !== actual.enabled) await writeAutostart(desired)
  })()

  const desktopHost: DesktopHostOptions = {
    async desktopPrefs() {
      const autostart = await readAutostart()
      return {
        // 优先报告注册表实际值：设置文件与磁盘不一致时，用户该看到磁盘的真相
        autostart: autostart.enabled,
        autostartCommand: autostart.command,
        closeToTray: settings.get().desktop.closeToTray,
        error: autostart.error,
      }
    },
    async setAutostart(enabled) {
      const next = await writeAutostart(enabled)
      if (!next.error) settings.update({ desktop: { autostart: enabled } })
      const current = await readAutostart()
      return {
        autostart: current.enabled,
        autostartCommand: current.command,
        closeToTray: settings.get().desktop.closeToTray,
        error: next.error ?? current.error,
      }
    },
    async setCloseToTray(enabled) {
      settings.update({ desktop: { closeToTray: enabled } })
      closeToTrayEnabled = enabled
      if (enabled) {
        ensureTray()
      } else {
        // 关掉这个开关就不该再有托盘图标：先销毁，否则用户找不到入口关它
        trayHandle?.destroy()
        trayHandle = null
        // 窗口若此刻是隐藏状态（之前被「留托盘」藏起来），必须重新显示，
        // 否则应用会变成「没有窗口也没有托盘」的幽灵进程
        if (mainWindow && !mainWindow.isVisible()) mainWindow.show()
      }
      return {
        autostart: (await readAutostart()).enabled,
        autostartCommand: (await readAutostart()).command,
        closeToTray: enabled,
        error: null,
      }
    },
    setWindowTheme(appearance) {
      applyWindowAppearance(appearance === 'light' ? 'light' : 'dark')
    },
  }

  registerIpc(
    workspaces,
    createRecent(),
    watcher,
    plugins,
    service,
    settings,
    desktopHost,
    localAssets,
    defaultRoot,
  )

  // preload 在窗口创建前同步取一次设置：避免首帧用默认主题再切回来（闪一下）。
  // 这是唯一一个同步 IPC：只发生在进程启动阶段，且返回值极小。
  ipcMain.on(IPC.settingsSnapshot, event => {
    event.returnValue = settings.get()
  })

  // 窗口关闭时释放所有文件监视句柄
  app.on('before-quit', () => {
    // 先置位：close 处理器据此放行真正的关闭（否则托盘会把退出拦下来）
    markQuitting()
    watcher.closeAll()
    settings.close()
    trayHandle?.destroy()
    trayHandle = null
    // 服务是独立进程：不显式停掉的话会留一个后台进程占端口
    service.stop()
    // 埋点攒批窗口里可能还有没落盘的记录：退出前写掉，否则这次卡顿的现场就丢了
    flushPerfSamples()
    // 定时器会吊住事件循环，退出前必须清掉
    stopUpdateWatcher()
  })

  // 「待打开队列」只在主进程有状态，直接在这里挂 handler，避免 ipc.ts 反向依赖入口
  ipcMain.handle(IPC.appPendingPaths, () => ({ ok: true, data: takePendingPaths() }))

  /*
   * 后台检查更新。
   *
   * 只在命中新版本时推事件让界面弹窗，其余情况全静默——后台任务没有可执行
   * 动作时不该打断用户。开关与「以后再说」的版本号都从设置里现读：用户改了
   * 设置不必重启，下一轮 tick 就按新值走。
   */
  startUpdateWatcher({
    enabled: () => settings.get().autoCheckUpdates,
    dismissedVersion: () => settings.get().dismissedUpdateVersion,
    onAvailable: result => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.webContents.send(IPC.appUpdateAvailable, result)
      }
    },
    log: message => console.log(`[update] ${message}`),
  })

  /*
   * Dock 图标点击。
   *
   * 不能只看「窗口数量为 0」：开了「关闭留托盘」后窗口是被 hide() 的，对象还在，
   * 用户点 Dock 会什么都没发生。窗口存在就显式显示并聚焦。
   */
  app.on('activate', () => {
    if (!mainWindow) createWindow()
    else focusWindow(mainWindow)
  })
})

app.on('window-all-closed', () => {
  // 开了「关闭留托盘」时窗口只是隐藏，不会走到这里；真的没有窗口了才退出
  if (process.platform !== 'darwin' && !closeToTrayEnabled) app.quit()
})
