/* Pages are kept in IndexedDB so a scan survives the tab being closed or reloaded (iOS does this often). */

const DB_NAME = 'scanatron';
const STORE = 'pages';

let dbPromise = null;

function db() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const s = req.result.createObjectStore(STORE, { keyPath: 'id' });
        s.createIndex('order', 'order');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

async function run(mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const tx = d.transaction(STORE, mode);
    const result = fn(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(result && 'result' in result ? result.result : result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Storage aborted. The device may be out of space.'));
  });
}

export function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

export const pages = {
  add: (page) => run('readwrite', (s) => s.put(page)),
  put: (page) => run('readwrite', (s) => s.put(page)),
  remove: (id) => run('readwrite', (s) => s.delete(id)),
  clear: () => run('readwrite', (s) => s.clear()),
  async all() {
    const list = await run('readonly', (s) => s.getAll());
    return list.sort((a, b) => a.order - b.order);
  },
};

/* Ask the browser not to evict stored scans under storage pressure. */
export function requestPersistence() {
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
}
