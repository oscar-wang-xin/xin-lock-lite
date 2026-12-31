/**
 * one-shot non-blocking notice when Argon2id calibration fell back (`kdf.inRange === false`).
 * `true` / `null` / missing kdf (e.g. unlock responses) never prompt.
 */
import type { KdfInfo } from '../../bridge.ts';
import { t } from '../../i18n/index.ts';
import { showToast } from '../ui/toast.ts';

export const KDF_FALLBACK_NOTICE = '加密参数已回退到兜底值，不影响加密强度';

export function notifyKdfFallback(kdf: KdfInfo | null | undefined): boolean {
  if (!kdf || kdf.inRange !== false) return false;
  showToast(t(KDF_FALLBACK_NOTICE));
  return true;
}
