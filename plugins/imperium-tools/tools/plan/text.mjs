// Text that other people wrote (pull request titles, branch names, tool messages) made safe to print on one line.

/** Control, format and line-separator characters become spaces; the result is trimmed and cut to `max` characters. */
export function clean(text, max = 120) {
  const line = String(text ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  const letters = [...line];
  return letters.length > max ? `${letters.slice(0, max - 3).join('')}...` : line;
}

/** How long ago a time was, in the largest useful unit. */
export function age(from, now) {
  const minutes = Math.max(0, Math.round((now.getTime() - Date.parse(from)) / 60000));
  if (Number.isNaN(minutes)) return 'an unknown time ago';
  if (minutes < 1) return 'just now';
  if (minutes < 120) return `${minutes} min ago`;
  return minutes < 2880 ? `${Math.round(minutes / 60)} h ago` : `${Math.round(minutes / 1440)} days ago`;
}
