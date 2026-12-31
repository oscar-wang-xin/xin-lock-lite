<script setup lang="ts">
import { t } from '../../i18n/index.ts';
import { APP_VERSION } from '../../version.ts';

withDefaults(
  defineProps<{
    sub?: string;
    wide?: boolean;
    foot?: boolean;
    label?: string;
  }>(),
  { foot: true },
);
</script>

<template>
  <section class="auth" :aria-label="label ? t(label) : undefined">
    <div class="auth-inner" :class="{ 'auth-inner-wide': wide }">
      <div class="auth-seal" aria-hidden="true">鑫</div>
      <div class="auth-brand">xin-lock-lite</div>
      <div v-if="sub" class="auth-sub">{{ t(sub) }}</div>
      <slot />
      <p v-if="foot !== false" class="auth-foot">{{ t('无需联网 · 加密存储') }}</p>
      <p class="auth-proto">{{ t('xin-lock-lite · 鑫锁.lite · v{version}', { version: APP_VERSION }) }}</p>
    </div>
  </section>
</template>
