/**
 * Build a safe reading-position restore plan.
 * Prefer a valid CFI for reflowable EPUBs, but keep the saved spine index as
 * a fallback for image-based or changed EPUB content.
 */
export function createReaderRestorePlan(progress, {
  isFixedLayout = false,
  sectionCount = 0,
  resolveNavigation
} = {}) {
  const count = Math.max(0, Math.floor(Number(sectionCount) || 0));
  const rawIndex = progress && progress.index;
  const index = Number.isInteger(rawIndex) && rawIndex >= 0 && count > 0
    ? Math.min(rawIndex, count - 1)
    : null;

  const rawCfi = typeof (progress && progress.cfi) === "string"
    ? progress.cfi.trim()
    : "";
  let cfi = null;

  if (!isFixedLayout && rawCfi && typeof resolveNavigation === "function") {
    try {
      const resolved = resolveNavigation(rawCfi);
      const resolvedIndex = Number(resolved && resolved.index);
      const validTarget = Number.isInteger(resolvedIndex) &&
        resolvedIndex >= 0 && resolvedIndex < count;
      const matchesSavedIndex = index === null || resolvedIndex === index;
      if (validTarget && matchesSavedIndex) cfi = rawCfi;
    } catch (_) {
      // A stale or malformed CFI must not prevent section-index restoration.
    }
  }

  return {
    cfi,
    index,
    mode: cfi ? "cfi" : index !== null ? "index" : "start"
  };
}
