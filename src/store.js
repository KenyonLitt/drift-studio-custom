// Local library. The table only stores numeric pattern slots, so names,
// thumbnails and geometry live here on the phone (exactly how the native
// client did it, just in IndexedDB instead of a TSV).

const DB_NAME = 'drift-studio';
const DB_VERSION = 1;
const SETTINGS_KEY = 'drift-studio-settings';

export const DEFAULT_SETTINGS = {
  rotationDeg: 60,
  reverseWinding: true,
  maxPoints: 24000,
  perimeterSmoothing: true,
  previewMode: 'sand',
  namePrefix: '',
  lastSpeed: 100,
  lastBrightness: 60,
};

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') return reject(new Error('no IndexedDB'));
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('patterns')) {
        db.createObjectStore('patterns', { keyPath: 'slot' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('could not open local library'));
  });
  return dbPromise;
}

function tx(storeName, mode, fn) {
  return openDb().then(db => new Promise((resolve, reject) => {
    const t = db.transaction(storeName, mode);
    const store = t.objectStore(storeName);
    let result;
    try { result = fn(store); } catch (e) { reject(e); return; }
    t.oncomplete = () => resolve(result && result.result !== undefined ? result.result : result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}

export async function putPattern(entry) {
  const record = {
    slot: entry.slot,
    name: entry.name || `Pattern ${entry.slot}`,
    thumb: entry.thumb || null,
    pointCount: entry.pointCount || 0,
    packetCount: entry.packetCount || 0,
    source: entry.source || 'unknown',
    sourceName: entry.sourceName || '',
    updated: Date.now(),
    // Int32Array pairs keep large patterns compact in storage.
    geometry: entry.geometry || null,
    settings: entry.settings || null,
    verified: entry.verified ?? null,
  };
  await tx('patterns', 'readwrite', s => s.put(record));
  return record;
}

export async function getPattern(slot) {
  return tx('patterns', 'readonly', s => s.get(Number(slot)));
}

export async function allPatterns() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const out = [];
    const t = db.transaction('patterns', 'readonly');
    const cur = t.objectStore('patterns').openCursor();
    cur.onsuccess = () => {
      const c = cur.result;
      if (!c) { resolve(out.sort((a, b) => a.slot - b.slot)); return; }
      out.push(c.value);
      c.continue();
    };
    cur.onerror = () => reject(cur.error);
  });
}

export async function deletePatternRecord(slot) {
  await tx('patterns', 'readwrite', s => s.delete(Number(slot)));
}

export async function renamePattern(slot, name) {
  const existing = await getPattern(slot);
  if (!existing) return putPattern({ slot: Number(slot), name });
  existing.name = name;
  existing.updated = Date.now();
  await tx('patterns', 'readwrite', s => s.put(existing));
  return existing;
}

export function packGeometry(points) {
  const a = new Int32Array(points.length * 2);
  for (let i = 0; i < points.length; i++) { a[i * 2] = points[i][0]; a[i * 2 + 1] = points[i][1]; }
  return a;
}

export function unpackGeometry(arr) {
  if (!arr) return null;
  const a = arr instanceof Int32Array ? arr : new Int32Array(arr);
  const out = new Array(a.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = [a[i * 2], a[i * 2 + 1]];
  return out;
}

// Settings are small; localStorage is fine and survives without IndexedDB.
export function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
  } catch { return { ...DEFAULT_SETTINGS }; }
}

export function saveSettings(settings) {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch {}
}

export async function exportLibrary() {
  const patterns = await allPatterns();
  return {
    format: 'drift-studio-library',
    version: 1,
    exported: new Date().toISOString(),
    settings: loadSettings(),
    patterns: patterns.map(p => ({
      slot: p.slot, name: p.name, source: p.source, sourceName: p.sourceName,
      pointCount: p.pointCount, packetCount: p.packetCount, verified: p.verified,
      settings: p.settings,
      geometry: p.geometry ? Array.from(p.geometry) : null,
    })),
  };
}

export async function importLibrary(data, { merge = true } = {}) {
  if (!data || data.format !== 'drift-studio-library') throw new Error('not a Drift Studio library file');
  if (!merge) {
    const existing = await allPatterns();
    for (const p of existing) await deletePatternRecord(p.slot);
  }
  let count = 0;
  for (const p of data.patterns || []) {
    await putPattern({
      ...p,
      geometry: p.geometry ? new Int32Array(p.geometry) : null,
    });
    count++;
  }
  if (data.settings) saveSettings({ ...loadSettings(), ...data.settings });
  return count;
}

// Lowest unused slot, so uploads fill gaps rather than climbing forever.
export function nextFreeSlot(tableIds = [], localRecords = [], { min = 1, max = 600 } = {}) {
  const used = new Set([...tableIds, ...localRecords.map(r => r.slot)]);
  for (let i = min; i <= max; i++) if (!used.has(i)) return i;
  return null;
}
