<script setup lang="ts">
import { toastState } from '../features/ui/toast.ts';
</script>

<template>
  <div class="toast" :class="{ show: toastState.visible }" role="status" aria-live="polite">{{ toastState.text }}</div>
</template>
