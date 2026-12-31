/**
 * Auth/auto-lock clock with an optional test offset. Production never sets the offset;
 * e2e can advance it through `window.__xinlock_lite.auth.advanceClock(ms)` instead of
 * changing the default auto-lock interval in production config.
 */
let offsetMs = 0;

export function authNow(): number {
  return Date.now() + offsetMs;
}

export function advanceAuthClock(ms: number): void {
  if (Number.isFinite(ms) && ms > 0) offsetMs += ms;
}

export function resetAuthClock(): void {
  offsetMs = 0;
}

export function currentAuthClockOffset(): number {
  return offsetMs;
}
