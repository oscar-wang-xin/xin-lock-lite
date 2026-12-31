import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import { setLang, tDynamic } from '../src/i18n/index.ts';
import {
  BridgeError,
  createMockBridge,
  resetMockBridge,
  writeStoredMockLockGuard,
  type MockSeed,
  type VaultDoc,
} from '../src/bridge.ts';
import * as session from '../src/editor/session.ts';
import { DEFAULT_CONFIG } from '../src/features/settings/index.ts';
import { appConfigStore } from '../src/features/settings/store.ts';
import {
  authState,
  backToUnlock,
  boot,
  confirmNewRecoveryShown,
  refreshLockGuard,
  requestRecovery,
  resetAuthForTests,
  submitNewPassword,
  submitRecoveryKey,
  unlockWithPassword,
} from '../src/features/auth/store.ts';
import {
  classifyLockGuardError,
  cooldownMessage,
  LOCK_GUARD_LOCKED_MSG,
  lockGuardRemainingSec,
  normalizeLockGuard,
  viewFromLockGuardState,
} from '../src/features/auth/lockGuard.ts';
import UnlockScreen from '../src/ui/auth/UnlockScreen.vue';

const KEY_A = '0123-4567-89AB-CDEF-GHJK-MNMT';
const PW = 'pw';

function mkDoc(text: string): VaultDoc {
  return {
    schema: 1,
    tabs: [
      {
        id: 't1',
        name: '记事本 1',
        order: 0,
        lines: [{ id: 'l1', kind: 'text', text }],
      },
    ],
    activeTabId: 't1',
    updatedAt: '2026-01-01T00:00:00Z',
    customQuick: [],
  };
}

function vaultSeed(overrides: MockSeed = {}): MockSeed {
  return {
    exists: true,
    password: PW,
    recoveryKey: KEY_A,
    doc: mkDoc('lock guard'),
    ...overrides,
  };
}

const wrappers: VueWrapper[] = [];
async function mountUnlock(seed: MockSeed, lang: 'zh' | 'en' = 'zh'): Promise<VueWrapper> {
  resetMockBridge(seed);
  await boot();
  setLang(lang);
  const w = mount(UnlockScreen, { attachTo: document.body });
  wrappers.push(w);
  await flushPromises();
  await nextTick();
  return w;
}

async function submitWrong(w: VueWrapper, text = 'bad'): Promise<void> {
  await w.find('#lock-pw').setValue(text);
  await w.find('#lock-form').trigger('submit');
  await flushPromises();
  await nextTick();
}

function errorText(w: VueWrapper): string {
  return w.find('#lock-error').text().trim();
}

beforeEach(() => {
  resetAuthForTests();
  resetMockBridge();
  appConfigStore.replaceConfig(DEFAULT_CONFIG);
  setLang('zh');
  session.wipeSensitive();
});

afterEach(() => {
  while (wrappers.length) wrappers.pop()!.unmount();
  vi.useRealTimers();
  resetAuthForTests();
  resetMockBridge();
  document.body.innerHTML = '';
  setLang('zh');
});

describe('D-070 lock-guard helpers (TC-319 / TC-320 / TC-326)', () => {
  it('cooldown copy + EN dynamic rule, locked copy, remaining seconds', () => {
    expect(cooldownMessage(15)).toBe('主密码不正确，请 15 秒后重试');
    expect(cooldownMessage(0.2)).toBe('主密码不正确，请 1 秒后重试');
    expect(lockGuardRemainingSec(2000, 1000)).toBe(1);
    expect(lockGuardRemainingSec(1001, 1000)).toBe(1);
    expect(lockGuardRemainingSec(1000, 1000)).toBe(0);
    expect(lockGuardRemainingSec(0, 999)).toBe(0);
    setLang('en');
    expect(tDynamic(cooldownMessage(15))).toBe('Incorrect master password — try again in 15 s');
    expect(tDynamic(LOCK_GUARD_LOCKED_MSG)).toBe(
      '10 incorrect attempts in a row — password unlock is disabled. Reset it with your recovery key.',
    );
    expect(/[\u4e00-\u9fff]/.test(tDynamic(cooldownMessage(300)))).toBe(false);
    expect(/[\u4e00-\u9fff]/.test(tDynamic(LOCK_GUARD_LOCKED_MSG))).toBe(false);
  });

  it('classifyLockGuardError maps code first, retryAfterSec / message fallback', () => {
    expect(classifyLockGuardError(new BridgeError('PASSWORD_LOCKED'))).toEqual({ kind: 'locked' });
    expect(
      classifyLockGuardError(
        new BridgeError('TOO_MANY_ATTEMPTS', '主密码不正确，请 30 秒后重试', { retryAfterSec: 30 }),
      ),
    ).toEqual({ kind: 'cooldown', retryAfterSec: 30 });
    expect(
      classifyLockGuardError({ code: 'TOO_MANY_ATTEMPTS', message: '主密码不正确，请 15 秒后重试' }),
    ).toEqual({ kind: 'cooldown', retryAfterSec: 15 });
    expect(classifyLockGuardError({ code: 'WRONG_PASSWORD', message: 'x' })).toEqual({ kind: 'wrong' });
    expect(classifyLockGuardError(new Error('boom'))).toEqual({ kind: 'other' });
    expect(classifyLockGuardError(null)).toEqual({ kind: 'other' });
  });

  it('normalizeLockGuard / viewFromLockGuardState tolerate corrupt input and build local deadline', () => {
    expect(normalizeLockGuard(null)).toEqual({
      fails: 0,
      locked: false,
      retryAfterSec: 0,
      hasRecovery: false,
      cooldownSec: 0,
      cooldownUntilMs: 0,
    });
    const st = normalizeLockGuard({
      fails: 5,
      locked: false,
      retryAfterSec: 15,
      hasRecovery: true,
      cooldownSec: 15,
      cooldownUntilMs: 999,
    });
    expect(viewFromLockGuardState(st, 10_000)).toEqual({
      fails: 5,
      locked: false,
      hasRecovery: true,
      deadlineMs: 25_000,
    });
    expect(viewFromLockGuardState({ ...st, locked: true, retryAfterSec: 0 }, 10_000).deadlineMs).toBe(0);
  });
});

describe('D-070 MockBridge same rules + persistence (TC-319..TC-325 / TC-328)', () => {
  it('1–4 wrong no cooldown; 5–9 cooldown 15/30/60/120/300; 10th locks with recovery; success/reset clear', async () => {
    const T = 1_000_000;
    const mock = resetMockBridge(vaultSeed({ lockClockMs: T }));
    const gs = () => mock.get_lock_state();
    expect(await gs()).toMatchObject({
      fails: 0,
      locked: false,
      retryAfterSec: 0,
      hasRecovery: true,
    });
    // 空密码：不计数、不跑 KDF。
    await expect(mock.unlock_password('')).rejects.toMatchObject({ code: 'WRONG_PASSWORD' });
    expect(mock.state.kdfCalls).toBe(0);
    expect((await gs()).fails).toBe(0);

    for (let f = 1; f <= 4; f++) {
      await expect(mock.unlock_password('bad')).rejects.toMatchObject({ code: 'WRONG_PASSWORD' });
      expect(mock.state.kdfCalls).toBe(f);
      expect(await gs()).toMatchObject({ fails: f, locked: false, retryAfterSec: 0, cooldownSec: 0 });
    }

    let t = T;
    let kdf = 4;
    for (const [f, sec] of [
      [5, 15],
      [6, 30],
      [7, 60],
      [8, 120],
      [9, 300],
    ] as const) {
      const err = await mock.unlock_password('bad').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(BridgeError);
      expect(err).toMatchObject({ code: 'TOO_MANY_ATTEMPTS', retryAfterSec: sec });
      kdf += 1;
      expect(mock.state.kdfCalls).toBe(kdf);
      expect(await gs()).toMatchObject({
        fails: f,
        locked: false,
        retryAfterSec: sec,
        hasRecovery: true,
        cooldownSec: sec,
        cooldownUntilMs: t + sec * 1000,
      });
      // 冷却中提交（正确 / 错误）：不跑 KDF、不计数。
      await expect(mock.unlock_password(PW)).rejects.toMatchObject({
        code: 'TOO_MANY_ATTEMPTS',
        retryAfterSec: sec,
      });
      await expect(mock.unlock_password('bad')).rejects.toMatchObject({
        code: 'TOO_MANY_ATTEMPTS',
        retryAfterSec: sec,
      });
      expect(mock.state.kdfCalls).toBe(kdf);
      expect((await gs()).fails).toBe(f);
      // 递减 / 到期 / fails 不重置。
      mock.state.lockClockMs = t + 1000;
      expect((await gs()).retryAfterSec).toBe(sec - 1);
      mock.state.lockClockMs = t + sec * 1000;
      expect((await gs()).retryAfterSec).toBe(0);
      expect((await gs()).fails).toBe(f);
      t += sec * 1000;
    }

    // 第 10 次（已设恢复密钥）→ 停用；正确密码也拒绝且不跑 KDF。
    mock.state.lockClockMs = t;
    await expect(mock.unlock_password('bad')).rejects.toMatchObject({ code: 'PASSWORD_LOCKED' });
    kdf += 1;
    expect(mock.state.kdfCalls).toBe(kdf);
    expect(await gs()).toMatchObject({ fails: 10, locked: true, retryAfterSec: 0 });
    await expect(mock.unlock_password(PW)).rejects.toMatchObject({ code: 'PASSWORD_LOCKED' });
    expect(mock.state.kdfCalls).toBe(kdf);
    expect((await gs()).fails).toBe(10);

    // 刷新保持：新 bridge（同种子 / 同 vaultId）读取持久化 guard。
    const refreshed = createMockBridge(vaultSeed({ lockClockMs: t }));
    expect(await refreshed.get_lock_state()).toMatchObject({ fails: 10, locked: true, retryAfterSec: 0 });
    await expect(refreshed.unlock_password(PW)).rejects.toMatchObject({ code: 'PASSWORD_LOCKED' });
    expect(refreshed.state.kdfCalls).toBe(0);

    // 恢复密钥重置 → 清零；新密码解锁；计数从 0 开始。
    await refreshed.reset_with_recovery(KEY_A, 'new-pw');
    expect(readStoredGuard()).toBeNull();
    expect(await refreshed.get_lock_state()).toMatchObject({ fails: 0, locked: false, retryAfterSec: 0 });
    await expect(refreshed.unlock_password('new-pw')).resolves.toMatchObject({ generation: 2 });
    await expect(refreshed.unlock_password('bad')).rejects.toMatchObject({ code: 'WRONG_PASSWORD' });
    expect((await refreshed.get_lock_state()).fails).toBe(1);
    await expect(refreshed.unlock_password('new-pw')).resolves.toBeTruthy();
    expect(readStoredGuard()).toBeNull();
    expect((await refreshed.get_lock_state()).fails).toBe(0);
  });

  it('no recovery key: 10th / 11th only 300s cooldown (never locks out)', async () => {
    const T = 2_000_000;
    const mock = resetMockBridge(vaultSeed({ recoveryKey: null, lockClockMs: T }));
    for (let f = 1; f <= 4; f++) {
      await expect(mock.unlock_password('bad')).rejects.toMatchObject({ code: 'WRONG_PASSWORD' });
    }
    let t = T;
    for (const [f, sec] of [
      [5, 15],
      [6, 30],
      [7, 60],
      [8, 120],
      [9, 300],
      [10, 300],
      [11, 300],
    ] as const) {
      const err = await mock.unlock_password('bad').catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'TOO_MANY_ATTEMPTS', retryAfterSec: sec });
      const st = await mock.get_lock_state();
      expect(st.fails).toBe(f);
      expect(st.locked).toBe(false);
      expect(st.hasRecovery).toBe(false);
      await expect(mock.unlock_password(PW)).rejects.toMatchObject({
        code: 'TOO_MANY_ATTEMPTS',
        retryAfterSec: sec,
      });
      t += sec * 1000;
      mock.state.lockClockMs = t;
      expect((await mock.get_lock_state()).retryAfterSec).toBe(0);
    }
    // 到期后正确密码可解锁并清零。
    await expect(mock.unlock_password(PW)).resolves.toBeTruthy();
    expect(readStoredGuard()).toBeNull();
    expect((await mock.get_lock_state()).fails).toBe(0);
  });

  it('3 wrong → correct clears; next wrong starts from 1 (TC-325); corrupt / mismatched guard reads as 0', async () => {
    const mock = resetMockBridge(vaultSeed({ lockClockMs: 5_000_000 }));
    for (let i = 0; i < 3; i++) {
      await expect(mock.unlock_password('bad')).rejects.toMatchObject({ code: 'WRONG_PASSWORD' });
    }
    await expect(mock.unlock_password(PW)).resolves.toBeTruthy();
    expect((await mock.get_lock_state()).fails).toBe(0);
    await expect(mock.unlock_password('bad')).rejects.toMatchObject({ code: 'WRONG_PASSWORD' });
    expect((await mock.get_lock_state()).fails).toBe(1);

    // 损坏 / vault_id 不匹配 → 视为 0，不阻断解锁。
    localStorage.setItem('xinlocklite_mock_lockguard_v1', 'not-json');
    expect((await mock.get_lock_state()).fails).toBe(0);
    await expect(mock.unlock_password(PW)).resolves.toBeTruthy();
    localStorage.setItem(
      'xinlocklite_mock_lockguard_v1',
      JSON.stringify({
        vaultId: 'other-vault',
        fails: 10,
        cooldownUntilMs: Date.now() + 999_999,
        cooldownSec: 300,
        lastFailAtMs: 1,
      }),
    );
    expect(await mock.get_lock_state()).toMatchObject({ fails: 0, locked: false, retryAfterSec: 0 });
    await expect(mock.unlock_password(PW)).resolves.toBeTruthy();
  });
});

function readStoredGuard(): unknown {
  try {
    const raw = localStorage.getItem('xinlocklite_mock_lockguard_v1');
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

describe('D-070 UnlockScreen UI + store (TC-319..TC-326)', () => {
  it('empty password is not counted and does not call bridge; 1–4 show wrong copy with enabled form (TC-319)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-30T12:00:00Z'));
    const mock = resetMockBridge(vaultSeed());
    await boot();
    const w = mount(UnlockScreen, { attachTo: document.body });
    wrappers.push(w);
    await flushPromises();
    await nextTick();

    // 空密码：不提交后端、不计数。
    await w.find('#lock-pw').setValue('');
    await w.find('#lock-form').trigger('submit');
    await flushPromises();
    expect(errorText(w)).toBe('请输入主密码');
    expect(mock.state.kdfCalls).toBe(0);
    expect((await mock.get_lock_state()).fails).toBe(0);

    for (let f = 1; f <= 4; f++) {
      await submitWrong(w);
      await vi.advanceTimersByTimeAsync(450);
      await flushPromises();
      expect(errorText(w)).toBe('主密码不正确，请重试');
      expect(w.find('#lock-pw').attributes('disabled')).toBeUndefined();
      expect(w.find('#lock-btn').attributes('disabled')).toBeUndefined();
      const st = await mock.get_lock_state();
      expect(st.fails).toBe(f);
      expect(st.retryAfterSec).toBe(0);
      expect(st.locked).toBe(false);
    }
    expect(mock.state.kdfCalls).toBe(4);
  });

  it('5th failure → 15s countdown, input/button disabled, live decrement, expiry clears + focuses (TC-320 / TC-321)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-30T12:00:00Z'));
    const mock = resetMockBridge(vaultSeed());
    await boot();
    const w = mount(UnlockScreen, { attachTo: document.body });
    wrappers.push(w);
    await flushPromises();
    await nextTick();

    for (let f = 1; f <= 4; f++) {
      await submitWrong(w);
      await vi.advanceTimersByTimeAsync(450);
    }
    await submitWrong(w);
    expect(errorText(w)).toBe('主密码不正确，请 15 秒后重试');
    expect(w.find('#lock-pw').attributes('disabled')).toBeDefined();
    expect(w.find('#lock-btn').attributes('disabled')).toBeDefined();
    expect((await mock.get_lock_state()).fails).toBe(5);
    const kdf = mock.state.kdfCalls;

    // 冷却中直接提交表单（模拟 Enter / 直派）：不发请求、不计数、不跑 KDF。
    await w.find('#lock-form').trigger('submit');
    await flushPromises();
    expect(mock.state.kdfCalls).toBe(kdf);
    expect((await mock.get_lock_state()).fails).toBe(5);

    await vi.advanceTimersByTimeAsync(1000);
    await flushPromises();
    expect(errorText(w)).toBe('主密码不正确，请 14 秒后重试');

    await vi.advanceTimersByTimeAsync(13_000);
    await flushPromises();
    await nextTick();
    expect(errorText(w)).toBe('主密码不正确，请 1 秒后重试');

    await vi.advanceTimersByTimeAsync(1000);
    await flushPromises();
    await nextTick();
    expect(errorText(w)).toBe('');
    expect(w.find('#lock-pw').attributes('disabled')).toBeUndefined();
    expect(w.find('#lock-btn').attributes('disabled')).toBeUndefined();
    expect((w.find('#lock-pw').element as HTMLInputElement).value).toBe('');
    expect(document.activeElement).toBe(w.find('#lock-pw').element);
    // 冷却到期 fails 不重置；随后正确密码解锁成功并清零。
    expect((await mock.get_lock_state()).fails).toBe(5);
    await w.find('#lock-pw').setValue(PW);
    await w.find('#lock-form').trigger('submit');
    await flushPromises();
    expect(authState.screen).toBe('app');
    expect((await mock.get_lock_state()).fails).toBe(0);
  });

  it('10th failure with recovery → locked copy, correct password rejected without KDF; recovery reset clears (TC-322 / TC-323)', async () => {
    const T = 3_000_000;
    const mock = resetMockBridge(
      vaultSeed({
        lockClockMs: T,
        lockGuard: { fails: 9, cooldownUntilMs: 0, cooldownSec: 300, lastFailAtMs: T - 1 },
      } as MockSeed),
    );
    // 先设可注入时钟，再通过第 10 次错误进入停用（seed 的 lockClockMs 已生效）。
    await boot();
    expect(authState.screen).toBe('unlock');
    expect(authState.lockGuard.locked).toBe(false);
    // 冷却已过（cooldownUntilMs=0）→ 第 10 次错误直接停用。
    const res = await unlockWithPassword('bad');
    expect(res).toMatchObject({ ok: false, error: LOCK_GUARD_LOCKED_MSG });
    const kdf = mock.state.kdfCalls;
    expect(kdf).toBe(1);
    expect(await mock.get_lock_state()).toMatchObject({ fails: 10, locked: true, retryAfterSec: 0 });

    // 刷新 / 重新 boot 后停用态保持；正确密码拒绝且不跑 KDF。
    resetAuthForTests();
    await boot();
    expect(authState.screen).toBe('unlock');
    expect(authState.lockGuard).toMatchObject({ fails: 10, locked: true, retryAfterSec: 0 });
    const w = mount(UnlockScreen, { attachTo: document.body });
    wrappers.push(w);
    await flushPromises();
    await nextTick();
    expect(errorText(w)).toBe(LOCK_GUARD_LOCKED_MSG);
    expect(w.find('#lock-pw').attributes('disabled')).toBeDefined();
    expect(w.find('#lock-btn').attributes('disabled')).toBeDefined();
    expect(w.find('#lock-recover').attributes('disabled')).toBeUndefined();
    // 表单直派正确密码仍拒绝（输入禁用 + submit 兜底）。
    await w.find('#lock-form').trigger('submit');
    await flushPromises();
    expect(mock.state.kdfCalls).toBe(kdf);
    const direct = await unlockWithPassword(PW);
    expect(direct).toMatchObject({ ok: false, error: LOCK_GUARD_LOCKED_MSG });
    expect(mock.state.kdfCalls).toBe(kdf);
    expect(authState.screen).toBe('unlock');

    // 恢复密钥重置 → 清零；新主密码可解锁，计数从 0 开始。
    expect(requestRecovery()).toBe('entered');
    expect(await submitRecoveryKey(KEY_A)).toEqual({ ok: true });
    expect(await submitNewPassword('brand-new', 'brand-new')).toEqual({ ok: true });
    expect(readStoredGuard()).toBeNull();
    expect(await confirmNewRecoveryShown(true)).toEqual({ ok: true });
    expect(authState.screen).toBe('app');
    expect(await mock.get_lock_state()).toMatchObject({ fails: 0, locked: false, retryAfterSec: 0 });
    await expect(mock.unlock_password('brand-new')).resolves.toBeTruthy();
    await expect(mock.unlock_password('bad')).rejects.toMatchObject({ code: 'WRONG_PASSWORD' });
    expect((await mock.get_lock_state()).fails).toBe(1);
  });

  it('EN cooldown / locked copy has no Chinese residue (TC-326)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-30T12:00:00Z'));
    resetMockBridge(vaultSeed({ lockGuard: { fails: 4 } }));
    await boot();
    setLang('en');
    const w = mount(UnlockScreen, { attachTo: document.body });
    wrappers.push(w);
    await flushPromises();
    await nextTick();
    await submitWrong(w);
    expect(errorText(w)).toBe('Incorrect master password — try again in 15 s');
    expect(/[\u4e00-\u9fff]/.test(errorText(w))).toBe(false);
    expect(w.find('#lock-pw').attributes('disabled')).toBeDefined();
    w.unmount();
    wrappers.pop();

    const lockedMock = resetMockBridge(vaultSeed({ lockGuard: { fails: 10 } }));
    resetAuthForTests();
    await boot();
    setLang('en');
    const w2 = mount(UnlockScreen, { attachTo: document.body });
    wrappers.push(w2);
    await flushPromises();
    await nextTick();
    expect(errorText(w2)).toBe(
      '10 incorrect attempts in a row — password unlock is disabled. Reset it with your recovery key.',
    );
    expect(/[\u4e00-\u9fff]/.test(errorText(w2))).toBe(false);
    expect(w2.find('#lock-pw').attributes('disabled')).toBeDefined();
    expect(await lockedMock.get_lock_state()).toMatchObject({ locked: true, fails: 10 });
  });

  it('cooldown timer is cleaned up on unmount; store refreshes on return from recovery screen', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-30T12:00:00Z'));
    const mock = resetMockBridge(vaultSeed());
    await boot();
    const w = mount(UnlockScreen, { attachTo: document.body });
    wrappers.push(w);
    await flushPromises();
    await nextTick();
    for (let f = 1; f <= 5; f++) {
      await submitWrong(w);
      await vi.advanceTimersByTimeAsync(450);
    }
    expect(errorText(w)).toBe('主密码不正确，请 15 秒后重试');
    // 只剩冷却 interval 一个定时器。
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    w.unmount();
    wrappers.pop();
    expect(vi.getTimerCount()).toBe(0);

    // 恢复屏返回 → 重新查询（这里用 mock 预置冷却并模拟返回）。
    mock.state.lockClockMs = null;
    resetAuthForTests();
    resetMockBridge(vaultSeed({ lockGuard: { fails: 5, cooldownSec: 15, cooldownUntilMs: Date.now() + 15_000 } }));
    await boot();
    expect(authState.screen).toBe('unlock');
    expect(authState.lockGuard.fails).toBe(5);
    expect(authState.lockDeadlineMs).toBeGreaterThan(Date.now());
    requestRecovery();
    expect(authState.screen).toBe('recovery-step1');
    // 恢复屏期间 guard 变化（模拟并发 / 其他实例写入）：返回锁屏必须重查。
    writeStoredMockLockGuard({
      vaultId: '0123456789abcdef0123456789abcdef',
      fails: 6,
      cooldownUntilMs: Date.now() + 30_000,
      cooldownSec: 30,
      lastFailAtMs: Date.now(),
    });
    backToUnlock();
    await flushPromises();
    expect(authState.screen).toBe('unlock');
    expect(authState.lockGuard.fails).toBe(6);
    expect(authState.lockDeadlineMs).toBeGreaterThan(Date.now());
  });
});
