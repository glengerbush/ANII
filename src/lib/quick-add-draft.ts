// A successful save owns only the draft it submitted. A delayed response
// must not remove a later draft, even after the form has remounted.
const cleanup = new Map<string, string>();
let revision = 0;

function retire(key: string, submitted: string) {
  try {
    if (sessionStorage.getItem(key) === submitted) {
      try {
        sessionStorage.removeItem(key);
      } catch {
        // If removal alone failed, leave an empty marker across reloads.
        sessionStorage.setItem(key, 'null');
      }
    }
    cleanup.delete(key);
  } catch {
    cleanup.set(key, submitted);
  }
}

export function readQuickAdd(key: string, legacy?: string) {
  try {
    for (const id of [key, legacy]) {
      if (!id) continue;
      const pending = cleanup.get(id);
      if (pending !== undefined) retire(id, pending);
      const raw = sessionStorage.getItem(id);
      if (raw === null) continue;
      // Retry only a known cleanup marker. An unreadable draft is not empty.
      if (raw === 'null') {
        retire(id, raw);
        continue;
      }
      if (raw === cleanup.get(id)) return;
      const value = JSON.parse(raw);
      if (typeof value?.title !== 'string') return;
      return { title: value.title as string, author: value.author as number | undefined };
    }
  } catch { /* Storage is optional. */ }
}

export function storeQuickAdd(key: string, legacy: string | undefined, title: string, author?: number) {
  // Receipts only live in this page. Even two identical submissions
  // in the same tab need distinct revisions.
  const raw = JSON.stringify({ title, author, revision: ++revision });
  let current: string | null = null;
  let previous: string | null = null;
  try {
    current = sessionStorage.getItem(key);
    if (legacy) previous = sessionStorage.getItem(legacy);
    if (title) {
      sessionStorage.setItem(key, raw);
      current = raw;
      cleanup.delete(key);
    }
    if (legacy && previous !== null) retire(legacy, previous);
    if (!title && current !== null) retire(key, current);
  } catch { /* A failed overwrite leaves the previous durable draft to retire on success. */ }
  return () => {
    if (legacy && previous !== null) retire(legacy, previous);
    if (current !== null) retire(key, current);
  };
}
