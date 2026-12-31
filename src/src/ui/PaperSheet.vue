<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { getLang, t, tDynamic } from '../i18n/index.ts';
import { XinEditor } from '../editor/editor.ts';
import { allTokens, tokenInsertText } from '../editor/commands.ts';
import {
  attachEditor,
  detachEditor,
  getActiveModelLines,
  handleEditorChange,
} from '../editor/session.ts';
import { appConfigStore } from '../features/settings/store.ts';
import { scheduleConfigSave } from '../features/settings/persist.ts';
import { showToast } from '../features/ui/toast.ts';
import QuickBar from './QuickBar.vue';
import type { RuleStyle } from '../features/settings/types.ts';

const props = defineProps<{
  rule: RuleStyle;
  lineNumbers: boolean;
  showQuickbar: boolean;
  quickOrder: string[];
}>();


const paperEl = ref<HTMLElement | null>(null);
const hostEl = ref<HTMLElement | null>(null);
let ed: XinEditor | null = null;
let stopLang: (() => void) | null = null;
let stopLines: (() => void) | null = null;
let stopQuick: (() => void) | null = null;

onMounted(() => {
  if (!hostEl.value || !paperEl.value) return;
  const config = appConfigStore.config;
  ed = new XinEditor(
    hostEl.value,
    paperEl.value,
    {
      toast: (msg) => showToast(msg),
      onChange: () => handleEditorChange(),
      getBaseline: () => (ed ? ed.getBaseline() : true),
      getLang: () => appConfigStore.config.lang,
      getToday: () => new Date(),
      translate: (raw) => tDynamic(raw),
      getQuickOrder: () => appConfigStore.config.quickOrder,
    },
    getActiveModelLines(),
  );
  attachEditor(ed);
  ed.setLineNumbers(config.lineNumbers);

  stopLang = watch(
    () => appConfigStore.config.lang,
    () => ed?.refreshLocale(),
  );
  stopLines = watch(
    () => props.lineNumbers,
    (v) => ed?.setLineNumbers(v),
  );
  stopQuick = watch(
    () => props.quickOrder,
    () => ed?.refreshQuickOrder(),
  );
});

onBeforeUnmount(() => {
  stopLang?.();
  stopLines?.();
  stopQuick?.();
  if (ed) {
    detachEditor(ed);
    ed.destroy();
    ed = null;
  }
});

function onToken(id: string): void {
  if (!ed) return;
  const tok = allTokens().find((tok) => tok.id === id);
  if (!tok) return;
 // 新行 / 分隔线为动作类 token，不走文本插入
  if (tok.action === 'newline') {
    ed.appendNewLineAtEnd();
    return;
  }
  if (tok.action === 'divider') {
    ed.insertDividerQuick();
    return;
  }
  ed.quickInsertToken(tokenInsertText(tok, new Date(), getLang()));
}

function onTemplate(id: string): void {
  ed?.quickInsertTemplate(id);
}

function onFormat(k: 'b' | 'i' | 's'): void {
  ed?.applyFormat(k);
}

function onCollapse(): void {
  appConfigStore.setConfig({ showQuickbar: false });
  scheduleConfigSave();
  showToast(tDynamic('已收起快捷输入栏 · 点行首 + 或输入 / 仍可呼出；在「配置」里可重新显示'));
}

function onReorder(order: string[]): void {
  const current = appConfigStore.config.quickOrder;
  if (current.length === order.length && current.every((id, i) => id === order[i])) return;
  appConfigStore.setConfig({ quickOrder: order });
  scheduleConfigSave();
}
</script>

<template>
  <div class="paper-wrap">
    <div class="watermark" aria-hidden="true">鑫</div>
    <div ref="paperEl" class="paper" :class="{ lnon: lineNumbers }" :data-rule="rule">
      <div ref="hostEl" class="editor-host" :aria-label="t('记事本')"></div>
      <QuickBar
        v-if="showQuickbar"
        :order="quickOrder"
        @token="onToken"
        @template="onTemplate"
        @format="onFormat"
        @reorder="onReorder"
        @collapse="onCollapse"
      />
    </div>
  </div>
</template>
