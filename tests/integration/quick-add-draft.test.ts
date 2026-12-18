import { afterEach, expect, test, vi } from 'vitest';
import { readQuickAdd, storeQuickAdd } from '$lib/quick-add-draft';

afterEach(() => vi.unstubAllGlobals());

function session() {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: vi.fn((key: string, value: string) => { values.set(key, value); }),
    removeItem: vi.fn((key: string) => { values.delete(key); }),
  };
  vi.stubGlobal('sessionStorage', storage);
  return storage;
}

function unavailable(): never { throw Error('Storage unavailable'); }

test.each(['Plant', 'Water'])('a late confirmation keeps a newer draft titled %s', title => {
  session();
  const acknowledge = storeQuickAdd('garden', undefined, 'Plant', 1);
  storeQuickAdd('garden', undefined, title, 1);
  acknowledge();
  expect(readQuickAdd('garden')).toEqual({ title, author: 1 });
});

test('a confirmed save retires the previous durable text after a failed overwrite', () => {
  const storage = session();
  storeQuickAdd('garden', undefined, 'Plant', 1);
  storage.setItem.mockImplementationOnce(unavailable);
  const acknowledge = storeQuickAdd('garden', undefined, 'Plant garlic', 1);
  expect(readQuickAdd('garden')?.title).toBe('Plant');
  acknowledge();
  expect(readQuickAdd('garden')).toBeUndefined();
});

test('cleanup alone retries after storage returns on remount', () => {
  const storage = session();
  const acknowledge = storeQuickAdd('garden', undefined, 'Plant', 1);
  storage.removeItem.mockImplementationOnce(unavailable);
  storage.setItem.mockImplementationOnce(unavailable);
  acknowledge();
  expect(readQuickAdd('garden')).toBeUndefined();
  expect(storage.getItem('garden')).toBeNull();
});
