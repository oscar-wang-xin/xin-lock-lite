import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AutoLockTimer, normalizeMinutes } from '../src/features/auth/autoLock.ts';

let fired: number;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-28T10:00:00Z'));
  fired = 0;
});

afterEach(() => {
  vi.useRealTimers();
});

function make(now: () => number = () => Date.now()): AutoLockTimer {
  return new AutoLockTimer({
    onIdle: () => {
      fired += 1;
    },
    now,
    intervalMs: 1000,
  });
}

describe('AutoLockTimer (idle auto-lock, fake timers)', () => {
  it('normalizes minutes: 0/negative/NaN → off, positive kept', () => {
    expect(normalizeMinutes(0)).toBe(0);
    expect(normalizeMinutes(-5)).toBe(0);
    expect(normalizeMinutes(Number.NaN)).toBe(0);
    expect(normalizeMinutes(1)).toBe(1);
    expect(normalizeMinutes(5)).toBe(5);
    expect(normalizeMinutes(15)).toBe(15);
    expect(normalizeMinutes(30)).toBe(30);
  });

  it('fires once after the configured idle duration', async () => {
    const t = make();
    t.start(5);
    expect(t.isRunning()).toBe(true);
    expect(t.getMinutes()).toBe(5);

    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1_000);
    expect(fired).toBe(0);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(fired).toBe(1);

    // Fires only once and disarms.
    await vi.advanceTimersByTimeAsync(60_000 * 10);
    expect(fired).toBe(1);
    expect(t.isRunning()).toBe(false);
  });

  it('activity (touch) resets the idle baseline', async () => {
    const t = make();
    t.start(5);
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    t.touch();
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(fired).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fired).toBe(1);
  });

  it('0 minutes disables auto-lock', async () => {
    const t = make();
    t.start(0);
    t.touch();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(fired).toBe(0);
    expect(t.check()).toBe(false);
    expect(t.isRunning()).toBe(true);
  });

  it('setMinutes updates interval while running and restarts baseline', async () => {
    const t = make();
    t.start(30);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    t.setMinutes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fired).toBe(0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fired).toBe(1);

    t.start(5);
    t.setMinutes(0);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(fired).toBe(1);
  });

  it('stop() clears the timer and prevents firing; touch() while stopped is ignored', async () => {
    const t = make();
    t.start(1);
    t.stop();
    expect(t.isRunning()).toBe(false);
    t.touch();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(fired).toBe(0);
    expect(t.check()).toBe(false);
  });

  it('check() fires synchronously when the injected clock crosses the threshold', () => {
    let now = 1000;
    const t = make(() => now);
    t.start(1);
    now += 59_999;
    expect(t.check()).toBe(false);
    now += 1;
    expect(t.check()).toBe(true);
    expect(fired).toBe(1);
    expect(t.check()).toBe(false);
  });
});
