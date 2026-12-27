// IPC uses JSON, where undefined optional properties have the same meaning as absent ones.
export function equalJsonValues(left, right) {
  if (left === right) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  if (Array.isArray(left) && left.length !== right.length) return false;
  for (const key of Object.keys(left)) {
    if (!equalJsonValues(left[key], Object.hasOwn(right, key) ? right[key] : undefined))
      return false;
  }
  return Object.keys(right).every((key) => Object.hasOwn(left, key) || right[key] === undefined);
}
