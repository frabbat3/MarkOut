/**
 * Perf — contatori di tempo per fase della pipeline neurale.
 *
 * Serve a rispondere a una domanda sola: **dove passa il tempo**. Il costo
 * dell'OCR non è uniforme (modello, preprocess, conversione canvas→Mat,
 * padding dei batch) e senza misure si ottimizza alla cieca.
 *
 * Uso:
 *   const t0 = perfNow();
 *   … lavoro …
 *   perfAdd('ocr.rec', perfNow() - t0, nCrop);
 *
 * `n` è il numero di unità di lavoro (crop, pagine, run): il report mostra
 * ms totali, ms/unità e il conteggio, così un cambio di configurazione si
 * valuta sui numeri e non a impressione.
 *
 * Costo: `performance.now()` una volta per fase (trascurabile); le mappe
 * sono piccole e fisse. In produzione resta solo un log finale compatto.
 */

const _stats = new Map(); // name → { ms, n, calls }

/** Timestamp ad alta risoluzione (fallback: Date.now). */
export function perfNow() {
  return (typeof performance !== 'undefined' && performance.now)
    ? performance.now()
    : Date.now();
}

/**
 * Registra una misura.
 * @param {string} name — fase (es. 'yolo.run', 'ocr.rec', 'ocr.prep')
 * @param {number} ms — durata totale
 * @param {number} [n=1] — unità di lavoro coperte (crop, pagine, run…)
 */
export function perfAdd(name, ms, n = 1) {
  if (!Number.isFinite(ms) || ms < 0) return;
  let e = _stats.get(name);
  if (!e) { e = { ms: 0, n: 0, calls: 0 }; _stats.set(name, e); }
  e.ms += ms;
  e.n += (Number.isFinite(n) ? n : 1);
  e.calls += 1;
}

/** Azzera i contatori (inizio di un run). */
export function perfReset() {
  _stats.clear();
}

/**
 * Istantanea dei contatori, ordinata per tempo totale decrescente.
 * @returns {Array<{name:string, ms:number, n:number, calls:number, msPerUnit:number}>}
 */
export function perfSnapshot() {
  return [..._stats.entries()]
    .map(([name, e]) => ({
      name, ms: e.ms, n: e.n, calls: e.calls,
      msPerUnit: e.n > 0 ? e.ms / e.n : e.ms,
    }))
    .sort((a, b) => b.ms - a.ms);
}

/** Tempo totale registrato (somma delle fasi, non wall-clock). */
export function perfTotalMs() {
  let t = 0;
  for (const e of _stats.values()) t += e.ms;
  return t;
}

const fmt = v => (v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2));

/**
 * Log compatto del riepilogo in console (una riga per fase).
 * @param {string} [prefix='[PERF]']
 */
export function perfLog(prefix = '[PERF]') {
  const rows = perfSnapshot();
  if (!rows.length) return;
  console.log(`${prefix} phase summary (total ms · ms/unit · units · calls):`);
  for (const r of rows) {
    console.log(`${prefix}   ${r.name.padEnd(22)} ${fmt(r.ms).padStart(9)} ms · ` +
      `${fmt(r.msPerUnit).padStart(7)} ms/u · n=${r.n} · calls=${r.calls}`);
  }
  console.log(`${prefix}   ${'TOTAL'.padEnd(22)} ${fmt(perfTotalMs()).padStart(9)} ms`);
}

/**
 * Riepilogo testuale (per il report di debug).
 * @returns {string[]} righe, vuoto se nessuna misura
 */
export function perfReportLines() {
  const rows = perfSnapshot();
  if (!rows.length) return [];
  const L = ['Performance (fasi strumentate):'];
  for (const r of rows) {
    L.push(`  ${r.name.padEnd(22)} ${fmt(r.ms).padStart(9)} ms · ` +
      `${fmt(r.msPerUnit).padStart(7)} ms/unità · n=${r.n}`);
  }
  L.push(`  ${'TOTALE (somma fasi)'.padEnd(22)} ${fmt(perfTotalMs()).padStart(9)} ms`);
  return L;
}
