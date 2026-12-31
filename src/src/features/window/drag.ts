import { bridge } from '../../bridge.ts';

/**
 * 标题栏与认证屏共用的拖拽 / 双击最大化判定规则。
 * 交互控件（按钮 / 输入 / 链接 / 窗口三键 / 语言切换等）不触发窗口拖拽或最大化。
 */
export function isWindowInteractive(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || typeof el.closest !== 'function') return false;
  return Boolean(
    el.closest('button, input, a, textarea, select, [role="button"], .winbtns, .lang-switch'),
  );
}

/**
 * 左键按下空白区时启动原生窗口拖拽；第二击留给双击最大化（`detail > 1`）。
 * 最大化时不启动拖拽：Windows 上最大化窗口的 caption 拖动会先还原，
 * 导致随后的 dblclick 看到的是还原态而再次最大化、永远无法双击还原。
 */
export function startWindowDragOnMouseDown(e: MouseEvent, maximized: boolean): void {
  if (e.button !== 0 || e.detail > 1) return;
  if (isWindowInteractive(e.target)) return;
  if (maximized) return;
  void bridge.window_start_dragging().catch(() => undefined);
}
