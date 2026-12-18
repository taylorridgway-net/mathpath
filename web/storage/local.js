// Saving to the browser's own storage, so a closed tab or a sleeping
// Chromebook doesn't lose work. Every call is wrapped: storage can be blocked
// (private windows, school policies), and the app must keep working without it.

// Keep this tab usable if storage fills up or a managed browser blocks it.
// Preserve serialized snapshots so later edits cannot mutate a saved attempt.
const temporary = new Map();
export const isTemporary = (key) => temporary.has(key);

export function loadLocal(key) {
  try {
    const text = temporary.get(key) ?? window.localStorage.getItem(key);
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

export function saveLocal(key, value) {
  let text;
  try {
    text = JSON.stringify(value);
    window.localStorage.setItem(key, text);
    temporary.delete(key);
    return true;
  } catch {
    if (text !== undefined) temporary.set(key, text);
    return false;
  }
}

export function removeLocal(key) {
  temporary.delete(key);
  try {
    window.localStorage.removeItem(key);
  } catch {
    temporary.set(key, 'null');
  }
}
