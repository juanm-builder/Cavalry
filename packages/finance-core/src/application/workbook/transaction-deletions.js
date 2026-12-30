// Only commands that actually removed entries may create these markers.
// Loading a file, saving on exit and receiving an iCloud copy never infer a
// deletion from a difference between snapshots. Keep IDs only, never amounts.
function deletionIds(workbook) {
  const ids = workbook?.settings?.deletedTransactionIds;
  return Array.isArray(ids) ? ids.filter((id) => typeof id === 'string' && id) : [];
}

export function recordTransactionDeletions(workbook, ids) {
  const previous = deletionIds(workbook);
  const removed = new Set(previous);
  for (const id of ids) {
    if (typeof id === 'string' && id) removed.add(id);
  }
  if (!removed.size) return workbook;
  for (const entry of workbook.transactions || []) removed.delete(entry?.id);
  const next = [...removed].sort();
  if (next.length === previous.length && next.every((id, index) => previous[index] === id)) {
    return workbook;
  }
  const settings = { ...workbook.settings };
  if (next.length) settings.deletedTransactionIds = next;
  else delete settings.deletedTransactionIds;
  return { ...workbook, settings };
}

export function unverifiedTransactionIds(base, candidate) {
  if (
    !base?.id ||
    base.id !== candidate?.id ||
    base === candidate ||
    !Array.isArray(base.transactions) ||
    !base.transactions.length
  )
    return [];
  const known = new Set(deletionIds(candidate));
  for (const entry of Array.isArray(candidate.transactions) ? candidate.transactions : [])
    known.add(entry?.id);
  return base.transactions
    .filter((entry) => entry?.id && !known.has(entry.id))
    .map((entry) => entry.id);
}

export function hasUnverifiedTransactionLoss(base, candidate) {
  return unverifiedTransactionIds(base, candidate).length > 0;
}

// Combine independent deletes even when both devices deleted their first
// entry offline. A restored, live row always clears its old marker.
export function combineTransactionDeletions(workbook, local, remote, reviewed = [], base = null) {
  return recordTransactionDeletions(workbook, [
    ...deletionIds(base),
    ...deletionIds(local),
    ...deletionIds(remote),
    ...reviewed
  ]);
}
