import { reactive } from 'vue';

export interface ToastState {
  text: string;
  at: number;
  visible: boolean;
}

export const toastState = reactive<ToastState>({ text: '', at: 0, visible: false });

let hideTimer: ReturnType<typeof setTimeout> | null = null;

/** Show a transient toast (product-wide; editor callbacks + custom quick manager use it). */
export function showToast(text: string, ms = 2200): void {
  toastState.text = String(text ?? '');
  toastState.at = Date.now();
  toastState.visible = true;
  if (hideTimer !== null) clearTimeout(hideTimer);
  hideTimer = setTimeout(() => {
    hideTimer = null;
    toastState.visible = false;
  }, ms);
}

export function hideToast(): void {
  if (hideTimer !== null) {
    clearTimeout(hideTimer);
    hideTimer = null;
  }
  toastState.visible = false;
}
