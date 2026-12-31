import { afterEach, describe, expect, it } from 'vitest';
import { en, zh, t, tDynamic, setLang, getLang, lang, I18N_EN_RE } from '../src/i18n/index.ts';

afterEach(() => {
  setLang('zh');
});

describe('zh / en dictionaries', () => {
  it('have identical, ordered, unique key sets', () => {
    const zk = Object.keys(zh);
    const ek = Object.keys(en);
    expect(ek).toEqual(zk);
    expect(new Set(zk).size).toBe(zk.length);
    expect(zk.length).toBeGreaterThan(0);
  });

  it('have no empty values', () => {
    for (const k of Object.keys(zh)) {
      expect(zh[k], `zh[${JSON.stringify(k)}]`).toBeTruthy();
      expect(String(zh[k]).trim().length, `zh[${JSON.stringify(k)}]`).toBeGreaterThan(0);
      expect(typeof en[k], `en[${JSON.stringify(k)}]`).toBe('string');
      expect(en[k].trim().length, `en[${JSON.stringify(k)}]`).toBeGreaterThan(0);
    }
  });

  it('use Chinese keys as zh values and English translations as en values', () => {
    for (const k of Object.keys(zh)) {
      expect(zh[k], `zh[${JSON.stringify(k)}]`).toBe(k);
      expect(en[k], `en[${JSON.stringify(k)}]`).not.toBe('');
    }
  });

  it('include recovery-key and backup entries', () => {
    expect(en['恢复密钥']).toBeTruthy();
    expect(en['恢复密钥']).not.toBe('恢复密钥');
    expect(en['滚动备份 · 保留最近 2 份']).toBe('Rolling backups · last 2 kept');
    expect(en['记事本']).toBe('Notepad');
  });

  it('contain no prototype, demo or third-party contact copy', () => {
    const all = [...Object.keys(zh), ...Object.keys(en), ...Object.values(zh), ...Object.values(en)].join('\n');
    for (const re of [/原型/, /正式版/, /高保真/, /咖啡/, /微信/, /打赏/, /wangxin/i, /zhi-wo/i]) {
      expect(all).not.toMatch(re);
    }
  });

  it('contain no retired wording', () => {
    const all = [...Object.keys(zh), ...Object.values(zh), ...Object.values(en)].join('\n');
    for (const re of [/无后门/, /不保存主密码/, /不联网/, /程序目录/, /no back door/i, /master password never stored/i, /Offline · master password/i]) {
      expect(all).not.toMatch(re);
    }
  });
});

describe('t() / setLang() / reactivity', () => {
  it('translates by current language and updates <html lang>', () => {
    expect(getLang()).toBe('zh');
    expect(t('配置')).toBe('配置');
    expect(document.documentElement.lang).toBe('zh-CN');
    setLang('en');
    expect(lang.value).toBe('en');
    expect(getLang()).toBe('en');
    expect(document.documentElement.lang).toBe('en');
    expect(t('配置')).toBe('Settings');
    expect(t('已加密 · 仅本机')).toBe('Encrypted · This device only');
    setLang('zh');
    expect(document.documentElement.lang).toBe('zh-CN');
    expect(t('配置')).toBe('配置');
  });

  it('falls back to Chinese then the raw key for unknown keys', () => {
    expect(t('不存在的键')).toBe('不存在的键');
    setLang('en');
    expect(t('不存在的键')).toBe('不存在的键');
  });

  it('supports {name} / {0} placeholder interpolation', () => {
    setLang('zh');
    expect(t('已保存 {time}', { time: '12:34' })).toBe('已保存 12:34');
    setLang('en');
    expect(t('{a} of {b}', { a: 1, b: 'two' })).toBe('1 of two');
    expect(t('Hello {name}', { name: 'XIN' })).toBe('Hello XIN');
    expect(t('Keep {unknown}')).toBe('Keep {unknown}');
    expect(t('配置')).toBe('Settings');
  });
});

describe('tDynamic()', () => {
  it('zh passes through unchanged', () => {
    expect(tDynamic('已保存 12:34:56')).toBe('已保存 12:34:56');
    expect(tDynamic('5 分钟锁定')).toBe('5 分钟锁定');
  });

  it('en checks the dictionary first, then pattern rules', () => {
    setLang('en');
    expect(tDynamic('已保存')).toBe('Saved');
    expect(tDynamic('已保存 12:34:56')).toBe('Saved 12:34:56');
    expect(tDynamic('5 分钟锁定')).toBe('Lock in 5 min');
    expect(tDynamic('15 分钟锁定')).toBe('Lock in 15 min');
    expect(tDynamic('自动锁定已关')).toBe('Auto-lock off');
    expect(tDynamic('闲置 15 分钟后自动锁定 · 点击立即锁定')).toBe('Auto-locks after 15 min idle · click to lock now');
    expect(tDynamic('已闲置 5 分钟，自动锁定')).toBe('Idle for 5 min — locked automatically');
    expect(tDynamic('2 处 · 1 个标签页')).toBe('2 matches · 1 tabs');
    expect(tDynamic('本页匹配 3 处')).toBe('3 matches on this page');
    expect(tDynamic('删除标签页 记事本 1')).toBe('Delete tab 记事本 1');
    expect(tDynamic('记事本 1（双击改名 · 右键更多）')).toBe('记事本 1 (double-click to rename · right-click for more)');
    expect(tDynamic('插入 日期')).toBe('Insert Date');
    const stats = tDynamic('本页密码统计：密码 2，字母+数字+符号 1，字母+数字 1');
    expect(stats).toBe(`Password stats on this page: 2, ${en['字母+数字+符号']} 1, ${en['字母+数字']} 1`);
  });

  it('translates status hint and strike-and-continue toasts without Chinese residue', () => {
    setLang('en');
    expect(tDynamic('Ctrl+F 搜索 ｜ Ctrl+Shift+X 划掉续行 ｜ Ctrl+Shift+L 分隔线 ｜ Ctrl+Enter 新行 ｜ 双击标签改名')).toBe(
      'Ctrl+F Search | Ctrl+Shift+X Strike | Ctrl+Shift+L Divider | Ctrl+Enter New line | dbl-click tab: rename',
    );
    const toast = tDynamic('已划掉旧行，续一行「账号：」');
    expect(toast).toBe(`Old line struck through; continue on a new line after “${en['账号：']}”`);
    expect(/[\u4e00-\u9fff]/.test(toast)).toBe(false);
    expect(tDynamic('已划掉旧行，续写新行')).toBe('Old line struck through; continue on a new line');
  });

  it('unknown dynamic text falls back to source', () => {
    setLang('en');
    expect(tDynamic('完全没有翻译的文字')).toBe('完全没有翻译的文字');
    expect(I18N_EN_RE.length).toBe(28);
  });

  it('lock-guard cooldown and locked copy are translated', () => {
    expect(tDynamic('主密码不正确，请 15 秒后重试')).toBe('主密码不正确，请 15 秒后重试');
    setLang('en');
    expect(tDynamic('主密码不正确，请 15 秒后重试')).toBe('Incorrect master password — try again in 15 s');
    expect(tDynamic('主密码不正确，请 300 秒后重试')).toBe('Incorrect master password — try again in 300 s');
    const locked = '已连续输错 10 次，主密码解锁已停用。请用恢复密钥重置主密码。';
    expect(en[locked]).toBe('10 incorrect attempts in a row — password unlock is disabled. Reset it with your recovery key.');
    expect(tDynamic(locked)).toBe(en[locked]);
    const wrong = '主密码不正确，请重试';
    expect(en[wrong]).toBe('Incorrect master password — try again');
    expect(tDynamic(wrong)).toBe(en[wrong]);
    for (const out of [tDynamic('主密码不正确，请 15 秒后重试'), tDynamic(locked), tDynamic(wrong)]) {
      expect(/[\u4e00-\u9fff]/.test(out), out).toBe(false);
    }
    expect(zh[locked]).toBe(locked);
    expect(I18N_EN_RE.some(([re]) => re.test('主密码不正确，请 15 秒后重试'))).toBe(true);
  });

  it('keeps only two rolling backups and drops older wording', () => {
    const gone = [
      '正式版：备份为加密副本，恢复需要主密码',
      '正式版每次保存前会写入滚动备份（保留最近 6 份）；这是原型示意列表。',
      '正式版每次保存前会写入滚动备份（保留最近 6 份，最旧的自动淘汰）；以下为原型示意列表。',
      '滚动备份 · 保留最近 6 份',
      '滚动备份 · 保留最近 10 份',
    ];
    for (const k of gone) {
      expect(Object.prototype.hasOwnProperty.call(zh, k), k).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(en, k), k).toBe(false);
    }
    for (const k of Object.keys(en)) {
      expect(/保留最近 (?:6|10) 份|keep the latest (?:6|10)|last (?:6|10) kept/i.test(`${k} ${en[k]}`), k).toBe(false);
    }
  });
});
