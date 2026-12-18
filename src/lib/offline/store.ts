import type { Replica } from './plan';

export const randomId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) => n.toString(16).padStart(2, '0')).join('');

function database(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('anii-plan', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('replica');
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(Error('Close other ANII tabs to finish updating.'));
    request.onsuccess = () => resolve(request.result);
  });
}
// A single atomic envelope keeps the base, cursor, actor and ordered outbox
// consistent even across a tab crash. Network I/O never holds this transaction.
export async function transaction<T>(
  apply: (s: Replica | undefined) => { state: Replica | undefined; result: T },
  write = true,
): Promise<T> {
  const db = await database();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction('replica', write ? 'readwrite' : 'readonly');
    const store = tx.objectStore('replica'),
      request = store.get('current');
    let result: T;
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(tx.error ?? Error('Device storage failed. Free up space and try again.'));
    request.onsuccess = () => {
      try {
        const output = apply(request.result);
        result = output.result;
        if (write) {
          if (output.state) store.put(output.state, 'current');
          else store.delete('current');
        }
      } catch (e) {
        tx.abort();
        reject(e);
      }
    };
    db.close();
  });
}
export const read = () => transaction((state) => ({ state, result: state }), false);
