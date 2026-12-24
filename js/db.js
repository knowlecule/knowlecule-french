'use strict';

/**
 * Local File Database (progress.json)
 * - Always mirrors to localStorage for instant zero-friction persistence.
 * - On Chromium browsers (Chrome / Edge / Arc), links directly to a real
 *   progress.json file in the user's folder via the File System Access API,
 *   auto-saving every change and remembering the file handle in IndexedDB.
 * - On Safari / Firefox / mobile, falls back cleanly to Export / Import JSON.
 */
(function () {
  const LS_KEY = 'fr-swiss-db-v1';
  const LEGACY_KNOWN_KEY = 'fr-swiss-known-v1';
  const LEGACY_U2L5_KEY = 'trouvez-objet-known-v1';
  const LEGACY_ZH_KEY = 'fr-swiss-zh-v1';

  const IDB_NAME = 'fr-swiss-handles';
  const IDB_STORE = 'handles';
  const HANDLE_KEY = 'progress-file';

  const supportsFS = typeof window.showOpenFilePicker === 'function' && typeof window.showSaveFilePicker === 'function';

  let fileHandle = null;
  let handleConnected = false; // true once readwrite permission is granted in this session
  let listeners = [];

  function defaultData() {
    return {
      version: 1,
      updatedAt: new Date().toISOString(),
      preferences: {
        showZh: false,
        audioRate: 0.85
      },
      mastered: [],
      quizHistory: []
    };
  }

  function normalizeData(raw) {
    const base = defaultData();
    if (!raw || typeof raw !== 'object') return base;
    if (raw.updatedAt) base.updatedAt = String(raw.updatedAt);
    if (raw.preferences && typeof raw.preferences === 'object') {
      base.preferences.showZh = Boolean(raw.preferences.showZh);
      if (typeof raw.preferences.audioRate === 'number' && raw.preferences.audioRate >= 0.5 && raw.preferences.audioRate <= 1.5) {
        base.preferences.audioRate = raw.preferences.audioRate;
      }
    }
    if (Array.isArray(raw.mastered)) {
      base.mastered = [...new Set(raw.mastered.filter(x => typeof x === 'string'))];
    }
    if (Array.isArray(raw.quizHistory)) {
      base.quizHistory = raw.quizHistory.slice(-200);
    }
    return base;
  }

  function loadFromLocalStorage() {
    try {
      const existing = localStorage.getItem(LS_KEY);
      if (existing) return normalizeData(JSON.parse(existing));
    } catch (e) {}

    // Migrate previous localStorage keys seamlessly
    const data = defaultData();
    const set = new Set();
    try {
      const k1 = JSON.parse(localStorage.getItem(LEGACY_KNOWN_KEY) || '[]');
      for (const id of k1) set.add(id);
      const k2 = JSON.parse(localStorage.getItem(LEGACY_U2L5_KEY) || '[]');
      for (const id of k2) set.add('u2-l5:' + id);
      data.preferences.showZh = localStorage.getItem(LEGACY_ZH_KEY) === '1';
    } catch (e) {}
    data.mastered = [...set];
    return data;
  }

  function saveToLocalStorage(data) {
    try {
      localStorage.setItem(LS_KEY, JSON.stringify(data));
    } catch (e) {}
  }

  // IndexedDB helpers to remember the linked file handle across refreshes
  function openIDB() {
    return new Promise((resolve, reject) => {
      if (!window.indexedDB) return resolve(null);
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(IDB_STORE)) {
          req.result.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function saveHandleToIDB(handle) {
    try {
      const db = await openIDB();
      if (!db) return;
      const tx = db.transaction(IDB_STORE, 'readwrite');
      if (handle) tx.objectStore(IDB_STORE).put(handle, HANDLE_KEY);
      else tx.objectStore(IDB_STORE).delete(HANDLE_KEY);
    } catch (e) {}
  }

  async function loadHandleFromIDB() {
    try {
      const db = await openIDB();
      if (!db) return null;
      return await new Promise(resolve => {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const req = tx.objectStore(IDB_STORE).get(HANDLE_KEY);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      });
    } catch (e) {
      return null;
    }
  }

  let state = loadFromLocalStorage();

  function notify() {
    for (const fn of listeners) fn();
  }

  function mergeData(localData, fileData) {
    const merged = normalizeData(fileData);
    // Union mastered items so neither browser nor file loses progress
    const union = new Set([...localData.mastered, ...merged.mastered]);
    merged.mastered = [...union];
    // Keep whichever preferences were updated more recently
    if (localData.updatedAt > merged.updatedAt) {
      merged.preferences = { ...localData.preferences };
    }
    // Merge quizHistory deduplicated by timestamp+lesson
    const seen = new Set();
    const combined = [...merged.quizHistory, ...localData.quizHistory].filter(item => {
      const sig = `${item.at}|${item.lesson}|${item.score}`;
      if (seen.has(sig)) return false;
      seen.add(sig);
      return true;
    });
    combined.sort((a, b) => String(a.at).localeCompare(String(b.at)));
    merged.quizHistory = combined.slice(-200);
    merged.updatedAt = new Date().toISOString();
    return merged;
  }

  async function writeToFile() {
    if (!fileHandle || !handleConnected) return false;
    try {
      const writable = await fileHandle.createWritable();
      await writable.write(JSON.stringify(state, null, 2) + '\n');
      await writable.close();
      return true;
    } catch (e) {
      handleConnected = false;
      notify();
      return false;
    }
  }

  async function readAndMergeFromHandle(handle) {
    const file = await handle.getFile();
    const text = await file.text();
    if (text.trim()) {
      const parsed = JSON.parse(text);
      state = mergeData(state, parsed);
    } else {
      state.updatedAt = new Date().toISOString();
    }
    saveToLocalStorage(state);
    await writeToFile();
  }

  const LocalDB = {
    supportsFS,

    onChange(fn) {
      listeners.push(fn);
    },

    getState() {
      return state;
    },

    getStatus() {
      if (!supportsFS) return { mode: 'fallback', name: null, connected: false };
      if (!fileHandle) return { mode: 'unlinked', name: null, connected: false };
      return {
        mode: handleConnected ? 'linked' : 'reconnect',
        name: fileHandle.name,
        connected: handleConnected
      };
    },

    async init() {
      if (!supportsFS) return;
      const saved = await loadHandleFromIDB();
      if (!saved) return;
      fileHandle = saved;
      try {
        const perm = await fileHandle.queryPermission({ mode: 'readwrite' });
        if (perm === 'granted') {
          handleConnected = true;
          await readAndMergeFromHandle(fileHandle);
        }
      } catch (e) {
        handleConnected = false;
      }
      notify();
    },

    commit() {
      state.updatedAt = new Date().toISOString();
      saveToLocalStorage(state);
      if (fileHandle && handleConnected) {
        writeToFile();
      }
    },

    async linkExisting() {
      if (!supportsFS) return false;
      try {
        const [handle] = await window.showOpenFilePicker({
          multiple: false,
          types: [{ description: 'JSON Database', accept: { 'application/json': ['.json'] } }]
        });
        const perm = await handle.requestPermission({ mode: 'readwrite' });
        if (perm !== 'granted') return false;
        fileHandle = handle;
        handleConnected = true;
        await saveHandleToIDB(handle);
        await readAndMergeFromHandle(handle);
        notify();
        return true;
      } catch (e) {
        return false;
      }
    },

    async createNew() {
      if (!supportsFS) {
        this.exportFile();
        return true;
      }
      try {
        const handle = await window.showSaveFilePicker({
          suggestedName: 'progress.json',
          types: [{ description: 'JSON Database', accept: { 'application/json': ['.json'] } }]
        });
        fileHandle = handle;
        handleConnected = true;
        await saveHandleToIDB(handle);
        state.updatedAt = new Date().toISOString();
        saveToLocalStorage(state);
        await writeToFile();
        notify();
        return true;
      } catch (e) {
        return false;
      }
    },

    async reconnect() {
      if (!fileHandle) return this.linkExisting();
      try {
        const perm = await fileHandle.requestPermission({ mode: 'readwrite' });
        if (perm !== 'granted') return false;
        handleConnected = true;
        await readAndMergeFromHandle(fileHandle);
        notify();
        return true;
      } catch (e) {
        return false;
      }
    },

    async unlink() {
      fileHandle = null;
      handleConnected = false;
      await saveHandleToIDB(null);
      notify();
    },

    exportFile() {
      const blob = new Blob([JSON.stringify(state, null, 2) + '\n'], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'progress.json';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    },

    importFile() {
      return new Promise(resolve => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.json,application/json';
        input.onchange = async () => {
          const file = input.files && input.files[0];
          if (!file) return resolve(false);
          try {
            const parsed = JSON.parse(await file.text());
            state = mergeData(state, parsed);
            saveToLocalStorage(state);
            notify();
            resolve(true);
          } catch (e) {
            alert('Invalid JSON file.');
            resolve(false);
          }
        };
        input.click();
      });
    }
  };

  window.LocalDB = LocalDB;
})();
