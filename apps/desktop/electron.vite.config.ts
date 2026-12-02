import { resolve } from 'node:path'
import vue from '@vitejs/plugin-vue'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'

/**
 * 三段构建：main / preload / renderer。
 *
 * electron-vite 按约定识别入口（src/main/index.ts、src/preload/index.ts、
 * src/renderer/index.html），产物落在 out/{main,preload,renderer}。
 *
 * ⚠️ preload 必须产出 CommonJS：sandbox 渲染进程只加载 CJS preload，
 * ESM 会被静默忽略——窗口正常显示但 `window.docvi` 不存在（S0 实测踩到）。
 * 5.0.0 的类型未声明 `build.lib`，运行时支持，故断言绕过（升级后删除）。
 *
 * renderer 需要能解析同仓 workspace 包（renderer-core / shared），因此别名显式
 * 指向源码入口。插件不进本仓：安装后的插件由 `docvi://plugin/` 协议伺服，不走 Vite。
 */
const aliases = {
  '@docvi/shared': resolve('../../packages/shared/src/index.ts'),
  // 顺序敏感：更具体的入口必须排在包根之前（alias 是前缀匹配）
  '@docvi/renderer-core/markdown': resolve('../../packages/renderer-core/src/markdown.ts'),
  '@docvi/renderer-core': resolve('../../packages/renderer-core/src/index.ts'),
  '@docvi/editor': resolve('../../packages/editor/src/index.ts'),
  '@renderer': resolve('src/renderer/src'),
}

export default defineConfig({
  main: {
    // 服务进程要用 renderer-core 的 Markdown 管线渲染分享页：workspace 包必须打进产物，
    // 不能 external——打包后的 app 里没有 pnpm 的 workspace 软链
    // yaml 也内联：安装包里不带 node_modules（pnpm workspace 软链进 asar 既大又脆弱），
    // 主进程/服务进程运行期依赖必须是零外部包
    //
    // ⚠️ 这份清单必须覆盖 main / service 里每一个**值引用**的包，漏一个不会在开发或
    // verify:app 里暴露（那些环境 node_modules 齐全），只在安装包启动时炸成
    // ERR_MODULE_NOT_FOUND——v1.0.0-pre.1 就是这样：plugin-runtime 漏了，装机即弹窗。
    // 由 scripts/check-bundle-deps.mjs 在构建后静态断言，不再靠人记。
    plugins: [
      externalizeDepsPlugin({
        exclude: ['@docvi/shared', '@docvi/renderer-core', '@docvi/plugin-runtime', 'yaml'],
      }),
    ],
    resolve: { alias: aliases },
    // 服务进程是 main 构建的第二个入口：产物 out/main/service.js，由 utilityProcess.fork 拉起，
    // 也可独立运行（--service 档）。electron-vite 5.0 的类型按 Vite 7 声明，本仓锁在 Vite 5，
    // 运行时支持 rollupOptions，故与 preload 的 lib 同样用断言绕过类型。
    build: {
      rollupOptions: {
        input: { index: resolve('src/main/index.ts'), service: resolve('src/service/index.ts') },
      },
    } as never,
  },
  preload: {
    plugins: [externalizeDepsPlugin({ exclude: ['@docvi/shared'] })],
    resolve: { alias: aliases },
    build: { lib: { formats: ['cjs'] } } as never,
  },
  renderer: {
    root: resolve('src/renderer'),
    resolve: { alias: aliases },
    plugins: [vue()],
    server: {
      // packages/ 在本应用根目录之外，需放行
      fs: { allow: [resolve('../..')] },
    },
  },
})
