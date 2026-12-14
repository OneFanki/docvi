<script setup lang="ts">
import { nextTick, ref, watch } from 'vue'
import { Check, FolderOpen, FileText, Share2, Trash2, X } from 'lucide-vue-next'

import type { WorkspaceEntry } from '@docvi/shared'

import { useI18n } from '../lib/i18n'

/**
 * 工作区弹窗（左栏顶部切换器 / Ctrl+1 的唯一去向）。
 *
 * 为什么居中弹窗而不是下拉框：
 *  - 下拉框贴着按钮，条目多了会被窗口边缘裁掉，还得自己算翻转；
 *  - 这里不止「选一个」，还有分享 / 移除 / 打开新目录几个动作，菜单项挤在
 *    一个窄条里读起来费劲；弹窗有标题、有分组、有空间写路径；
 *  - 居中是「一次决策」的语义——选完就关，不像下拉框那样容易被误读成常驻侧栏。
 *
 * 每个工作区卡片自己带「分享 / 移除」：早先这些动作只作用于当前工作区，
 * 想删掉一个不用的库得先切过去、再开一次弹窗——把一个管理动作变成了两步，
 * 而且第一步会顺带换掉整棵目录树。
 *
 * 只做选择与派发，不碰 store：切换 / 添加 / 移除都在 App 里（那里才知道标签要不要跟）。
 */
const props = defineProps<{
  open: boolean
  workspaces: WorkspaceEntry[]
  activeId: string | null
}>()

const emit = defineEmits<{
  /** 切到某个工作区（只换左栏的树） */
  switch: [id: string]
  addFolder: []
  openFile: []
  /** 分享指定工作区的目录 */
  share: [id: string]
  /** 移除指定工作区 */
  remove: [id: string]
  close: []
}>()

const { t } = useI18n()
const panel = ref<HTMLElement | null>(null)

watch(
  () => props.open,
  async open => {
    if (!open) return
    await nextTick()
    // 焦点落到当前工作区按钮（兜底到面板本身）：键盘用户开窗后按 Esc 能立刻关闭
    const target =
      panel.value?.querySelector<HTMLElement>('[data-current="true"] button') ?? panel.value
    target?.focus()
  },
)

function onKeydown(event: KeyboardEvent): void {
  if (!props.open) return
  if (event.key === 'Escape') {
    event.preventDefault()
    emit('close')
  }
}

function pick(id: string): void {
  // 选当前这个就是「什么都不用做」：直接关窗，不重新加载树
  if (id === props.activeId) {
    emit('close')
    return
  }
  emit('switch', id)
}
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="overlay" @mousedown.self="emit('close')" @keydown="onKeydown">
      <div
        ref="panel"
        class="wsdialog"
        tabindex="-1"
        role="dialog"
        aria-modal="true"
        aria-labelledby="ws-title"
      >
        <div class="wsdialog__head">
          <h2 id="ws-title" class="wsdialog__title">{{ t('ws.dialog.title') }}</h2>
          <button
            class="wsdialog__close"
            type="button"
            :aria-label="t('confirm.cancel')"
            @click="emit('close')"
          >
            <X :size="14" :stroke-width="1.8" />
          </button>
        </div>

        <!--
          网格排布：工作区名字通常很短（`docvi`、`ba`），一行一个会把弹窗拉成
          又窄又长的清单，路径也必然被截断。两列让名字和路径各有足够宽度，
          弹窗本身也能放宽到读起来舒服的尺寸。
        -->
        <ul class="wsdialog__grid">
          <li v-for="item in workspaces" :key="item.id">
            <div
              class="wscard"
              :class="{ 'is-current': item.id === activeId }"
              :data-current="item.id === activeId"
            >
              <button class="wscard__pick" type="button" :title="item.root" @click="pick(item.id)">
                <span class="wscard__mark" aria-hidden="true">
                  <Check v-if="item.id === activeId" :size="13" :stroke-width="2.2" />
                </span>
                <span class="wscard__body">
                  <span class="wscard__name">{{ item.name }}</span>
                  <span class="wscard__root">{{ item.root }}</span>
                </span>
              </button>

              <div class="wscard__acts">
                <button
                  v-tooltip="t('ws.shareDir')"
                  class="wscard__act"
                  type="button"
                  :aria-label="t('ws.shareDir')"
                  @click="emit('share', item.id)"
                >
                  <Share2 :size="13" :stroke-width="1.8" />
                </button>
                <button
                  v-if="!item.default"
                  v-tooltip="t('ws.remove')"
                  class="wscard__act wscard__act--danger"
                  type="button"
                  :aria-label="t('ws.remove')"
                  @click="emit('remove', item.id)"
                >
                  <Trash2 :size="13" :stroke-width="1.8" />
                </button>
              </div>
            </div>
          </li>
        </ul>

        <!--
          底栏只剩「加东西进来」两个动作。分享与移除已经下沉到每张卡片上，
          这里不再重复——两组动作混在一排还会因为中文标签太长被挤成两行。
        -->
        <div class="wsdialog__actions">
          <button class="wsaction" type="button" @click="emit('addFolder')">
            <FolderOpen :size="13" :stroke-width="1.8" aria-hidden="true" />
            {{ t('cmd.openFolder') }}
          </button>
          <button class="wsaction" type="button" @click="emit('openFile')">
            <FileText :size="13" :stroke-width="1.8" aria-hidden="true" />
            {{ t('cmd.openFile') }}
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.overlay {
  position: fixed;
  inset: 0;
  z-index: 100;
  display: grid;
  place-items: center;
  background: rgb(0 0 0 / 42%);
}

.wsdialog {
  width: min(720px, calc(100vw - 64px));
  max-height: min(640px, calc(100vh - 96px));
  display: flex;
  flex-direction: column;
  padding: 16px;
  border: 1px solid var(--dv-ui-line);
  border-radius: var(--dv-ui-radius-md);
  background: var(--dv-ui-surface-2);
  box-shadow: var(--dv-ui-shadow-2);
  outline: none;
}

.wsdialog__head {
  display: flex;
  align-items: center;
  gap: 8px;
}

.wsdialog__title {
  flex: 1;
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--dv-ui-text);
}

.wsdialog__close {
  display: grid;
  place-items: center;
  width: 24px;
  height: 24px;
  border: none;
  border-radius: var(--dv-ui-radius-sm);
  background: transparent;
  color: var(--dv-ui-text-muted);
  cursor: pointer;
}

.wsdialog__close:hover {
  background: var(--dv-ui-surface-3);
  color: var(--dv-ui-text);
}

.wsdialog__grid {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  margin: 12px 0 0;
  padding: 0;
  list-style: none;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
  /* 单列时卡片铺满；两列时高度对齐，不会因为名字长短参差 */
  align-content: start;
}

/* 只有一个工作区时不必留半列空白 */
@media (max-width: 560px) {
  .wsdialog__grid {
    grid-template-columns: minmax(0, 1fr);
  }
}

.wscard {
  display: flex;
  align-items: center;
  gap: 0;
  border: 1px solid var(--dv-ui-line-soft);
  border-radius: var(--dv-ui-radius-sm);
  background: var(--dv-ui-surface-1);
  overflow: hidden;
  transition:
    background var(--dv-ui-dur-1) var(--dv-ui-ease),
    border-color var(--dv-ui-dur-1) var(--dv-ui-ease);
}

/*
 * hover 底色在整卡上，操作区不能有独立底色，否则露出卡片裸底形成竖条。
 * 分享 / 删除按钮默认全透明，浮现时叠在同一块 surface-2 上，左右两侧没有色差。
 */
.wscard:hover {
  border-color: var(--dv-ui-line);
  background: var(--dv-ui-surface-2);
}

.wscard:focus-within {
  background: var(--dv-ui-surface-2);
}

.wscard.is-current {
  border-color: var(--dv-ui-accent);
}

/* 整块可点：名字、路径、留白都算命中区，不必瞄准文字 */
.wscard__pick {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 10px;
  border: none;
  background: transparent;
  text-align: left;
  cursor: pointer;
}

.wscard__mark {
  flex: none;
  width: 13px;
  display: grid;
  place-items: center;
  color: var(--dv-ui-accent);
}

.wscard__body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.wscard__name {
  font-size: 12.5px;
  font-weight: 560;
  color: var(--dv-ui-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 长路径从尾部截断：目录的尾部才是用户真正在找的那一段 */
.wscard__root {
  direction: rtl;
  text-align: left;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--dv-font-mono);
  font-size: 10.5px;
  color: var(--dv-ui-text-dim);
}

/*
 * 每张卡片自己的操作。默认淡出、悬浮或聚焦时浮现：三个图标常驻会让每张
 * 卡片看起来像工具栏，而这两个动作在一次会话里用不到几次。
 * 触摸设备没有 hover，用 :focus-within 兜住键盘与触摸。
 */
.wscard__acts {
  flex: none;
  display: flex;
  align-items: center;
  gap: 1px;
  padding-right: 6px;
  opacity: 0;
  transition: opacity var(--dv-ui-dur-1) var(--dv-ui-ease);
}

.wscard:hover .wscard__acts,
.wscard:focus-within .wscard__acts {
  opacity: 1;
}

.wscard__act {
  display: grid;
  place-items: center;
  width: 24px;
  height: 24px;
  border: none;
  border-radius: var(--dv-ui-radius-sm);
  background: transparent;
  color: var(--dv-ui-text-dim);
  cursor: pointer;
}

.wscard__act:hover {
  background: var(--dv-ui-surface-3);
  color: var(--dv-ui-text);
}

.wscard__act--danger:hover {
  background: color-mix(in srgb, var(--dv-ui-danger) 14%, transparent);
  color: var(--dv-ui-danger);
}

.wsdialog__actions {
  flex: none;
  display: flex;
  align-items: center;
  gap: 4px;
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--dv-ui-line-soft);
}

/* 中文标签不换行：这四个字「添加文档目录」一旦折行，整排按钮就散了 */
.wsaction {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 12px;
  border: 1px solid var(--dv-ui-line-soft);
  border-radius: var(--dv-ui-radius-sm);
  background: transparent;
  color: var(--dv-ui-text-2);
  font: inherit;
  font-size: 12px;
  white-space: nowrap;
  cursor: pointer;
}

.wsaction:hover {
  background: var(--dv-ui-surface-3);
  border-color: var(--dv-ui-line);
  color: var(--dv-ui-text);
}
</style>
