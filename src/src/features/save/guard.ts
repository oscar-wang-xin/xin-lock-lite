/**
 * blocking save-failure guard for lock / window-close.
 *
 * locking/leaving with unsaved changes when `save_vault` fails must NOT silently
 * drop edits. The guard owns one modal state with two phases:
 *   prompt  → Retry save (primary) / Cancel (stay) / Discard unsaved changes & continue
 *   discard → second confirmation spelling out how many unsaved changes will be lost
 * Cancel re-arms autosave; retry success or explicit discard runs the caller's `proceed`.
 */
import { reactive } from 'vue';
import { bridge } from '../../bridge.ts';
import * as session from '../../editor/session.ts';
import { flushConfigSave } from '../settings/persist.ts';
import {
  pauseAutoSave,
  resumeAutoSave,
  saveNow,
  saveState,
  type SaveAttemptResult,
} from './controller.ts';

export type SaveGuardIntent = 'lock' | 'close';

export interface SaveGuardState {
  open: boolean;
  intent: SaveGuardIntent;
  phase: 'prompt' | 'discard';
  busy: boolean;
  /** Message key / text describing why the save failed. */
  errorKey: string;
  dirtyCount: number;
}

export const saveGuardState = reactive<SaveGuardState>({
  open: false,
  intent: 'lock',
  phase: 'prompt',
  busy: false,
  errorKey: '',
  dirtyCount: 1,
});

export interface SaveGuardOptions {
  intent: SaveGuardIntent;
  errorKey: string;
  dirtyCount: number;
  /** Save the latest doc; must resolve (never reject) with success/failure. */
  retry: () => Promise<SaveAttemptResult>;
  /** Finalize the protected action (lock + wipe, or close window). */
  proceed: () => Promise<void> | void;
  /** Called after the user cancels (autosave already resumed by the guard). */
  cancel?: () => void;
}

let current: SaveGuardOptions | null = null;
/** True while a title-bar × / window-close pre-flight or guard flow is active (FE-2). */
let closing = false;

export function isCloseInFlight(): boolean {
  return closing;
}

export function openSaveGuard(opts: SaveGuardOptions): void {
  // FE-2: never overwrite an already-open guard (a second lock/close intent is ignored).
  if (current || saveGuardState.open) return;
  current = opts;
  saveGuardState.open = true;
  saveGuardState.intent = opts.intent;
  saveGuardState.phase = 'prompt';
  saveGuardState.busy = false;
  saveGuardState.errorKey = opts.errorKey || '保存失败，请重试';
  saveGuardState.dirtyCount = Math.max(1, opts.dirtyCount || 1);
}

/** Retry saving; on success closes the dialog and proceeds with the pending action. */
export async function guardRetrySave(): Promise<void> {
  const opts = current;
  if (!opts || saveGuardState.busy) return;
  saveGuardState.busy = true;
  let res: SaveAttemptResult;
  try {
    res = await opts.retry();
  } catch {
    res = { ok: false, errorKey: '保存失败，请重试' };
  }
  if (!current || current !== opts) return;
  saveGuardState.busy = false;
  if (res.ok) {
    current = null;
    saveGuardState.open = false;
    saveGuardState.phase = 'prompt';
    try {
      await opts.proceed();
    } finally {
      closing = false;
    }
  } else {
    saveGuardState.errorKey = res.errorKey || '保存失败，请重试';
  }
}

/** Cancel: stay unlocked / keep the window open and resume autosave. */
export function cancelSaveGuard(): void {
  if (saveGuardState.busy) return;
  const opts = current;
  current = null;
  closing = false;
  saveGuardState.open = false;
  saveGuardState.phase = 'prompt';
  session.setEditorReadOnly(false);
  resumeAutoSave();
  opts?.cancel?.();
}

/** Prompt → discard confirmation (secondary action). */
export function guardAskDiscard(): void {
  if (saveGuardState.busy || !current) return;
  saveGuardState.phase = 'discard';
}

/** Discard confirmation → back to prompt. */
export function guardBackFromDiscard(): void {
  if (saveGuardState.busy) return;
  saveGuardState.phase = 'prompt';
}

/** Explicit discard: skip saving and run the pending lock/close. */
export async function guardConfirmDiscard(): Promise<void> {
  const opts = current;
  if (!opts || saveGuardState.busy) return;
  current = null;
  saveGuardState.open = false;
  saveGuardState.phase = 'prompt';
  saveGuardState.busy = false;
  try {
    await opts.proceed();
  } finally {
    closing = false;
  }
}

/** Close the guard without running callbacks (tests / leaving the app). */
export function resetSaveGuardForTests(): void {
  current = null;
  closing = false;
  saveGuardState.open = false;
  saveGuardState.phase = 'prompt';
  saveGuardState.busy = false;
  saveGuardState.errorKey = '';
  saveGuardState.dirtyCount = 1;
}

/**
 * Title-bar × / window close: flush config + attempt save when dirty; if the save fails
 * open the same retry/cancel/discard dialog instead of silently closing.
 */
export async function requestProtectedClose(): Promise<void> {
  if (closing || current || saveGuardState.open) return;
  closing = true;
  pauseAutoSave();
 // freeze edits during the close pre-flight save (see lockNow).
  session.setEditorReadOnly(true);
  try {
    await flushConfigSave();
  } catch {
    /* config flush failure must not block closing */
  }

  const finish = async (): Promise<void> => {
    try {
      await flushConfigSave();
    } catch {
      /* ignore */
    }
    try {
      await bridge.window_close();
    } catch {
      /* WINDOW_ERROR: keep window open */
    } finally {
      closing = false;
      session.setEditorReadOnly(false);
      resumeAutoSave();
    }
  };

  if (!session.isDirty() && saveState.status !== 'failed') {
    await finish();
    return;
  }

  const res = await saveNow({ force: true });
  if (res.ok) {
    await finish();
    return;
  }

  openSaveGuard({
    intent: 'close',
    errorKey: res.errorKey || saveState.lastError || '保存失败，请重试',
    dirtyCount: saveState.unsavedCount || 1,
    retry: () => saveNow({ force: true }),
    proceed: async () => {
      await finish();
    },
    cancel: () => {
      closing = false;
    },
  });
}
