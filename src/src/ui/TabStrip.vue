<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { t, tDynamic } from '../i18n/index.ts';
import { displayTabName } from '../features/tabs/model.ts';

export interface ShellTab {
  id: string;
  name: string;
  badge?: number;
  oldCount?: number;
}

const props = defineProps<{
  tabs: ShellTab[];
  activeIndex: number;
}>();

const emit = defineEmits<{
  (e: 'select', id: string): void;
  (e: 'create'): void;
  (e: 'rename', id: string, name: string): void;
  (e: 'request-delete', id: string): void;
  (e: 'move', id: string, toIndex: number): void;
  (e: 'request-clear-old', id: string): void;
}>();

const barEl = ref<HTMLElement | null>(null);
const renamingId = ref<string | null>(null);
const renameValue = ref('');
let renameDone = false;
const dragId = ref<string | null>(null);
const dragOverId = ref<string | null>(null);
const dragAfter = ref(false);
const menu = ref<{ tabId: string; x: number; y: number } | null>(null);

const displayName = displayTabName;

const menuTab = computed(() => (menu.value ? props.tabs.find((tab) => tab.id === menu.value?.tabId) ?? null : null));
const menuIndex = computed(() => (menuTab.value ? props.tabs.findIndex((tab) => tab.id === menuTab.value?.id) : -1));

function startRename(tabId: string): void {
  const tab = props.tabs.find((item) => item.id === tabId);
  if (!tab) return;
  closeMenu();
  renamingId.value = tabId;
  renameValue.value = displayName(tab.name);
  renameDone = false;
  void nextTick(() => {
    const input = barEl.value?.querySelector<HTMLInputElement>('.tab-input');
    if (input) {
      input.focus();
      input.select();
    }
  });
}

function commitRename(save: boolean): void {
  const id = renamingId.value;
  if (!id || renameDone) return;
  renameDone = true;
  const tab = props.tabs.find((item) => item.id === id);
  const value = renameValue.value.trim().slice(0, 16);
  renamingId.value = null;
  if (save && tab && value && value !== tab.name) emit('rename', id, value);
}

function onRenameKeydown(e: KeyboardEvent): void {
  if (e.isComposing || e.keyCode === 229) return;
  e.stopPropagation();
  if (e.key === 'Enter') {
    e.preventDefault();
    commitRename(true);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    commitRename(false);
  }
}

function onTabClick(e: MouseEvent, tab: ShellTab): void {
  if ((e.target as HTMLElement | null)?.closest?.('.tab-x')) return;
  if (renamingId.value === tab.id) return;
  closeMenu();
  emit('select', tab.id);
}

function onTabDblClick(e: MouseEvent, tab: ShellTab): void {
  if ((e.target as HTMLElement | null)?.closest?.('.tab-x')) return;
  if (renamingId.value === tab.id) return;
  e.preventDefault();
  startRename(tab.id);
}

function onTabKeydown(e: KeyboardEvent, tab: ShellTab): void {
  if (e.isComposing || e.keyCode === 229) return;
  if (renamingId.value === tab.id) return;
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    emit('select', tab.id);
  } else if (e.key === 'F2') {
    e.preventDefault();
    startRename(tab.id);
  } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    const idx = props.tabs.findIndex((item) => item.id === tab.id);
    const next = idx + (e.key === 'ArrowRight' ? 1 : -1);
    if (idx < 0 || next < 0 || next >= props.tabs.length) return;
    e.preventDefault();
    const target = props.tabs[next];
    emit('select', target.id);
    void nextTick(() => {
      barEl.value?.querySelector<HTMLElement>(`.tab[data-tab="${target.id}"]`)?.focus({ preventScroll: true });
    });
  } else if (e.key === 'Home' || e.key === 'End') {
    if (!props.tabs.length) return;
    e.preventDefault();
    const target = props.tabs[e.key === 'Home' ? 0 : props.tabs.length - 1];
    emit('select', target.id);
    void nextTick(() => {
      barEl.value?.querySelector<HTMLElement>(`.tab[data-tab="${target.id}"]`)?.focus({ preventScroll: true });
    });
  }
}

function requestDelete(id: string): void {
  closeMenu();
  emit('request-delete', id);
}

/**
 * `+` uses mousedown.prevent so clicking it while a rename input is focused does not
 * blur/commit first (which would shift the button and swallow the click, ).
 * Commit the old name here, then create the new tab and enter its rename.
 */
function onAddClick(): void {
  if (renamingId.value) commitRename(true);
  emit('create');
}

/* ---------------- context menu ---------------- */

function openMenu(tab: ShellTab, e: MouseEvent): void {
  e.preventDefault();
  if (renamingId.value) commitRename(true);
  const margin = 8;
  const maxX = typeof window !== 'undefined' ? Math.max(margin, window.innerWidth - 196) : e.clientX;
  const maxY = typeof window !== 'undefined' ? Math.max(margin, window.innerHeight - 236) : e.clientY;
  menu.value = { tabId: tab.id, x: Math.min(e.clientX, maxX), y: Math.min(e.clientY, maxY) };
  void nextTick(() => {
    const first = document.querySelector<HTMLButtonElement>('.ctxmenu button:not(:disabled)');
    first?.focus({ preventScroll: true });
  });
}

function closeMenu(restoreFocus = false): void {
  const id = menu.value?.tabId;
  menu.value = null;
 // closing the context menu from the keyboard returns focus to its tab.
  if (restoreFocus && id) {
    void nextTick(() => {
      barEl.value?.querySelector<HTMLElement>(`.tab[data-tab="${id}"]`)?.focus({ preventScroll: true });
    });
  }
}

function menuRename(): void {
  const id = menuTab.value?.id;
  if (!id) return;
  closeMenu();
  startRename(id);
}

function menuMove(dir: -1 | 1): void {
  const tab = menuTab.value;
  if (!tab) return;
  const idx = menuIndex.value;
  const next = idx + dir;
  if (next < 0 || next >= props.tabs.length) return;
  closeMenu(true);
  emit('move', tab.id, next);
}

function menuClearOld(): void {
  const tab = menuTab.value;
  if (!tab || !tab.oldCount) return;
  closeMenu(true);
  emit('request-clear-old', tab.id);
}

function menuDelete(): void {
  const tab = menuTab.value;
  if (!tab) return;
  closeMenu(true);
  emit('request-delete', tab.id);
}

function onDocMousedown(e: MouseEvent): void {
  if (!menu.value) return;
  if ((e.target as HTMLElement | null)?.closest?.('.ctxmenu')) return;
  closeMenu();
}

function onDocKeydown(e: KeyboardEvent): void {
  if (e.isComposing || e.keyCode === 229) return;
  if (!menu.value) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    closeMenu(true);
    return;
  }
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
 // arrow keys cycle through context-menu items.
    const btns = Array.from(document.querySelectorAll<HTMLButtonElement>('.ctxmenu button:not(:disabled)'));
    if (!btns.length) return;
    const cur = btns.indexOf(document.activeElement as HTMLButtonElement);
    const next = (cur + (e.key === 'ArrowDown' ? 1 : -1) + btns.length) % btns.length;
    e.preventDefault();
    btns[next].focus({ preventScroll: true });
  }
}

/* ---------------- drag sorting ---------------- */

function onDragStart(e: DragEvent, tab: ShellTab): void {
  if (renamingId.value) commitRename(true);
  dragId.value = tab.id;
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/x-xinlocklite-tab', tab.id);
  }
}

function onDragOver(e: DragEvent, tab: ShellTab): void {
  if (!dragId.value || dragId.value === tab.id) return;
  e.preventDefault();
  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
  dragAfter.value = e.clientX > rect.left + rect.width / 2;
  dragOverId.value = tab.id;
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
}

function onDrop(e: DragEvent, tab: ShellTab): void {
  e.preventDefault();
  const id = dragId.value || e.dataTransfer?.getData('text/x-xinlocklite-tab') || '';
  const after = dragAfter.value;
  clearDrag();
  if (!id || id === tab.id) return;
  const from = props.tabs.findIndex((item) => item.id === id);
  const target = props.tabs.findIndex((item) => item.id === tab.id);
  if (from < 0 || target < 0) return;
  let toIndex = target + (after ? 1 : 0);
  if (from < toIndex) toIndex -= 1;
  toIndex = Math.max(0, Math.min(props.tabs.length - 1, toIndex));
  if (toIndex !== from) emit('move', id, toIndex);
}

function clearDrag(): void {
  dragId.value = null;
  dragOverId.value = null;
  dragAfter.value = false;
}

/* ---------------- active tab scroll into view ---------------- */

function scrollActiveIntoView(): void {
  const bar = barEl.value;
  if (!bar) return;
  const el = bar.querySelector<HTMLElement>('.tab.on');
  if (!el) return;
  const l = el.offsetLeft;
  const r = l + el.offsetWidth;
  if (l < bar.scrollLeft) bar.scrollLeft = Math.max(0, l - 10);
  else if (r > bar.scrollLeft + bar.clientWidth) bar.scrollLeft = r - bar.clientWidth + 10;
}

watch(
  () => [props.activeIndex, props.tabs.length] as const,
  () => {
    void nextTick(scrollActiveIntoView);
  },
);

function onWindowResize(): void {
  closeMenu();
}

onMounted(() => {
  document.addEventListener('mousedown', onDocMousedown, true);
  document.addEventListener('keydown', onDocKeydown, true);
  window.addEventListener('resize', onWindowResize);
  void nextTick(scrollActiveIntoView);
});

onBeforeUnmount(() => {
  document.removeEventListener('mousedown', onDocMousedown, true);
  document.removeEventListener('keydown', onDocKeydown, true);
  window.removeEventListener('resize', onWindowResize);
});

defineExpose({ startRename });
</script>

<template>
  <div ref="barEl" class="tabbar" role="tablist" :aria-label="t('标签页')" @wheel="closeMenu()">
    <div
      v-for="(tab, i) in tabs"
      :key="tab.id"
      class="tab"
      :class="{
        on: i === activeIndex,
        dragging: dragId === tab.id,
        'drag-over': dragOverId === tab.id && !dragAfter,
        'drag-over-after': dragOverId === tab.id && dragAfter,
      }"
      role="tab"
      draggable="true"
      :aria-selected="i === activeIndex ? 'true' : 'false'"
      :tabindex="i === activeIndex ? 0 : -1"
      :data-tab="tab.id"
      :title="tDynamic(displayName(tab.name) + '（双击改名 · 右键更多）')"
      @click="onTabClick($event, tab)"
      @dblclick="onTabDblClick($event, tab)"
      @keydown="onTabKeydown($event, tab)"
      @contextmenu="openMenu(tab, $event)"
      @dragstart="onDragStart($event, tab)"
      @dragover="onDragOver($event, tab)"
      @drop="onDrop($event, tab)"
      @dragend="clearDrag"
    >
      <input
        v-if="renamingId === tab.id"
        v-model="renameValue"
        class="tab-input"
        type="text"
        maxlength="16"
        :aria-label="t('标签页名称')"
        @keydown="onRenameKeydown"
        @blur="commitRename(true)"
        @click.stop
        @dblclick.stop
      />
      <span v-else class="tab-name">{{ displayName(tab.name) }}</span>
      <span
        class="badge"
        :class="{ on: (tab.badge || 0) > 0 }"
        :aria-label="tDynamic('本页匹配 ' + (tab.badge || 0) + ' 处')"
      >{{ tab.badge || 0 }}</span>
      <button
        type="button"
        class="tab-x"
        :aria-label="tDynamic('删除标签页 ' + displayName(tab.name))"
        :title="t('删除标签页')"
        @click.stop="requestDelete(tab.id)"
      >×</button>
    </div>
    <button
      type="button"
      class="tab-add"
      :title="t('新建标签页')"
      :aria-label="t('新建标签页')"
      @mousedown.prevent
      @click="onAddClick"
    >
      <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true">
        <path d="M6 1.5v9M1.5 6h9" />
      </svg>
    </button>
    <span class="tabbar-end">{{ t('自由书写 · 无分类 · 无必填项') }}</span>

    <Teleport to="body">
      <div
        v-if="menu && menuTab"
        class="ctxmenu"
        role="menu"
        :style="{ left: menu.x + 'px', top: menu.y + 'px' }"
        @contextmenu.prevent
      >
      <button type="button" role="menuitem" @click="menuRename">
        {{ t('重命名') }} <kbd>F2</kbd>
      </button>
      <button type="button" role="menuitem" :disabled="menuIndex === 0" @click="menuMove(-1)">
        {{ t('左移') }}
      </button>
      <button type="button" role="menuitem" :disabled="menuIndex === tabs.length - 1" @click="menuMove(1)">
        {{ t('右移') }}
      </button>
      <button type="button" role="menuitem" :disabled="!(menuTab.oldCount || 0)" @click="menuClearOld">
        {{ menuTab.oldCount ? tDynamic('清除划线旧行（' + menuTab.oldCount + '）') : t('清除划线旧行') }}
      </button>
      <div class="ctx-sep" role="separator"></div>
        <button type="button" role="menuitem" class="danger" @click="menuDelete">{{ t('删除标签页') }}</button>
      </div>
    </Teleport>
  </div>
</template>
