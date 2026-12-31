/**
 * FE-13: shared modal focus trap — Tab / Shift+Tab cycle inside the dialog,
 * initial focus on mount, and focus restoration to the opener on unmount.
 * Escape handling stays with each modal (it may be disabled while busy).
 */
import { nextTick, onBeforeUnmount, onMounted, type Ref } from 'vue';

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), input:not([disabled]), [href], select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export interface UseFocusTrapOptions {
  /** Preferred initial focus; falls back to the first focusable element. */
  initialFocus?: () => HTMLElement | null | undefined;
  /** Restore focus to the previously focused element on unmount (default true). */
  restoreFocus?: boolean;
}

export function focusableIn(root: HTMLElement | null): HTMLElement[] {
  if (!root) return [];
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) =>
      !el.hasAttribute('hidden') &&
      !el.hasAttribute('disabled') &&
      el.getAttribute('aria-hidden') !== 'true' &&
      !el.closest('[hidden]'),
  );
}

export function useFocusTrap(root: Ref<HTMLElement | null>, options: UseFocusTrapOptions = {}) {
  let previous: HTMLElement | null = null;
  let mounted = false;

  function focusInitial(): void {
    if (!mounted) return;
    const target =
      options.initialFocus?.() ?? focusableIn(root.value)[0] ?? root.value ?? null;
    target?.focus?.();
  }

  function onKeydown(e: KeyboardEvent): void {
    if (e.key !== 'Tab') return;
    const list = focusableIn(root.value);
    const host = root.value;
    if (!host) return;
    if (!list.length) {
      e.preventDefault();
      host.focus?.();
      return;
    }
    const first = list[0];
    const last = list[list.length - 1];
    const active = (typeof document !== 'undefined' ? document.activeElement : null) as HTMLElement | null;
    const idx = active ? list.indexOf(active) : -1;
    if (e.shiftKey) {
      if (idx <= 0) {
        e.preventDefault();
        last.focus();
      }
    } else if (idx === -1 || idx === list.length - 1) {
      e.preventDefault();
      first.focus();
    }
  }

  onMounted(() => {
    mounted = true;
    if (typeof document !== 'undefined') {
      previous = document.activeElement as HTMLElement | null;
      document.addEventListener('keydown', onKeydown, true);
    }
    void nextTick(focusInitial);
  });

  onBeforeUnmount(() => {
    mounted = false;
    if (typeof document !== 'undefined') {
      document.removeEventListener('keydown', onKeydown, true);
    }
    if (options.restoreFocus !== false && previous?.isConnected) {
      previous.focus?.();
    }
    previous = null;
  });

  return { focusable: () => focusableIn(root.value), focusInitial };
}
