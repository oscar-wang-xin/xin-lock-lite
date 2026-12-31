<script setup lang="ts">
import { computed, nextTick, ref } from 'vue';
import { t, tDynamic } from '../i18n/index.ts';
import {
  normalizeQuickOrder,
  quickCommands,
  type QuickCommand,
} from '../editor/commands.ts';

const props = defineProps<{
  order?: readonly string[];
}>();

const emit = defineEmits<{
  (e: 'token', id: string): void;
  (e: 'template', id: string): void;
  (e: 'format', k: 'b' | 'i' | 's'): void;
  (e: 'reorder', order: string[]): void;
  (e: 'collapse'): void;
}>();

const dragOrder = ref<string[] | null>(null);
const draggingId = ref<string | null>(null);
const items = computed(() => quickCommands(dragOrder.value ?? props.order ?? []));

interface DragSlot {
  id: string;
  left: number;
  right: number;
  top: number;
  bottom: number;
}
interface DragState {
  pointerId: number;
  id: string;
  startX: number;
  startY: number;
  active: boolean;
  slots: DragSlot[];
}
let drag: DragState | null = null;
let suppressClick = false;

function tokenTitle(tok: { id: string; name: string; insert?: string; action?: string }): string {
  if (tok.action === 'newline') return t('插入 新行');
  if (tok.action === 'divider') return t('插入 分隔线');
  return tDynamic('插入 ' + (tok.insert === 'date' ? '今天日期' : (tok.insert ?? '')));
}

function formatTitle(name: string): string {
  return tDynamic(name + '：先选中文字则只作用于选区，否则作用于整行');
}

function itemTitle(item: QuickCommand): string {
  if (item.kind === 'token') return tokenTitle(item.token);
  if (item.kind === 'template') return tDynamic('插入 ' + item.template.name + ' 模版');
  return formatTitle(t(item.format.name));
}

function activate(item: QuickCommand): void {
  if (suppressClick) {
    suppressClick = false;
    return;
  }
  if (item.kind === 'token') emit('token', item.token.id);
  else if (item.kind === 'template') emit('template', item.template.id);
  else emit('format', item.format.k);
}

function onPointerDown(e: PointerEvent, id: string): void {
  if (e.button !== 0) return;
  drag = {
    pointerId: e.pointerId,
    id,
    startX: e.clientX,
    startY: e.clientY,
    active: false,
    slots: [],
  };
  (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
}

function captureSlots(): DragSlot[] {
  return Array.from(document.querySelectorAll<HTMLElement>('.quickbar [data-quick-id]')).map((el) => {
    const r = el.getBoundingClientRect();
    return { id: el.dataset.quickId ?? '', left: r.left, right: r.right, top: r.top, bottom: r.bottom };
  });
}

function nearestSlot(slots: DragSlot[], x: number, y: number): DragSlot | null {
  let best: DragSlot | null = null;
  let bestDist = Infinity;
  for (const slot of slots) {
    const dx = x < slot.left ? slot.left - x : x > slot.right ? x - slot.right : 0;
    const dy = y < slot.top ? slot.top - y : y > slot.bottom ? y - slot.bottom : 0;
    const dist = dx * dx + dy * dy;
    if (dist < bestDist) {
      best = slot;
      bestDist = dist;
    }
  }
  return best;
}

function onPointerMove(e: PointerEvent): void {
  if (!drag || drag.pointerId !== e.pointerId) return;
  if (!drag.active) {
    if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) < 5) return;
    drag.active = true;
    drag.slots = captureSlots();
    draggingId.value = drag.id;
    dragOrder.value = normalizeQuickOrder(props.order);
  }
  if (!dragOrder.value) return;
  e.preventDefault();
  const draggedId = drag.id;
  const target = nearestSlot(drag.slots, e.clientX, e.clientY);
  if (!target || target.id === draggedId) return;
  const current = dragOrder.value;
  const next = current.filter((id) => id !== draggedId);
  const idx = next.indexOf(target.id);
  if (idx < 0) return;
  const sameRow = e.clientY >= target.top && e.clientY <= target.bottom;
  const after = sameRow
    ? e.clientX > (target.left + target.right) / 2
    : e.clientY > (target.top + target.bottom) / 2;
  next.splice(after ? idx + 1 : idx, 0, draggedId);
  if (next.join('|') !== current.join('|')) dragOrder.value = next;
}

function finishDrag(e: PointerEvent, commit: boolean): void {
  if (!drag || drag.pointerId !== e.pointerId) return;
  const draggedId = drag.id;
  const wasActive = drag.active;
  const finalOrder = dragOrder.value ? [...dragOrder.value] : null;
  drag = null;
  draggingId.value = null;
  const el = e.currentTarget as HTMLElement;
  if (el.hasPointerCapture?.(e.pointerId)) el.releasePointerCapture(e.pointerId);
  if (!wasActive) return;
  suppressClick = true;
  window.setTimeout(() => {
    suppressClick = false;
  }, 0);
  if (commit && finalOrder && draggedId) emit('reorder', finalOrder);
  void nextTick(() => {
    dragOrder.value = null;
  });
}

function onPointerUp(e: PointerEvent): void {
  finishDrag(e, true);
}

function onPointerCancel(e: PointerEvent): void {
  finishDrag(e, false);
}
</script>

<template>
  <div class="quickbar" role="toolbar" :aria-label="t('快捷输入')">
    <span class="quick-label" :title="t('拖动可调整顺序')">{{ t('快捷输入') }}</span>
    <template v-for="(item, index) in items" :key="item.id">
      <span
        v-if="index > 0 && items[index - 1].kind !== item.kind"
        class="qsep"
        aria-hidden="true"
      ></span>
      <button
        class="quickbtn"
        :class="{ 'qbtn-tpl': item.kind === 'template', dragging: draggingId === item.id }"
        type="button"
        :data-quick-id="item.id"
        :data-tok="item.kind === 'token' ? item.token.id : undefined"
        :data-quick="item.kind === 'token' ? item.token.id : undefined"
        :data-tpl="item.kind === 'template' ? item.template.id : undefined"
        :data-fmt="item.kind === 'format' ? item.format.k : undefined"
        :title="itemTitle(item)"
        :aria-description="t('拖动可调整顺序')"
        @pointerdown="onPointerDown($event, item.id)"
        @pointermove="onPointerMove"
        @pointerup="onPointerUp"
        @pointercancel="onPointerCancel"
        @mousedown.prevent
        @click="activate(item)"
      >
        <template v-if="item.kind === 'token'">{{ t(item.token.name) }}</template>
        <template v-else-if="item.kind === 'template'">{{ t(item.template.name) }}</template>
        <template v-else>
          <span class="q-ico">{{ item.format.ico }}</span>{{ t(item.format.name) }}
        </template>
      </button>
    </template>
    <button
      class="quickcollapse"
      type="button"
      :title="t('收起快捷输入栏（仍可用行首 + 或 / 呼出）')"
      :aria-label="t('收起快捷输入栏')"
      @mousedown.prevent
      @click="emit('collapse')"
    >{{ t('收起') }}</button>
  </div>
</template>
