/** Formatting helpers for the corrupt/tmp-residual backup restore screen. */

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/**
 * UTC timestamp (ISO/RFC3339 string from the backend) → local `YYYY-MM-DD HH:mm:ss`.
 * Backup filenames are never shown in the UI (); only this local time is displayed.
 */
export function formatBackupTime(timestamp: string): string {
  const d = new Date(timestamp);
  if (Number.isNaN(d.getTime())) return timestamp;
  const y = d.getFullYear();
  const mo = pad2(d.getMonth() + 1);
  const day = pad2(d.getDate());
  const h = pad2(d.getHours());
  const mi = pad2(d.getMinutes());
  const s = pad2(d.getSeconds());
  return `${y}-${mo}-${day} ${h}:${mi}:${s}`;
}

/** Human-readable byte size (e.g. 12.3 KB / 1.2 MB). */
export function formatBackupSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
