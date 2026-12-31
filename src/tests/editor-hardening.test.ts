import { afterEach, describe, expect, it } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import { pasteTextAt, textLine } from '../src/editor/model.ts';
import { linesFromVault, linesToVault, type VaultLine } from '../src/editor/doc.ts';
import { matchShortcut } from '../src/editor/session.ts';
import {
  comboFromEvent,
  isValidShortcutCombo,
  normalizeShortcutCombo,
  parseShortcutCombo,
} from '../src/features/shortcuts/model.ts';
import { saveErrorKey } from '../src/features/save/controller.ts';
import { BridgeError } from '../src/bridge.ts';
import StatusBar from '../src/ui/StatusBar.vue';
import ConfirmDialog from '../src/ui/ConfirmDialog.vue';
import AuthModal from '../src/ui/auth/AuthModal.vue';
import FirstRunDataDirModal from '../src/ui/auth/FirstRunDataDirModal.vue';
import ChangeDataDirModal from '../src/ui/settings/ChangeDataDirModal.vue';
import ResetDataDirModal from '../src/ui/settings/ResetDataDirModal.vue';
import BackupRestoreModal from '../src/ui/settings/BackupRestoreModal.vue';
import SearchBar from '../src/ui/SearchBar.vue';
import { DATA_DIR_ERROR_KEYS, dataDirErrorKnownKey } from '../src/features/auth/store.ts';
import { dictionaries, setLang, tDynamic } from '../src/i18n/index.ts';

const wrappers: VueWrapper[] = [];
afterEach(() => {
  while (wrappers.length) wrappers.pop()!.unmount();
  document.body.innerHTML = '';
  setLang('zh');
});

describe('D-069 FE-11 / FE-16 model metadata (TC-311 / TC-316)', () => {
  it('pasteTextAt remaps prefix/suffix styles on a split line (TC-311)', () => {
    const lines = [textLine('abcdef')];
    lines[0].styles = [
      { s: 0, e: 3, k: 'b' },
      { s: 3, e: 6, k: 'i' },
    ];
    pasteTextAt(lines, 3, 3, 'XY\nZZ');
    expect(lines.map((l) => l.text)).toEqual(['abcXY', 'ZZdef']);
    expect(lines[0].styles).toEqual([{ s: 0, e: 3, k: 'b' }]);
    expect(lines[1].styles).toEqual([{ s: 2, e: 5, k: 'i' }]);
  });

  it('pasteTextAt keeps a style spanning the insertion point on both fragments (TC-311)', () => {
    const lines = [textLine('abcdef')];
    lines[0].styles = [{ s: 1, e: 5, k: 's' }];
    pasteTextAt(lines, 3, 3, '12\n34');
    // prefix "abc" keeps [1,3); suffix "34def" keeps original [3,5) shifted to [2,4)
    expect(lines[0].styles).toEqual([{ s: 1, e: 3, k: 's' }]);
    expect(lines[1].styles).toEqual([{ s: 2, e: 4, k: 's' }]);
  });

  it('linesToVault keeps extra/unknown-style metadata on the right line after an insertion above (TC-316)', () => {
    const prev: VaultLine[] = [
      {
        id: 'l-alpha',
        kind: 'text',
        text: 'alpha',
        createdAt: '2025-01-01T00:00:00Z',
        extra: { customFlag: true },
        styles: [{ s: 0, e: 5, k: 'x-unknown', extra: { keep: 1 } }],
      },
      { id: 'l-beta', kind: 'text', text: 'beta', createdAt: '2025-01-01T00:00:01Z' },
    ];
    const model = [textLine('inserted'), ...linesFromVault(prev)];
    const out = linesToVault(model, prev, '2026-01-01T00:00:00Z');
    expect(out[0].id).not.toBe('l-alpha');
    expect(out[0].text).toBe('inserted');
    expect(out[1].id).toBe('l-alpha');
    expect(out[1].createdAt).toBe('2025-01-01T00:00:00Z');
    expect(out[1].extra).toEqual({ customFlag: true });
    expect(out[1].styles?.some((st) => st.k === 'x-unknown' && st.s === 0 && st.e === 5)).toBe(true);
    expect(out[2].id).toBe('l-beta');
    // round-trip through linesFromVault again: metadata stays attached to the same text
    const reopened = linesFromVault(out);
    const again = linesToVault(reopened, out, '2026-01-01T00:00:01Z');
    expect(again[1].id).toBe('l-alpha');
    expect(again[1].extra).toEqual({ customFlag: true });
    expect(again[2].id).toBe('l-beta');
  });

  it('linesToVault treats an in-gap text edit as the same line and keeps its id', () => {
    const prev: VaultLine[] = [
      { id: 'l-a', kind: 'text', text: 'a' },
      { id: 'l-b', kind: 'text', text: 'b' },
    ];
    const out = linesToVault([textLine('a'), textLine('b edited')], prev);
    expect(out[1].id).toBe('l-b');
  });
});

describe('D-069 FE-12 shortcut parse (TC-312)', () => {
  it('records, normalizes and matches trailing plus combos', () => {
    const ev = { key: '+', ctrlKey: true, metaKey: false, altKey: false, shiftKey: true };
    const combo = comboFromEvent(ev as KeyboardEvent);
    expect(combo).toBe('Ctrl+Shift++');
    expect(normalizeShortcutCombo('ctrl+shift++')).toBe('Ctrl+Shift++');
    expect(parseShortcutCombo('Ctrl+Shift++')).toEqual({ key: '+', mods: ['Ctrl', 'Shift'] });
    expect(parseShortcutCombo('Ctrl++')).toEqual({ key: '+', mods: ['Ctrl'] });
    expect(isValidShortcutCombo('Ctrl+Shift++')).toBe(true);
    expect(matchShortcut(ev as KeyboardEvent, 'Ctrl+Shift++')).toBe(true);
    expect(matchShortcut(ev as KeyboardEvent, 'Ctrl++')).toBe(false);
    expect(matchShortcut(ev as KeyboardEvent, 'Ctrl+Shift+K')).toBe(false);
    const plainPlus = { key: '+', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false };
    expect(matchShortcut(plainPlus as KeyboardEvent, 'Ctrl++')).toBe(true);
 // e.key for Space is ' '; a recorded Ctrl+Space must match.
    const space = { key: ' ', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false };
    expect(matchShortcut(space as KeyboardEvent, 'Ctrl+Space')).toBe(true);
    expect(matchShortcut(space as KeyboardEvent, 'Ctrl+Shift+Space')).toBe(false);
  });
});

describe('data-dir error key precedence', () => {
  it('maps generic Rust messages but lets longer specific messages win', () => {
    expect(dataDirErrorKnownKey(new Error('数据目录路径无效'))).toBe('数据目录路径无效');
    expect(dataDirErrorKnownKey(new Error('请输入完整的目录路径'))).toBe('请输入完整的目录路径');
    expect(dataDirErrorKnownKey(new Error('目标不是目录'))).toBe('目标不是目录');
    expect(dataDirErrorKnownKey(new Error('所选目录路径无效：bad'))).toBe('所选目录路径无效');
    expect(dataDirErrorKnownKey(new Error('目标目录已存在账册文件，不能覆盖'))).toBe('目标目录已存在账册文件，不能覆盖');
    expect(dataDirErrorKnownKey(new Error('something else'))).toBe('');
  });
});

describe('D-069 FE-8 save error i18n (TC-308)', () => {
  it('maps known backend errors to dictionary keys and leaves unknown messages raw', () => {
    expect(saveErrorKey(new BridgeError('IO', '文件读写失败：账册文件已变化，请重新解锁'))).toBe(
      '账册文件已变化，请重新解锁',
    );
    expect(saveErrorKey(new BridgeError('IO', '文件读写失败：No space left on device'))).toBe(
      '磁盘空间不足，请清理后重试',
    );
    expect(saveErrorKey({ code: 'LOCKED', message: '账册尚未解锁' })).toBe('账册尚未解锁');
    expect(saveErrorKey({ code: 'CORRUPT_PAYLOAD', message: '' })).toBe(
      '账册数据已损坏或被篡改，请从备份恢复',
    );
    expect(saveErrorKey({ code: 'CORRUPT_FILE', message: '' })).toBe('账册文件已损坏或格式不受支持');
    expect(saveErrorKey({ code: 'IO', message: '模拟写入失败' })).toBe('模拟写入失败');
  });

  it('StatusBar renders known save errors in English under lang=en', async () => {
    setLang('en');
    const w = mount(StatusBar, {
      props: {
        hints: '',
        stats: { total: 0, parts: [] },
        saveStatus: 'failed',
        lastSavedAt: '',
        saveError: saveErrorKey(new BridgeError('IO', '文件读写失败：账册文件已变化，请重新解锁')),
        autoLock: 5,
      },
    });
    wrappers.push(w);
    const el = w.find('#save-state');
    expect(el.attributes('title')).toContain('The notebook file changed');
    expect(el.text()).toContain('Save failed');
  });

  it('RV-11 data-dir error messages have zh/en dictionary entries', () => {
    setLang('en');
    for (const key of DATA_DIR_ERROR_KEYS) {
      expect(dictionaries.zh[key]).toBeTruthy();
      expect(dictionaries.en[key]).toBeTruthy();
      expect(tDynamic(key)).toBe(dictionaries.en[key]);
    }
  });
});

describe('D-069 FE-10 IME composing guards (TC-310)', () => {
  it('SearchBar ignores Enter/Escape keydown while composing', async () => {
    const w = mount(SearchBar);
    wrappers.push(w);
    const input = w.find('input').element;
    const composingEnter = new KeyboardEvent('keydown', {
      key: 'Enter',
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    input.dispatchEvent(composingEnter);
    expect(composingEnter.defaultPrevented).toBe(false);
    const normalEnter = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    input.dispatchEvent(normalEnter);
    expect(normalEnter.defaultPrevented).toBe(true);
  });

  it('FirstRunDataDirModal does not submit on composing Enter but does on normal Enter', async () => {
    const w = mount(FirstRunDataDirModal, { attachTo: document.body });
    wrappers.push(w);
    await flushPromises();
    const modal = w.find('#firstrun-data-dir-dialog').element;
    const composing = new KeyboardEvent('keydown', {
      key: 'Enter',
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    modal.dispatchEvent(composing);
    // composing Enter is ignored by the explicit handler; the input is not a button so
    // nothing else prevents it either.
    expect(composing.defaultPrevented).toBe(false);
    const normal = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    modal.dispatchEvent(normal);
    expect(normal.defaultPrevented).toBe(true);
  });

  it('BackupRestoreModal ignores composing Enter on the credential input', async () => {
    const backup = {
      name: 'vault-20260101-000000.xinlock.bak1',
      timestamp: '2026-01-01T00:00:00Z',
      size: 100,
      generation: 1,
      hasRecovery: false,
      corrupt: false,
    };
    const w = mount(BackupRestoreModal, {
      props: { backup },
      attachTo: document.body,
    });
    wrappers.push(w);
    await flushPromises();
    await w.find('#bk-restore-next').trigger('click');
    await flushPromises();
    const input = w.find('#bk-cred').element;
    const composing = new KeyboardEvent('keydown', {
      key: 'Enter',
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    input.dispatchEvent(composing);
    expect(composing.defaultPrevented).toBe(false);
    const normal = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    input.dispatchEvent(normal);
    expect(normal.defaultPrevented).toBe(true);
  });
});

describe('D-069 FE-13 focus trap (TC-313)', () => {
  interface Case {
    name: string;
    make: () => VueWrapper;
  }
  const cases: Case[] = [
    {
      name: 'ConfirmDialog',
      make: () => mount(ConfirmDialog, { props: { title: 'T', message: 'M' }, attachTo: document.body }),
    },
    {
      name: 'AuthModal',
      make: () =>
        mount(AuthModal, {
          props: { title: 'T' },
          slots: { default: '<input class="slot-input" />' },
          attachTo: document.body,
        }),
    },
    {
      name: 'FirstRunDataDirModal',
      make: () => mount(FirstRunDataDirModal, { attachTo: document.body }),
    },
    {
      name: 'ChangeDataDirModal',
      make: () =>
        mount(ChangeDataDirModal, { props: { path: 'D:\\x' }, attachTo: document.body }),
    },
    {
      name: 'ResetDataDirModal',
      make: () =>
        mount(ResetDataDirModal, { props: { defaultPath: 'C:\\x' }, attachTo: document.body }),
    },
    {
      name: 'BackupRestoreModal',
      make: () =>
        mount(BackupRestoreModal, {
          props: {
            backup: {
              name: 'b',
              timestamp: '2026-01-01T00:00:00Z',
              size: 1,
              generation: 1,
              hasRecovery: false,
              corrupt: false,
            },
          },
          attachTo: document.body,
        }),
    },
  ];

  for (const c of cases) {
    it(`${c.name}: initial focus inside, Tab/Shift+Tab loop, focus restored on close`, async () => {
      const trigger = document.createElement('button');
      trigger.textContent = 'open';
      document.body.appendChild(trigger);
      trigger.focus();
      expect(document.activeElement).toBe(trigger);

      const w = c.make();
      wrappers.push(w);
      await flushPromises();
      await nextTick();
      const root = w.element as HTMLElement;
      expect(root.contains(document.activeElement)).toBe(true);

      // Tab from the last focusable wraps to the first; Shift+Tab from the first wraps to last.
      const focusables = Array.from(
        root.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), [href], select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      );
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      last.focus();
      last.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
      expect(document.activeElement).toBe(first);
      first.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }),
      );
      expect(document.activeElement).toBe(last);

      // An element outside the dialog gaining focus is pulled back on Tab too.
      trigger.focus();
      trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
      expect(document.activeElement).toBe(first);

      w.unmount();
      wrappers.pop();
      expect(document.activeElement).toBe(trigger);
    });
  }
});
