// ─── Poll links ───

/**
 * The link participants open to answer a poll. Anything meant for other people
 * uses this, never window.location.href: that can still hold an organizer code.
 */
export function pollShareUrl(pollId: string): string {
  return `${window.location.origin}${window.location.pathname}?poll=${encodeURIComponent(pollId)}`;
}
