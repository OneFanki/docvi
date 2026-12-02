<script setup lang="ts">
import { Blocks, Menu, PanelLeft, PanelRight, Search, Settings } from 'lucide-vue-next'
import { onMounted, ref } from 'vue'

import { useI18n } from '../lib/i18n'
import { IS_MAC, MOD_LABEL } from '../lib/shortcuts'

/**
 * 标题栏：44px，整条是系统拖拽区。
 *
 * 交互元素必须挂 `no-drag`——否则在拖拽区上的点击会被窗口管理器吃掉，
 * 表现为「按钮按不动」（旧壳踩过同类问题）。
 *
 * **这里不放工作区标识**：标题栏在标签之上，任何放在这里的东西都会被读成
 * 「全局状态」，而工作区是标签内的上下文。工作区名显示在标签内的目录树顶部。
 *
 * **这里也不放主题切换**：主题是「选一套」，不是「翻到反面」。两套主题时
 * 一个翻转按钮勉强成立，插件主题进来后它只能在内置两套之间来回，等于对
 * 用户说谎。主题选择统一收在状态栏右下角的下拉里（见 StatusBar / ThemeMenu），
 * 那里能列出全部主题。
 *
 * 搜索是**长得像输入框的按钮**：真正的搜索发生在 Ctrl+K 浮层里，这个框只是
 * 把「有个全局搜索」这件事放到第一眼能看到的位置，点击即开浮层。它不可输入，
 * 因此也不需要处理输入法、焦点与 Esc 语义。
 */
defineProps<{
  /** 当前标签是否显示目录树（决定左侧按钮是否可用） */
  treeAvailable: boolean
  treeVisible: boolean
  outlineAvailable: boolean
  outlineVisible: boolean
  /** 「文件」菜单当前是否展开（父组件持有开合态，这里只用于 aria-expanded） */
  fileMenuOpen: boolean
}>()

const emit = defineEmits<{
  openPalette: []
  toggleTree: []
  toggleOutline: []
  openSettings: []
  /** 桌面端的插件中心（容器读者面没有安装能力，入口由父组件按宿主编排） */
  openPlugins: []
  /** 打开「文件」菜单；菜单内容与定位由父组件负责 */
  fileMenu: []
}>()

const { t } = useI18n()

/**
 * 菜单按钮元素：父组件的菜单面板要拿它当锚点算弹出位置。
 * 只暴露 DOM 节点，不把菜单开合与菜单内容下沉到这里——标题栏只负责入口。
 */
const fileButton = ref<HTMLElement | null>(null)

defineExpose({ fileButton })

/**
 * 是否为开发版（未打包）。
 *
 * 开发版与安装版的数据目录、单实例锁都已分开（见 main/dev-data.ts），两个窗口
 * 可以同时开着；名字上也必须能区分，否则任务栏里是两个一模一样的「docvi」。
 * 用 `packaged` 而不是去读环境变量：判据只有一个，就是 Electron 自己的结论。
 */
const devBuild = ref(false)
onMounted(async () => {
  const info = await window.docvi.appRuntimeInfo()
  if (info.ok) devBuild.value = !info.data.packaged
})
</script>

<template>
  <header class="titlebar" :class="{ 'is-mac': IS_MAC }">
    <!--
      左上角只有「菜单入口」+（开发版的）dev 徽标，没有品牌标记。

      为什么不放 logo：窗口本身已有系统级应用标识（任务栏图标、窗口标题、Dock），
      标题栏里再画一个 logo 是第三次重复；它还会让菜单按钮看起来像 logo 的附属品。
      dev 徽标是唯一例外——它区分「开发版 / 安装版」这两个外观完全相同的窗口，
      那个信息系统里没有。
    -->
    <span v-if="devBuild" class="titlebar__dev">dev</span>

    <!--
      菜单入口（仅 Windows/Linux 渲染，macOS 有原生菜单）。

      **用图标而不是文字「文件」**：标题栏右侧整组是图标，左侧放文字按钮会让
      一条标题栏出现两套视觉语言。汉堡图标是公认的「菜单在这里」信号，缩放
      窗口时也不占用宽度。
    -->
    <button
      v-if="!IS_MAC"
      ref="fileButton"
      v-tooltip="t('titlebar.fileMenu')"
      class="titlebar__icon titlebar__file no-drag"
      type="button"
      aria-haspopup="menu"
      :aria-expanded="fileMenuOpen"
      :aria-label="t('titlebar.fileMenu')"
      @click="emit('fileMenu')"
    >
      <Menu :size="15" :stroke-width="1.7" />
    </button>

    <div class="titlebar__spacer" />

    <button
      v-tooltip="{
        text: `${t('titlebar.searchPlaceholder')}（${MOD_LABEL}+K）`,
        placement: 'bottom',
      }"
      class="titlebar__search no-drag"
      type="button"
      :aria-label="t('titlebar.searchPlaceholder')"
      @click="emit('openPalette')"
    >
      <Search :size="13" :stroke-width="1.8" class="titlebar__search-icon" aria-hidden="true" />
      <span class="titlebar__search-text">{{ t('titlebar.searchPlaceholder') }}</span>
      <kbd class="titlebar__search-key">{{ MOD_LABEL }} K</kbd>
    </button>

    <div class="titlebar__group no-drag">
      <button
        v-tooltip="{ text: `${t('titlebar.toggleTree')}（${MOD_LABEL}+B）`, placement: 'bottom' }"
        class="titlebar__icon"
        type="button"
        :disabled="!treeAvailable"
        :aria-pressed="treeVisible"
        :aria-label="t('titlebar.toggleTree')"
        :class="{ 'is-on': treeAvailable && treeVisible }"
        @click="emit('toggleTree')"
      >
        <PanelLeft :size="15" :stroke-width="1.7" />
      </button>

      <button
        v-tooltip="{
          text: `${t('titlebar.toggleOutline')}（${MOD_LABEL}+Alt+B）`,
          placement: 'bottom',
        }"
        class="titlebar__icon"
        type="button"
        :disabled="!outlineAvailable"
        :aria-pressed="outlineVisible"
        :aria-label="t('titlebar.toggleOutline')"
        :class="{ 'is-on': outlineAvailable && outlineVisible }"
        @click="emit('toggleOutline')"
      >
        <PanelRight :size="15" :stroke-width="1.7" />
      </button>

      <!--
        设置入口：删掉左侧图标栏后，设置只剩命令面板一个入口，等于没有。
        页面型标签（设置/插件）本身可以关掉，所以入口必须常驻。
      -->
      <button
        v-tooltip="{ text: t('titlebar.settings'), placement: 'bottom' }"
        class="titlebar__icon"
        type="button"
        :aria-label="t('titlebar.settings')"
        @click="emit('openSettings')"
      >
        <Settings :size="15" :stroke-width="1.7" />
      </button>

      <!--
        插件中心：桌面端有插件安装与启停。
        常驻在标题栏而不是塞进设置——插件会新增组件与主题，是「扩展能力」的
        一级入口，藏进设置等于没人知道它能扩展。
      -->
      <button
        v-tooltip="{ text: t('app.plugins'), placement: 'bottom' }"
        class="titlebar__icon"
        type="button"
        :aria-label="t('app.plugins')"
        @click="emit('openPlugins')"
      >
        <Blocks :size="15" :stroke-width="1.7" />
      </button>
    </div>
  </header>
</template>

<style scoped>
.titlebar {
  position: relative;
  height: var(--dv-ui-titlebar-h);
  flex: none;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 12px;
  background: var(--dv-ui-bg);
  border-bottom: 1px solid var(--dv-ui-line-soft);
  -webkit-app-region: drag;
  /* 为 Windows 原生窗口按钮留出空间（titleBarOverlay 宽度） */
  padding-right: 148px;
}

/*
 * macOS：窗口控制按钮（红绿灯）在**左侧**，主进程把三个按钮放在 x=12。
 * 左边必须让出约 78px，否则品牌标记会被压在红绿灯下面；右侧没有原生按钮，
 * Windows 的 148px overlay 占位必须收回，否则四个入口离右边缘差出一大截。
 */
.titlebar.is-mac {
  padding-left: 78px;
  padding-right: 12px;
}

.no-drag {
  -webkit-app-region: no-drag;
}

/*
 * 汉堡菜单按钮复用 `.titlebar__icon`（28×28、hover 变 surface-2），
 * 这里只补「展开时保持点亮」——与右侧面板开关按钮的 is-on 行为一致。
 * 不另写一套尺寸：标题栏里所有图标按钮必须是同一个规格。
 */
.titlebar__file[aria-expanded='true'] {
  background: var(--dv-ui-surface-3);
  color: var(--dv-ui-text);
}

/*
 * 开发版徽标：与安装版并排时唯一的名称差异。
 *
 * 刻意做小、做灰——它是给开发者认窗口用的，不是产品的一部分。
 * 不放进 i18n：这是构建形态标记，不是需要翻译的界面文案。
 */
.titlebar__dev {
  padding: 1px 5px;
  border: 1px solid var(--dv-c-border);
  border-radius: 4px;
  font-size: 10px;
  font-weight: 600;
  line-height: 1.4;
  color: var(--dv-ui-text-muted);
}

/*
 * 伪输入框：和真输入框视觉一致，但不接收输入。
 *
 * 绝对居中于**窗口**（`left: 50%` 相对标题栏的 padding box，含右侧 overlay 占位），
 * 所以左右留白不对称也不会让它偏。宽度随窗口收缩，避免在窄窗口压到右侧按钮
 * （窗口最小 880px：30vw=264px，右缘距窗口按钮仍有 160px 余量）。
 */
.titlebar__search {
  position: absolute;
  left: 50%;
  top: 50%;
  transform: translate(-50%, -50%);
  width: clamp(160px, 30vw, 320px);
  height: 26px;
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 0 8px;
  border: 1px solid var(--dv-ui-line-soft);
  border-radius: var(--dv-ui-radius-sm);
  background: var(--dv-ui-surface-1);
  color: var(--dv-ui-text-dim);
  font-size: 12px;
  cursor: pointer;
  transition:
    background var(--dv-ui-dur-1) var(--dv-ui-ease),
    border-color var(--dv-ui-dur-1) var(--dv-ui-ease);
}

.titlebar__search:hover {
  border-color: var(--dv-ui-line);
  background: var(--dv-ui-surface-2);
  color: var(--dv-ui-text-muted);
}

.titlebar__search-icon {
  flex: none;
}

.titlebar__search-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: left;
}

.titlebar__search-key {
  flex: none;
  padding: 1px 5px;
  border: 1px solid var(--dv-ui-line-soft);
  border-radius: 4px;
  font-size: 10px;
  font-family: inherit;
  color: var(--dv-ui-text-dim);
}

.titlebar__spacer {
  flex: 1;
}

.titlebar__group {
  display: flex;
  align-items: center;
  gap: 2px;
}

.titlebar__icon {
  width: 28px;
  height: 28px;
  display: grid;
  place-items: center;
  border: none;
  border-radius: var(--dv-ui-radius-sm);
  background: transparent;
  color: var(--dv-ui-text-muted);
  cursor: pointer;
  transition:
    background var(--dv-ui-dur-1) var(--dv-ui-ease),
    color var(--dv-ui-dur-1) var(--dv-ui-ease);
}

.titlebar__icon:hover:not(:disabled) {
  background: var(--dv-ui-surface-2);
  color: var(--dv-ui-text);
}

/* 面板可见时按钮保持点亮：用户一眼就能看出这个按钮控制的是哪块面板 */
.titlebar__icon.is-on {
  background: var(--dv-ui-surface-3);
  color: var(--dv-ui-text);
}

.titlebar__icon:disabled {
  opacity: 0.3;
  cursor: default;
}
</style>
