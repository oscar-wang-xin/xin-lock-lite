<script setup lang="ts">
import { t, tDynamic } from '../i18n/index.ts';
import { allTokens, TEMPLATES, FORMATS } from '../editor/commands.ts';

const emit = defineEmits<{
  (e: 'token', id: string): void;
  (e: 'template', id: string): void;
  (e: 'format', k: 'b' | 'i' | 's'): void;
  (e: 'collapse'): void;
}>();

const tokens = allTokens();

function tokenTitle(tok: { id: string; name: string; insert?: string; action?: string }): string {
 // 动作类 token 使用显式 i18n 键（插入 新行 / 插入 分隔线）
  if (tok.action === 'newline') return t('插入 新行');
  if (tok.action === 'divider') return t('插入 分隔线');
  return tDynamic('插入 ' + (tok.insert === 'date' ? '今天日期' : (tok.insert ?? '')));
}

function formatTitle(name: string): string {
  return tDynamic(name + '：先选中文字则只作用于选区，否则作用于整行');
}
</script>

<template>
  <div class="quickbar" role="toolbar" :aria-label="t('快捷输入')">
    <span class="quick-label">{{ t('快捷输入') }}</span>
    <button
      v-for="tok in tokens"
      :key="tok.id"
      class="quickbtn"
      type="button"
      :data-tok="tok.id"
      :data-quick="tok.id"
      :title="tokenTitle(tok)"
      @mousedown.prevent
      @click="emit('token', tok.id)"
    >{{ t(tok.name) }}</button>
    <template v-if="TEMPLATES.length">
      <span class="qsep" aria-hidden="true"></span>
      <button
        v-for="tpl in TEMPLATES"
        :key="tpl.id"
        class="quickbtn qbtn-tpl"
        type="button"
        :data-tpl="tpl.id"
        :title="tDynamic('插入 ' + tpl.name + ' 模版')"
        @mousedown.prevent
        @click="emit('template', tpl.id)"
      >{{ t(tpl.name) }}</button>
    </template>
    <span class="qsep" aria-hidden="true"></span>
    <button
      v-for="f in FORMATS"
      :key="f.k"
      class="quickbtn"
      type="button"
      :data-fmt="f.k"
      :title="formatTitle(t(f.name))"
      @mousedown.prevent
      @click="emit('format', f.k)"
    ><span class="q-ico">{{ f.ico }}</span>{{ t(f.name) }}</button>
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
