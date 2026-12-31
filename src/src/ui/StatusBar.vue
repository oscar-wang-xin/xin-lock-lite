<script setup lang="ts">
import { computed } from 'vue';
import { t, tDynamic } from '../i18n/index.ts';
import type { PasswordStats } from '../features/paper/sample.ts';
import type { SaveStatus } from '../features/save/controller.ts';

const props = defineProps<{
  hints: string;
  stats: PasswordStats;
  saveStatus: SaveStatus;
  lastSavedAt: string;
  saveError: string;
  autoLock: number;
}>();

const emit = defineEmits<{
  (e: 'placeholder', action: string): void;
  (e: 'retry-save'): void;
}>();

const statsAria = computed(() => {
  const parts = props.stats.parts.map((p) => `${p.label} ${p.count}`);
  return tDynamic('本页密码统计：密码 ' + props.stats.total + (parts.length ? '，' + parts.join('，') : ''));
});

const lockLabel = computed(() =>
  props.autoLock ? tDynamic(`${props.autoLock} 分钟锁定`) : t('自动锁定已关'),
);

const lockTitle = computed(() =>
  props.autoLock
    ? tDynamic(`闲置 ${props.autoLock} 分钟后自动锁定 · 点击立即锁定`)
    : t('自动锁定已关闭 · 点击立即锁定'),
);

const saveLabel = computed(() => {
  if (props.saveStatus === 'saving') return t('保存中…');
  if (props.saveStatus === 'failed') return t('保存失败 · 点击重试');
  if (props.saveStatus === 'dirty') return t('未保存');
  return props.lastSavedAt ? tDynamic('已保存 ' + props.lastSavedAt) : t('已保存');
});

/** Failed state title / aria includes the concrete reason. */
const saveTitle = computed(() => {
  if (props.saveStatus !== 'failed') return saveLabel.value;
  return `${t('保存失败 · 点击重试')} · ${tDynamic(props.saveError || '保存失败，请重试')}`;
});

function onSaveClick(): void {
  if (props.saveStatus === 'failed') emit('retry-save');
}
</script>

<template>
  <footer class="status">
    <div class="status-left" :title="hints">{{ hints }}</div>
    <div class="status-mid" :aria-label="statsAria">
      <span>{{ t('密码') + ' ' }}</span><b>{{ stats.total }}</b>
      <template v-for="part in stats.parts" :key="part.label">
        <span class="sep" aria-hidden="true">｜</span><span>{{ t(part.label) }} {{ part.count }}</span>
      </template>
    </div>
    <div class="status-right">
      <button
        v-if="saveStatus === 'failed'"
        id="save-state"
        class="save-state failed"
        type="button"
        :title="saveTitle"
        :aria-label="saveTitle"
        @click="onSaveClick"
      >
        {{ saveLabel }}
      </button>
      <span
        v-else
        id="save-state"
        class="save-state"
        :class="saveStatus"
        role="status"
        aria-live="polite"
        :title="saveTitle"
      >
        {{ saveLabel }}
      </span>
      <span class="ssep" aria-hidden="true">·</span>
      <button
        class="lockstate"
        :class="{ off: !autoLock }"
        type="button"
        :title="lockTitle"
        @click="emit('placeholder', 'lock')"
      >
        <i class="dot" aria-hidden="true"></i><span>{{ lockLabel }}</span>
      </button>
    </div>
  </footer>
</template>
