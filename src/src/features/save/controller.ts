/**
 * save controller: debounced autosave + serialized latest-only `save_vault`.
 *
 * - Subscribes to every session document change (editor, tabs, quick inputs, clear old…).
 * - Dirty changes → 800 ms debounce → one `save_vault(session.getDoc())` in flight.
 * - Edits arriving while a save is in flight are merged: when the flight finishes, the
 *   loop immediately saves the latest document once (no N-queued calls).
 * - Success → `session.markSaved()`, status `saved`, `lastSavedAt` = local HH:MM:SS from
 *   the backend-stamped `updatedAt`; failure → status `failed`, `lastError`, memory doc kept,
 *   non-blocking toast.
 * - `saveNow()` (Ctrl+S / retry / lock / close pre-flight) flushes immediately.
 * - `pauseAutoSave()` stops scheduling timers (used during lock / close checks); explicit
 *   `saveNow()` still works while paused.
 */
import { reactive } from 'vue';
import { bridge, isAppError, isTauriRuntime } from '../../bridge.ts';
import * as session from '../../editor/session.ts';
import { t } from '../../i18n/index.ts';
import { showToast } from '../ui/toast.ts';

export const AUTOSAVE_DEBOUNCE_MS = 800;

export type SaveStatus = 'saved' | 'dirty' | 'saving' | 'failed';

export interface SaveViewState {
  status: SaveStatus;
  /** Local HH:MM:SS derived from the last successful save's `updatedAt`. */
  lastSavedAt: string;
  /** Localized-standard zh key for the last save error ('' when none). */
  lastError: string;
  /** Number of in-flight save_vault calls (0 or 1). */
  saving: number;
  /** Successful save counter (also used by the drawer to refresh backups). */
  saveCount: number;
  /** Dirty changes since the last successful full save (for discard copy). */
  unsavedCount: number;
  paused: boolean;
  active: boolean;
}

export interface SaveAttemptResult {
  ok: boolean;
  skipped?: boolean;
  errorKey?: string;
}

export const saveState = reactive<SaveViewState>({
  status: 'saved',
  lastSavedAt: '',
  lastError: '',
  saving: 0,
  saveCount: 0,
  unsavedCount: 0,
  paused: false,
  active: false,
});

let debounceMs = AUTOSAVE_DEBOUNCE_MS;
let timer: ReturnType<typeof setTimeout> | null = null;
let flight: Promise<SaveAttemptResult> | null = null;
let revision = 0;
let epoch = 0;
let pendingDuringFlight = false;
/** while a prepared recovery-key rotation is being shown, block all non-forced saves. */
let rotationHold = false;
/** FE-4: revision + doc fingerprint captured when the rotation hold started. */
let rotationHoldRevision = -1;
let rotationHoldFingerprint = '';

function clearTimer(): void {
  if (timer !== null) {
    clearTimeout(timer);
    timer = null;
  }
}

/** Local HH:MM:SS from an RFC3339 instant; falls back to local now when missing/invalid. */
export function formatLocalTimeHms(iso: string | null | undefined, fallback: Date = new Date()): string {
  let d = iso ? new Date(iso) : fallback;
  if (Number.isNaN(d.getTime())) d = fallback;
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * Map a save_vault error to a dictionary key (FE-8). Prefers stable error codes and
 * known Chinese backend messages so English UI never leaks untranslated Chinese; the
 * raw message is returned only for genuinely unknown errors (StatusBar uses tDynamic).
 */
export function saveErrorKey(e: unknown): string {
  const rawMsg =
    isAppError(e)
      ? String(e.message ?? '').trim()
      : e instanceof Error
        ? e.message.trim()
        : '';
  if (rawMsg.includes('账册文件已变化')) return '账册文件已变化，请重新解锁';
  if (/磁盘(已满|空间不足|空间已满)|no space left|enospc/i.test(rawMsg)) {
    return '磁盘空间不足，请清理后重试';
  }
  if (isAppError(e)) {
    switch (e.code) {
      case 'LOCKED':
        return '账册尚未解锁';
      case 'NOT_FOUND':
        return '未找到文件';
      case 'CORRUPT_PAYLOAD':
        return '账册数据已损坏或被篡改，请从备份恢复';
      case 'CORRUPT_FILE':
        return '账册文件已损坏或格式不受支持';
      case 'ROTATION_NOT_FOUND':
        return '恢复密钥轮换已失效，请重试';
      case 'ROTATION_INVALID':
        return '恢复密钥轮换已过期或账册已变化，请重试';
      case 'IO':
        // Keep concrete I/O details (existing UI/tests surface them); the generic
        // key is used when the backend message carries no detail.
        return rawMsg || '文件读写失败';
      case 'WINDOW_ERROR':
        return '窗口操作失败';
      default:
        break;
    }
  }
  if (rawMsg) return rawMsg;
  return '保存失败，请重试';
}

function onDocChanged(): void {
  revision += 1;
  if (!saveState.active) return;
  if (!session.isDirty()) return;
  saveState.unsavedCount += 1;
  saveState.lastError = '';
  if (saveState.status !== 'saving') saveState.status = 'dirty';
  if (saveState.paused) return;
  if (flight) {
    // Latest-only: the running loop re-checks dirty after its flight and saves the latest doc.
    pendingDuringFlight = true;
    clearTimer();
    return;
  }
  clearTimer();
  timer = setTimeout(() => {
    timer = null;
    void runSaveLoop();
  }, debounceMs);
}

session.onChange(onDocChanged);

function scheduleDebounced(): void {
  if (!saveState.active || saveState.paused || flight) return;
  clearTimer();
  timer = setTimeout(() => {
    timer = null;
    void runSaveLoop();
  }, debounceMs);
}

async function saveOnce(): Promise<SaveAttemptResult> {
  if (!saveState.active) return { ok: true, skipped: true };
  if (!session.isDirty()) return { ok: true, skipped: true };
  const myEpoch = epoch;
  const startRev = revision;
  const doc = session.getDoc();
  saveState.status = 'saving';
  saveState.saving += 1;
  try {
    const res = await bridge.save_vault(doc);
    if (myEpoch !== epoch) return { ok: true, skipped: true };
    saveState.lastError = '';
    saveState.saveCount += 1;
    if (revision === startRev || !session.isDirty()) {
      session.markSaved();
      saveState.status = 'saved';
      saveState.lastSavedAt = formatLocalTimeHms(res?.updatedAt);
      saveState.unsavedCount = 0;
    } else {
      // Newer edits arrived while this save was in flight: stay saving; loop saves latest next.
      saveState.status = 'saving';
    }
    return { ok: true };
  } catch (e) {
    if (myEpoch !== epoch) return { ok: true, skipped: true };
    const errorKey = saveErrorKey(e);
    saveState.status = 'failed';
    saveState.lastError = errorKey;
    showToast(t('保存失败，请重试'));
    return { ok: false, errorKey };
  } finally {
    if (myEpoch === epoch) saveState.saving = Math.max(0, saveState.saving - 1);
  }
}

function afterFlight(res: SaveAttemptResult): void {
  const leftover = pendingDuringFlight;
  pendingDuringFlight = false;
  // If the flight failed while newer edits were pending, retry the latest doc once after debounce.
  if (!res.ok && leftover && saveState.active && !saveState.paused && !rotationHold && session.isDirty()) {
    scheduleDebounced();
  }
}

function runSaveLoop(): Promise<SaveAttemptResult> {
  if (flight) return flight;
  clearTimer();
  const loopEpoch = epoch;
  const loop = (async (): Promise<SaveAttemptResult> => {
    let last: SaveAttemptResult = { ok: true, skipped: true };
    while (loopEpoch === epoch && saveState.active && session.isDirty()) {
      pendingDuringFlight = false;
      last = await saveOnce();
      if (!last.ok) break;
    }
    if (loopEpoch === epoch && last.ok && !session.isDirty() && saveState.status === 'saving') {
      saveState.status = 'saved';
      if (!saveState.lastSavedAt) saveState.lastSavedAt = formatLocalTimeHms(null);
    }
    return last;
  })();
  const tracked: Promise<SaveAttemptResult> = loop.then(
    (res) => {
      if (flight === tracked) flight = null;
      if (loopEpoch === epoch) afterFlight(res);
      else if (saveState.active && !saveState.paused && !rotationHold && session.isDirty()) {
        scheduleDebounced();
      }
      return res;
    },
    (err) => {
      if (flight === tracked) flight = null;
      const res: SaveAttemptResult = { ok: false, errorKey: '保存失败，请重试' };
      if (loopEpoch === epoch) afterFlight(res);
      else if (saveState.active && !saveState.paused && !rotationHold && session.isDirty()) {
        scheduleDebounced();
      }
      throw err;
    },
  );
  flight = tracked;
  return tracked;
}

/** Start a fresh save session (called when entering the app screen after unlock/setup). */
export function beginSaveSession(): void {
  epoch += 1;
  clearTimer();
  flight = null;
  pendingDuringFlight = false;
  revision = 0;
  saveState.status = 'saved';
  saveState.lastSavedAt = '';
  saveState.lastError = '';
  saveState.saving = 0;
  saveState.unsavedCount = 0;
  saveState.paused = false;
  saveState.active = true;
  rotationHold = false;
}

/** End the save session (leaving the app screen: lock/restore/corrupt). */
export function endSaveSession(): void {
  epoch += 1;
  clearTimer();
  flight = null;
  pendingDuringFlight = false;
  saveState.active = false;
  saveState.paused = false;
  saveState.status = 'saved';
  saveState.lastSavedAt = '';
  saveState.lastError = '';
  saveState.saving = 0;
  saveState.unsavedCount = 0;
  rotationHold = false;
  rotationHoldRevision = -1;
  rotationHoldFingerprint = '';
}

/** Pause debounce timers (explicit `saveNow()` still runs). */
export function pauseAutoSave(): void {
  clearTimer();
  saveState.paused = true;
}

/** Resume autosave scheduling after a cancelled lock/close prompt. */
export function resumeAutoSave(): void {
  saveState.paused = false;
  if (rotationHold || !saveState.active || !session.isDirty()) return;
  if (flight) {
    pendingDuringFlight = true;
    return;
  }
  if (saveState.status === 'saving') saveState.status = 'dirty';
  if (saveState.status === 'dirty') scheduleDebounced();
}

/**
 * FE-14: cancel the 800 ms debounce timer and invalidate any in-flight save_vault before
 * the backup restore replaces the vault on disk (the backend session lock in RV-4
 * serializes the actual writes).
 */
export function cancelPendingSavesForRestore(): void {
  epoch += 1;
  revision += 1;
  clearTimer();
  pendingDuringFlight = false;
 // the invalidated flight's finally block no longer decrements `saving`.
  saveState.saving = 0;
}

/**
 * stop autosave AND block non-forced immediate saves (Ctrl+S / status-bar retry)
 * while the new recovery key is displayed. Forced saves from lock/close still run.
 */
export function holdSavesForRotation(): void {
  rotationHold = true;
  rotationHoldRevision = revision;
  rotationHoldFingerprint = JSON.stringify(session.getDoc());
  pauseAutoSave();
}

/** Release the rotation hold and restore normal autosave scheduling. */
export function releaseSavesForRotation(): void {
  rotationHold = false;
  rotationHoldRevision = -1;
  rotationHoldFingerprint = '';
  resumeAutoSave();
}

export function isRotationHoldActive(): boolean {
  return rotationHold;
}

/**
 * `commit_recovery_rotation` wrote the current session document (including any
 * edits flushed before prepare). Reset the view to saved without incrementing saveCount /
 * triggering an extra `save_vault`.
 */
export function noteRotationCommitted(): void {
  clearTimer();
  pendingDuringFlight = false;
  const unchanged =
    rotationHold &&
    revision === rotationHoldRevision &&
    JSON.stringify(session.getDoc()) === rotationHoldFingerprint;
  revision += 1;
  if (!unchanged) {
    // FE-4: edits happened while the new key was displayed; do not mark them saved.
    // Keep dirty so releaseSavesForRotation() schedules a fresh save.
    if (session.isDirty() && saveState.status !== 'failed') saveState.status = 'dirty';
    return;
  }
  session.markSaved();
  saveState.status = 'saved';
  saveState.lastSavedAt = formatLocalTimeHms(null);
  saveState.lastError = '';
  saveState.unsavedCount = 0;
}

/** Immediately save the latest document. No-op when there are no unsaved changes. */
export async function saveNow(opts: { force?: boolean } = {}): Promise<SaveAttemptResult> {
  if (rotationHold && !opts.force) return { ok: true, skipped: true };
  clearTimer();
  if (!saveState.active) return { ok: true, skipped: true };
  if (!session.isDirty()) {
    if (saveState.status === 'failed') {
      saveState.status = 'saved';
      saveState.lastError = '';
    }
    return { ok: true, skipped: true };
  }
  return runSaveLoop();
}

/** Retry from the status bar / failure dialog. */
export function retrySave(): Promise<SaveAttemptResult> {
  return saveNow();
}

/** True when there are unsaved edits or the last save failed. */
export function hasUnsavedChanges(): boolean {
  return saveState.active && (session.isDirty() || saveState.status === 'failed');
}

/** Test helper: override debounce delay (reset to 800 with AUTOSAVE_DEBOUNCE_MS). */
export function setSaveDebounceMsForTests(ms: number): void {
  debounceMs = Number.isFinite(ms) && ms >= 0 ? ms : AUTOSAVE_DEBOUNCE_MS;
}

/** Test helper: reset debounce + session state. */
export function resetSaveControllerForTests(): void {
  setSaveDebounceMsForTests(AUTOSAVE_DEBOUNCE_MS);
  endSaveSession();
  saveState.saveCount = 0;
}

function installSaveHooks(): void {
  if (typeof window === 'undefined') return;
 // test hooks must not exist in the shipped Tauri app.
  if (isTauriRuntime()) return;
  const w = window as unknown as { __xinlock?: Record<string, unknown> };
  const base = w.__xinlock ?? {};
  const save = {
    state: () => ({ ...saveState }),
    saveNow: () => saveNow(),
    retry: () => retrySave(),
    hasUnsavedChanges: () => hasUnsavedChanges(),
    formatLocalTimeHms: (iso: string | null | undefined) => formatLocalTimeHms(iso),
  };
  w.__xinlock = { ...base, save };
}

installSaveHooks();
