import { ref } from 'vue';

/**
 * 窗口置顶状态（模块级，锁屏 / 解锁时 TitleBar 重挂载仍保持）。
 * 不持久化：不进 config.json / 账册；重启应用默认 false。
 */
export const alwaysOnTop = ref(false);

export function setAlwaysOnTop(next: boolean): void {
  alwaysOnTop.value = Boolean(next);
}
