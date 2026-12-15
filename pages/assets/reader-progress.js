/**
 * Flatten a nested EPUB table of contents in document order.
 * Foliate uses `subitems`; `children` is accepted for compatible metadata.
 * Invalid nodes and repeated object references are ignored safely.
 */
export function flattenTOC(items) {
  const flattened = [];
  const visited = new WeakSet();

  const visit = entries => {
    if (!Array.isArray(entries)) return;
    for (const item of entries) {
      if (!item || typeof item !== "object" || visited.has(item)) continue;
      visited.add(item);
      flattened.push(item);
      const children = Array.isArray(item.subitems)
        ? item.subitems
        : Array.isArray(item.children)
          ? item.children
          : [];
      visit(children);
    }
  };

  visit(items);
  return flattened;
}

/**
 * Build a safe reading-position restore plan.
 * Prefer a valid CFI for reflowable EPUBs, but keep the saved spine index as
 * a fallback for image-based or changed EPUB content. Fixed-layout comics use
 * their saved section index; legacy records can recover that index from CFI.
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
  let legacyFixedLayoutIndex = null;

  // Fixed-layout records created before the section index was persisted only
  // contain a CFI. Resolve it once, but never let it override a valid index.
  if (rawCfi && typeof resolveNavigation === "function" &&
      (!isFixedLayout || index === null)) {
    try {
      const resolved = resolveNavigation(rawCfi);
      const resolvedIndex = resolved && Number.isInteger(resolved.index)
        ? resolved.index
        : null;
      const validTarget = resolvedIndex !== null &&
        resolvedIndex >= 0 && resolvedIndex < count;
      const matchesSavedIndex = index === null || resolvedIndex === index;

      if (validTarget && matchesSavedIndex) {
        if (isFixedLayout) legacyFixedLayoutIndex = resolvedIndex;
        else cfi = rawCfi;
      }
    } catch (_) {
      // A stale or malformed CFI must not prevent section-index restoration.
    }
  }

  const restoreIndex = index !== null
    ? index
    : (isFixedLayout ? legacyFixedLayoutIndex : null);

  return {
    cfi,
    index: restoreIndex,
    mode: cfi ? "cfi" : restoreIndex !== null ? "index" : "start"
  };
}
