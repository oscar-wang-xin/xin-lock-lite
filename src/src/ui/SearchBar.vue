<script setup lang="ts">
import { computed } from 'vue';
import { t, tDynamic } from '../i18n/index.ts';
import { searchState } from '../features/search/store.ts';
import { clearSearch, searchNext, searchPrev, setSearchQuery } from '../editor/session.ts';

const props = defineProps<{
  countText?: string;
}>();

const displayCount = computed(() => {
  if (props.countText !== undefined) return props.countText;
  if (!searchState.query) return '';
  if (searchState.total === 0) return t('0 处 · 无匹配内容');
  return tDynamic(`${searchState.total} 处 · ${searchState.tabsWith} 个标签页`);
});

const noMatch = computed(() => !!searchState.query && searchState.total === 0);
const navDisabled = computed(() => !searchState.query || searchState.total === 0);

function onInput(e: Event): void {
  setSearchQuery((e.target as HTMLInputElement).value);
}

function onKeydown(e: KeyboardEvent): void {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    clearAndFocus();
  } else if (e.key === 'Enter') {
    e.preventDefault();
    if (e.shiftKey) searchPrev();
    else searchNext();
  }
}

function clearAndFocus(): void {
 // Clear highlights and return focus/cursor to the editor ().
  clearSearch({ focusEditor: true });
}
</script>

<template>
  <div class="searchbar">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <circle cx="11" cy="11" r="7" />
      <path d="M20 20l-4-4" />
    </svg>
    <input
      :value="searchState.query"
      type="text"
      :placeholder="t('输入文字，搜索所有标签页…')"
      :aria-label="t('全局搜索')"
      autocomplete="off"
      spellcheck="false"
      @input="onInput"
      @keydown="onKeydown"
    />
    <span class="search-count" :class="{ none: noMatch }" aria-live="polite">{{ displayCount }}</span>
    <button
      class="arrowbtn"
      type="button"
      :title="t('上一个匹配标签页 (Shift+Enter)')"
      :aria-label="t('上一个匹配标签页')"
      :disabled="navDisabled"
      @click="searchPrev()"
    >
      <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
        <path d="M2.5 7.5L6 4l3.5 3.5" />
      </svg>
    </button>
    <button
      class="arrowbtn"
      type="button"
      :title="t('下一个匹配标签页 (Enter)')"
      :aria-label="t('下一个匹配标签页')"
      :disabled="navDisabled"
      @click="searchNext()"
    >
      <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
        <path d="M2.5 4.5L6 8l3.5-3.5" />
      </svg>
    </button>
    <button class="esc-key" type="button" :title="t('退出搜索并清空高亮')" @click="clearAndFocus">Esc</button>
  </div>
</template>
