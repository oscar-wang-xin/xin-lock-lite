import { authNow } from './clock.ts';
import type { AutoLockMin } from '../settings/types.ts';

export interface AutoLockOptions {
  /** Idle minutes: 0 = off; otherwise positive minutes. */
  onIdle: () => void;
  now?: () => number;
  intervalMs?: number;
  setTimer?: (cb: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/**
 * Idle auto-lock timer Pure timer with injected clock so it can be
 * unit-tested with fake timers; activity resets the idle baseline via `touch()`.
 * Fires `onIdle` once when `now - lastActivity >= minutes * 60_000`.
 */
export class AutoLockTimer {
  private readonly onIdle: () => void;
  private readonly now: () => number;
  private readonly intervalMs: number;
  private readonly setTimer: (cb: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private handle: unknown = null;
  private running = false;
  private minutes = 0;
  private lastActivity = 0;

  constructor(opts: AutoLockOptions) {
    this.onIdle = opts.onIdle;
    this.now = opts.now ?? authNow;
    this.intervalMs = opts.intervalMs ?? 1000;
    this.setTimer =
      opts.setTimer ??
      ((cb, ms) => (globalThis.setInterval ? globalThis.setInterval(cb, ms) : null));
    this.clearTimer =
      opts.clearTimer ??
      ((h) => {
        if (h != null && globalThis.clearInterval) globalThis.clearInterval(h as ReturnType<typeof setInterval>);
      });
  }

  /** Start watching with the given idle minutes (0 disables the timer but keeps running). */
  start(minutes: number): void {
    this.running = true;
    this.minutes = normalizeMinutes(minutes);
    this.lastActivity = this.now();
    this.ensureTimer();
  }

  stop(): void {
    this.running = false;
    this.clear();
  }

  /** Update the configured minutes while running; resets the idle baseline. */
  setMinutes(minutes: number): void {
    this.minutes = normalizeMinutes(minutes);
    this.lastActivity = this.now();
    if (this.running) this.ensureTimer();
  }

  /** Reset idle baseline on user activity (pointer/keyboard/input/focus). */
  touch(): void {
    if (!this.running) return;
    this.lastActivity = this.now();
  }

  getMinutes(): number {
    return this.minutes;
  }

  isRunning(): boolean {
    return this.running;
  }

  /** Check idle condition now; returns true if auto-lock fired. */
  check(): boolean {
    if (!this.running || this.minutes <= 0) return false;
    if (this.now() - this.lastActivity < this.minutes * 60_000) return false;
    // Fire once and disarm until the next start().
    this.stop();
    this.onIdle();
    return true;
  }

  private ensureTimer(): void {
    if (!this.running || this.minutes <= 0 || this.handle != null) return;
    this.handle = this.setTimer(() => {
      this.check();
    }, this.intervalMs);
  }

  private clear(): void {
    if (this.handle != null) {
      this.clearTimer(this.handle);
      this.handle = null;
    }
  }
}

export function normalizeMinutes(minutes: number): number {
  const n = Number(minutes);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n;
}

export type { AutoLockMin };
