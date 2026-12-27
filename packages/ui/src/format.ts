/** Formatting shared by every page. */

/** Bytes as a short size, AutoIndex style: 812M, 4.1K, 2.1G. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "-";
  if (bytes < 1024) return `${bytes}B`;
  const units = ["K", "M", "G", "T", "P"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)}${units[unit]}`;
}

/** An ISO timestamp as a date: 2026-10-02. */
export function formatDate(iso: string | undefined): string {
  return iso ? iso.slice(0, 10) : "-";
}

/** How long ago, in words: just now, 2 hours ago, 5 days ago. Past two months, the date. */
export function timeAgo(iso: string, now: number = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (!Number.isFinite(seconds)) return "-";
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${plural(minutes, "minute")} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${plural(hours, "hour")} ago`;
  const days = Math.round(hours / 24);
  if (days < 14) return `${plural(days, "day")} ago`;
  if (days < 60) return `${Math.round(days / 7)} weeks ago`;
  return formatDate(iso);
}

/** "3 files", "1 file". */
export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;
}
