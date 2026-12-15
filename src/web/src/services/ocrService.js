/**
 * OCR Service — inizializzazione e riconoscimento PaddleOCR.js.
 *
 * Gestisce la sessione PaddleOCR e l'inferenza batch.
 * I crop arrivano già ritagliati dal modello YOLO custom,
 * quindi il detection model interno di PaddleOCR.js trova
 * solo 1 box per crop (la riga di testo).
 *
 * I modelli OCR sono self-hostati su GitHub Pages per evitare
 * la latenza del CDN cinese (paddle-model-ecology.bj.bcebos.com).
 *
 * ─── Come è organizzata l'inferenza rec (la fase che costa) ───
 * Il rec model emette [batch, largh./8, classi] float: ~9 MB per crop
 * largo, che il runtime scarica dal device (o alloca nell'heap WASM) e che
 * il decoder CTC deve poi scorrere in JS. Il costo totale dipende quindi
 * da Σ n·maxW (padding di gruppo) più che dal numero di run. I canvas
 * vengono perciò:
 *   1. deduplicati — i canvas di RIGA sono condivisi tra i frammenti dello
 *      stesso item e il risultato è in cache per l'intero run (WeakMap);
 *   2. raggruppati per fasce di larghezza entro un budget di memoria
 *      (domain/ocr/recBatching.js) → −25% di Σ n·maxW misurato, e picco
 *      di memoria per run dimezzato;
 *   3. convertiti in Mat senza il giro createImageBitmap → canvas →
 *      getImageData del runtime (una sola getImageData + matFromImageData);
 *   4. eseguiti con yield "a budget" (~100 ms di lavoro per volta) invece
 *      di un rAF per chunk: i rAF costavano un frame intero (16-30 ms) ogni
 *      4 canvas, cioè secondi di pura attesa su un PDF denso.
 */
import {
  PADDLEOCR_LANG,
  PADDLEOCR_VERSION,
  OCR_BATCH_SIZE,
  OCR_DET_BATCH_SIZE,
  OCR_REC_BATCH_SIZE,
  OCR_MAX_BATCH_SIZE,
  REC_GROUP_MAX_ITEMS,
  REC_GROUP_MAX_RATIO,
  REC_GROUP_MAX_PX,
  REC_ROW_ASSIST,
  REC_ROW_ASSIST_SCORE_MIN,
} from '../config/pipeline.js';
import { IS_MOBILE, DEVICE_MEMORY_GB, shouldTryWebgpu } from '../config/device.js';
import { setSessionInfo } from '../app/state.js';
import { trackCanvasReleased } from '../app/diagnostics.js';
import { perfAdd, perfNow } from '../app/perf.js';
import { recInputWidth, planRecGroups, scatterRecResults, groupCost } from '../domain/ocr/recBatching.js';
import { getOrtWasmBase } from '../config/ortPaths.js';

let _paddleOCR = null;
let _paddleOCRPromise = null;
let _currentLang = null;

/**
 * Risultati rec per canvas di RIGA, condivisi per l'intero run.
 * I frammenti della stessa riga condividono lo stesso canvas: senza cache
 * una riga a cavallo di due batch verrebbe riconosciuta due volte (e, dopo
 * il rilascio del canvas, la seconda volta sarebbe invalida).
 * WeakMap: la voce muore con il canvas, nessun reset manuale tra i run.
 * @type {WeakMap<HTMLCanvasElement, {items: Array<{text:string, score:number}>}>}
 */
const _rowResults = new WeakMap();

/**
 * Canvas di riga preparati per l'OCR (color-comp/upscale/pad, senza split).
 * @type {WeakMap<HTMLCanvasElement, HTMLCanvasElement|null>}
 */
const _rowPrepared = new WeakMap();

/** Statistiche dell'ultimo run (log finale + report di debug). */
const _recStats = { crops: 0, groups: 0, paddedPx: 0, idealPx: 0, rows: 0, rowsSkipped: 0 };

/** Ultime statistiche del recognition (usate dal report di debug). */
export function getRecStats() {
  return { ..._recStats };
}

/** Budget di lavoro tra due yield al browser (ms). */
const UI_YIELD_BUDGET_MS = 100;
/** Intervallo massimo tra due yield "pesanti" (rAF: repaint garantito). */
const UI_FORCE_FRAME_MS = 400;

/**
 * URL dei modelli PP-OCRv6 self-hostati (serviti da GitHub Pages).
 * I file .tar vengono scaricati una volta e inclusi nel build.
 *
 * Il path viene calcolato dinamicamente a partire dalla URL corrente
 * per funzionare sia in sviluppo (localhost:8080) che su GitHub Pages
 * (https://frabbat3.github.io/MarkOut/).
 * GitHub Pages aggiunge sempre il trailing slash, quindi il calcolo è
 * affidabile: la directory corrente è tutto prima dell'ultimo '/'.
 */
function getModelUrl(filename) {
  // Query string e hash esclusi: un '/' dentro i parametri (es.
  // ?redirect=/x) avrebbe fatto calcolare male la directory di base
  // (lastIndexOf prendeva quello sbagliato → modelli non trovati).
  const path = window.location.href.split('#')[0].split('?')[0];
  const dir = path.endsWith('/') ? path : path.substring(0, path.lastIndexOf('/') + 1);
  return dir + 'models/' + filename;
}
const MODEL_DET = getModelUrl('PP-OCRv6_small_det_onnx_infer.tar');
const MODEL_REC = getModelUrl('PP-OCRv6_small_rec_onnx_infer.tar');

/**
 * Serializza `ort.InferenceSession.create` sul modulo onnxruntime-web usato
 * da PaddleOCR.js. PaddleOCR crea detModel e recModel in Promise.all: con
 * ONNX Runtime >= 1.31 la creazione WebGPU concorrente di due sessioni urta
 * il guard interno "another WebGPU EP inference session is being created"
 * (o corrompe lo stato GPU). Le sessioni vengono create una volta sola,
 * quindi serializzare non ha costo percepibile.
 */
let _ortCreatePatched = false;
async function serializeOrtSessionCreate() {
  if (_ortCreatePatched) return;
  try {
    const ort = await import('onnxruntime-web');
    const IS = ort?.InferenceSession;
    if (!IS || typeof IS.create !== 'function') return;
    if (IS.__markoutCreateSerialized) { _ortCreatePatched = true; return; }
    const origCreate = IS.create.bind(IS);
    let chain = Promise.resolve();
    IS.create = (...args) => {
      const run = chain.then(() => origCreate(...args));
      chain = run.catch(() => {});
      return run;
    };
    Object.defineProperty(IS, '__markoutCreateSerialized', { value: true });
    _ortCreatePatched = true;
  } catch (e) {
    console.warn('[OCR] Failed to serialize ORT session creation:', e?.message || e);
  }
}

/**
 * Inizializza PaddleOCR.js con la lingua specificata (singleton).
 * Se la lingua cambia rispetto all'inizializzazione precedente,
 * la sessione viene ricreata.
 *
 * @param {string} [lang] — codice lingua (default: PADDLEOCR_LANG)
 * @returns {Promise<Object>}
 */
export async function initPaddleOCR(lang) {
  const targetLang = lang || PADDLEOCR_LANG;

  // Se già inizializzato con la stessa lingua, ritorna il cached
  if (_paddleOCR && _currentLang === targetLang) return _paddleOCR;

  // Se già inizializzato con lingua diversa, resetta
  if (_paddleOCR && _currentLang !== targetLang) {
    console.log(`[OCR] Language changed: ${_currentLang} → ${targetLang}, recreating session`);
    // Rilascia la vecchia sessione prima di crearne una nuova
    try { await _paddleOCR.dispose(); } catch (e) { console.warn('[OCR] Dispose old session:', e.message); }
    _paddleOCR = null;
    _paddleOCRPromise = null;
  }

  if (_paddleOCRPromise) return _paddleOCRPromise;

  _paddleOCRPromise = (async () => {
    console.log(`[OCR] Initializing (${targetLang})…`);
    try {
      // @paddleocr/paddleocr-js (pesante) caricato SOLO al primo upload,
      // non all'avvio: bundle iniziale leggero (Performance / Lighthouse).
      const { PaddleOCR } = await import('@paddleocr/paddleocr-js');

      // Politica GPU centralizzata in config/device.js:
      //  - Desktop: WebGPU se RAM > 4GB e non disattivato dall'utente
      //    (selettore UI).
      //  - Mobile: SEMPRE WASM (stabile, heap gestibile).
      // Su GitHub Pages non c'è Cross-Origin-Isolated → niente multi-thread.
      const useWebgpu = shouldTryWebgpu();
      const numThreads = 1;

      // I modelli sono serviti dallo stesso origin (GitHub Pages),
      // così il download è veloce e senza latenza CDN cinese.
      // PaddleOCR.js scarica i .tar, li estrae e carica i .onnx.
      await serializeOrtSessionCreate();
      const createOcr = (backend, threads) => PaddleOCR.create({
        lang: targetLang,
        ocrVersion: PADDLEOCR_VERSION,
        batch_size: OCR_BATCH_SIZE,
        text_detection_batch_size: OCR_DET_BATCH_SIZE,
        text_recognition_batch_size: OCR_REC_BATCH_SIZE,
        // Modelli self-hostati invece del CDN cinese
        textDetectionModelName: 'PP-OCRv6_small_det',
        textDetectionModelDir: { url: MODEL_DET },
        textRecognitionModelName: 'PP-OCRv6_small_rec',
        textRecognitionModelDir: { url: MODEL_REC },
        ortOptions: {
          backend, numThreads: threads,
          wasmPaths: getOrtWasmBase(),  // una sola copia WASM in root (no CDN)
        },
      });

      const tInit = perfNow();
      let ocr;
      try {
        ocr = await createOcr(useWebgpu ? 'webgpu' : 'wasm', numThreads);
      } catch (err) {
        if (useWebgpu) {
          // navigator.gpu può esistere anche senza adapter reale
          // (VM, GPU process disabilitato, headless): ripiega su WASM.
          console.warn('[OCR] WebGPU unavailable, retrying with WASM');
          ocr = await createOcr('wasm', numThreads);
        } else {
          throw err;
        }
      }
      perfAdd('ocr.loadModels', perfNow() - tInit);
      _paddleOCR = ocr;
      _currentLang = targetLang;

      // NOTA: il detection model NON viene rilasciato perché serve
      // a GapTree per la divisione in blocchi e l'ordinamento layout.
      // Vedi createApp.js → processPDF: la detection viene eseguita
      // durante l'inferenza YOLO per alimentare GapTree.
      // La recognition invece usa solo recModel (no detection re-run).

      const info = ocr.getInitializationSummary();
      const backendTag = info.backend === 'webgpu' ? '🚀 WebGPU' : '♻️ WASM';
      setSessionInfo({ ocrProvider: info.backend, ocrLang: targetLang });
      console.log(`[OCR] Ready (${backendTag}, rec: ${info.recProvider || 'wasm'})`);
      return ocr;
    } catch (err) {
      _paddleOCRPromise = null;
      console.error('[OCR] Initialization error:', err, err && err.stack ? '\n' + err.stack : '');
      return null;
    }
  })();
  return _paddleOCRPromise;
}

/**
 * Determina la dimensione del batch OCR in base al profilo dispositivo
 * (config/device.js): i dispositivi mobili usano batch più piccoli per
 * tenere il picco di memoria GPU/WASM il più basso possibile.
 * @returns {number}
 */
function getDynamicBatchSize() {
  const mem = DEVICE_MEMORY_GB; // GB, fallback per piattaforma
  // Mobile: cap più severo (picco minimale per la GPU condivisa)
  if (IS_MOBILE) {
    if (mem <= 2) return 8;
    if (mem <= 4) return 16;
    return OCR_MAX_BATCH_SIZE; // 24
  }
  if (mem <= 1) return 8;
  if (mem <= 2) return 16;
  if (mem <= 4) return 32;
  return OCR_MAX_BATCH_SIZE; // 48
}

/* ─── Conversione canvas → Mat ─── */

/**
 * Converte un canvas in una cv.Mat RGBA per il recognition.
 *
 * Fa esattamente quello che fa cv.imread(canvas) dentro paddleocr-js
 * (getImageData → matFromImageData), ma senza il giro
 * createImageBitmap → canvas temporaneo → getImageData che il runtime
 * esegue nel suo sourceToMat: per ogni crop si risparmiano una bitmap,
 * un canvas e una seconda lettura dei pixel.
 *
 * @param {Object} cv — modulo OpenCV.js di PaddleOCR
 * @param {HTMLCanvasElement} canvas
 * @returns {{mat: Object, dispose: Function}|Promise<{mat: Object, dispose: Function}>}
 */
function canvasToMat(cv, canvas, imageData = null) {
  // Se la preparazione ha già prodotto l'ImageData (nessuna modifica
  // geometrica), riusiamola evitando una seconda getImageData.
  const imgData = imageData || canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
  if (typeof cv.matFromImageData === 'function') {
    const mat = cv.matFromImageData(imgData);
    return { mat, dispose: () => mat.delete() };
  }
  // Fallback (matFromImageData assente): percorso del runtime, identico
  // nel risultato ma più lento.
  const src = _paddleOCR?.sourceToMat ? _paddleOCR.sourceToMat(cv, canvas) : null;
  if (!src) throw new Error('canvasToMat: nessun adapter disponibile');
  return Promise.resolve(src).then(s => ({
    mat: s.mat,
    dispose: () => { try { s.dispose(); } catch { /* noop */ } },
  }));
}

/**
 * Cede il thread al browser.
 *
 * Lo yield "leggero" è un macrotask (setTimeout 0): il browser può
 * ridipingere la UI senza attendere il frame successivo, come faceva il
 * rAF+setTimeout precedente che costava 16-30 ms per chunk. Ogni
 * UI_FORCE_FRAME_MS si forza comunque un rAF, così la progress bar
 * avanza anche con task molto lunghi.
 *
 * @param {number} [msSinceFrame=0] — ms dall'ultimo yield con rAF
 * @returns {Promise<boolean>} true se è stato forzato un frame (rAF)
 */
function yieldToBrowser(msSinceFrame = 0) {
  const forced = msSinceFrame > UI_FORCE_FRAME_MS;
  return new Promise(resolve => {
    if (forced) requestAnimationFrame(() => setTimeout(() => resolve(true), 0));
    else setTimeout(() => resolve(false), 0);
  });
}

/**
 * Normalizza l'output di `recModel.predict` (paddleocr-js restituisce
 * `[{ text, score }]` per input) nel formato interno `{ items: [...] }`.
 * Se il risultato è già nel formato `{ items }` lo lascia passare.
 * @param {Array} raw
 * @returns {Array<{items: Array<{text: string, score: number}>}>}
 */
export function normalizeRecResults(raw) {
  const arr = Array.isArray(raw) ? raw : [];
  return arr.map(r => {
    if (r && Array.isArray(r.items)) return r;
    if (r && typeof r.text === 'string' && r.text) {
      return { items: [{ text: r.text, score: Number.isFinite(r.score) ? r.score : 0 }] };
    }
    return { items: [] };
  });
}

/**
 * Riconosce una lista di canvas raggruppandoli per larghezza di input.
 *
 * Il costo del rec model è ~proporzionale alla larghezza dell'input e al
 * padding di gruppo: i gruppi sono costruiti da planRecGroups (fasce di
 * larghezza entro un budget n·maxW) e i risultati sono restituiti
 * nell'ordine di ingresso, indipendentemente dai raggruppamenti.
 *
 * @param {HTMLCanvasElement[]} canvases
 * @param {Array<ImageData|null>|null} [imageDatas] — ImageData già pronte (opzionale, parallele a canvases)
 * @returns {Promise<Array<{items: Array<{text:string, score:number}>}>>}
 */
async function recognizeCanvases(canvases, imageDatas = null) {
  const results = new Array(canvases.length);
  if (!canvases.length || !_paddleOCR?.recModel || !_paddleOCR.cv) {
    for (let i = 0; i < canvases.length; i++) results[i] = { items: [] };
    return results;
  }

  const cv = _paddleOCR.cv;
  const recModel = _paddleOCR.recModel;

  // 1. Larghezza di input del modello per ogni canvas (stessa formula del
  //    runtime: serve a raggruppare per fasce).
  const widths = new Array(canvases.length);
  for (let i = 0; i < canvases.length; i++) {
    widths[i] = recInputWidth(canvases[i].width, canvases[i].height);
  }

  // 2. Gruppi per larghezza (domain/ocr/recBatching.js) + diagnostica del
  //    padding: Σ n·maxW (lavoro reale) contro Σ larghezze (ideale).
  const groups = planRecGroups(widths, {
    maxItems: REC_GROUP_MAX_ITEMS,
    maxRatio: REC_GROUP_MAX_RATIO,
    maxPx: REC_GROUP_MAX_PX,
  });
  let paddedPx = 0;
  let idealPx = 0;
  for (const g of groups) {
    paddedPx += groupCost(g.map(i => widths[i]));
    for (const i of g) idealPx += widths[i];
  }
  _recStats.groups += groups.length;
  _recStats.paddedPx += paddedPx;
  _recStats.idealPx += idealPx;
  _recStats.crops += canvases.length;

  const groupResults = [];
  let msSinceYield = 0;
  let msSinceFrame = 0;

  for (let gi = 0; gi < groups.length; gi++) {
    const group = groups[gi];
    const tGroup = perfNow();

    // Canvas → Mat (una getImageData per canvas)
    const mats = await Promise.all(group.map(idx => canvasToMat(cv, canvases[idx], imageDatas ? imageDatas[idx] : null)));
    const tRec = perfNow();
    perfAdd('ocr.canvas2mat', tRec - tGroup, group.length);

    try {
      // predict = preprocess (resize a h=48 + normalizza + pack del batch)
      // + session.run + decode CTC del runtime.
      // L'output del runtime è [{ text, score }] per input: va normalizzato
      // in { items: [...] } (contratto di textStitching/mapOcrResults).
      const raw = await recModel.predict(cv, mats.map(m => m.mat));
      groupResults[gi] = normalizeRecResults(raw);
      perfAdd('ocr.rec', perfNow() - tRec, group.length);
    } catch (err) {
      // Un gruppo fallito non deve far perdere gli altri: si ritenta ogni
      // input singolarmente (un OOM/errore WebGPU su un batch può non
      // ripetersi su un singolo crop). Solo chi fallisce anche da solo
      // riceve un risultato con `error`, che textStitching marca come
      // status:'error' (distinto da OCR vuoto).
      console.warn(`[OCR] Group ${gi + 1}/${groups.length} failed, retrying individually:`,
        err?.message || err);
      const singles = [];
      for (let k = 0; k < group.length; k++) {
        let singleMat = null;
        try {
          singleMat = await canvasToMat(cv, canvases[group[k]], imageDatas ? imageDatas[group[k]] : null);
          const raw = await recModel.predict(cv, [singleMat.mat]);
          const norm = normalizeRecResults(raw);
          singles.push(norm[0] || { items: [] });
        } catch (singleErr) {
          singles.push({ items: [], error: String(singleErr?.message || singleErr) });
        } finally {
          try { singleMat?.dispose(); } catch { /* noop */ }
        }
      }
      groupResults[gi] = singles;
    } finally {
      for (const m of mats) {
        try { m.dispose(); } catch { /* noop */ }
      }
    }

    // Yield "a budget": non a ogni chunk, ma dopo ~100 ms di lavoro
    const dt = perfNow() - tGroup;
    msSinceYield += dt;
    msSinceFrame += dt;
    if (msSinceYield >= UI_YIELD_BUDGET_MS) {
      const forced = await yieldToBrowser(msSinceFrame);
      msSinceYield = 0;
      if (forced) msSinceFrame = 0;
    }
  }

  return scatterRecResults(groups, groupResults, canvases.length);
}

/**
 * Testo e score medio di recognition di un frammento (sub-canvas).
 * Usato dalla policy row-assist 'auto'.
 * @param {Array} subResults — risultati dei sub-canvas del frammento
 * @returns {{text: string, score: number}}
 */
function fragTextAndScore(subResults) {
  let text = '';
  let sum = 0;
  let n = 0;
  for (const r of subResults) {
    for (const item of (r?.items || [])) {
      if (!item?.text) continue;
      text += item.text;
      if (Number.isFinite(item.score)) { sum += item.score; n += 1; }
    }
  }
  return { text, score: n ? sum / n : 0 };
}

/**
 * Prepara (e mette in cache) il canvas OCR di una riga di detection.
 * @param {HTMLCanvasElement} rowCanvas
 * @param {Function} prepareRowForOCR
 * @returns {{canvas: HTMLCanvasElement, imageData: ImageData|null}|null}
 */
function preparedRow(rowCanvas, prepareRowForOCR) {
  if (!rowCanvas) return null;
  if (_rowPrepared.has(rowCanvas)) return _rowPrepared.get(rowCanvas);
  // Canvas già rilasciato (width/height azzerati) e nessun risultato in
  // cache: non c'è nulla da riconoscere.
  let prepared = null;
  if (rowCanvas.width > 0 && rowCanvas.height > 0) {
    const entry = prepareRowForOCR(rowCanvas);
    const canvas = entry?.subCanvases?.[0] || null;
    if (canvas) prepared = { canvas, imageData: entry?.imageData || null };
  }
  _rowPrepared.set(rowCanvas, prepared);
  return prepared;
}

/**
 * Riconosce i canvas di riga indicati e ne salva il risultato in cache.
 *
 * @param {HTMLCanvasElement[]} rowCanvases — canvas di riga originali
 * @param {Function} prepareRowForOCR
 * @returns {Promise<void>}
 */
async function recognizeRows(rowCanvases, prepareRowForOCR) {
  const todo = [];
  for (const rc of rowCanvases) {
    if (!rc || _rowResults.has(rc)) continue;
    const prepared = preparedRow(rc, prepareRowForOCR);
    if (prepared && prepared.canvas) todo.push({ rc, prepared });
    else _rowResults.set(rc, { items: [] });
  }
  if (!todo.length) return;
  const out = await recognizeCanvases(
    todo.map(t => t.prepared.canvas),
    todo.map(t => t.prepared.imageData || null)
  );
  for (let i = 0; i < todo.length; i++) {
    _rowResults.set(todo[i].rc, out[i] || { items: [] });
  }
}

/**
 * Esegue OCR batch su un array di frammenti YOLO.
 * I frammenti vengono preparati (padding/split), processati in batch, e i
 * risultati rimappati (frammento + eventuale riga di detection).
 *
 * @param {Array} cropData — array di frammenti con .canvas (e .rowCanvas)
 * @param {Function} setProgress — callback per progress
 * @returns {Promise<void>}
 */
export async function runOcrOnFragments(cropData, setProgress) {
  if (!cropData.length) return;
  if (!_paddleOCR) {
    console.warn('[OCR] runOcrOnFragments skipped: PaddleOCR not initialized — fragments will have no text');
    for (const f of cropData) {
      if (f.ocr?.status === 'pending' || !f.ocr) {
        f.ocr = { status: 'error', engine: 'PaddleOCR', text: null,
                  confidence: null, error: 'OCR engine not initialized' };
      }
    }
    return;
  }

  const totalFragments = cropData.length;
  const backend = _paddleOCR?.recModel?.provider || 'wasm';
  console.log(`[OCR] Recognizing ${totalFragments} fragments (backend: ${backend})`);

  const [{ prepareBatchForOCR, prepareRowForOCR }, { mapOcrResultsToFragments }] =
    await Promise.all([
      import('../domain/ocr/cropPreparation.js'),
      import('../domain/ocr/textStitching.js'),
    ]);

  const BATCH = getDynamicBatchSize();
  const rowAssistAll = REC_ROW_ASSIST !== 'auto';
  let processedCount = 0;
  _recStats.crops = 0; _recStats.groups = 0;
  _recStats.paddedPx = 0; _recStats.idealPx = 0;
  _recStats.rows = 0; _recStats.rowsSkipped = 0;

  // Refcount dei rowCanvas condivisi tra frammenti dello stesso item:
  // vanno rilasciati solo quando l'ultimo frammento che li usa è stato
  // processato. Azzerarli a fine batch (come prima) rompeva il row-assist
  // in policy 'auto' se un item era spezzato tra due batch.
  const rowRefs = new Map();
  for (const f of cropData) {
    if (f.rowCanvas) rowRefs.set(f.rowCanvas, (rowRefs.get(f.rowCanvas) || 0) + 1);
  }
  const releaseRowIfDone = (f) => {
    const rc = f.rowCanvas;
    if (rc) {
      const left = (rowRefs.get(rc) || 1) - 1;
      if (left <= 0) {
        rowRefs.delete(rc);
        if (rc.width !== 0 || rc.height !== 0) {
          trackCanvasReleased(rc);
          rc.width = 0;
          rc.height = 0;
        }
      } else {
        rowRefs.set(rc, left);
      }
    }
    delete f.rowCanvas;
  };

  for (let i = 0; i < cropData.length; i += BATCH) {
    const batch = cropData.slice(i, i + BATCH);
    processedCount += batch.length;
    setProgress('🔤 Recognizing text…', processedCount, totalFragments);

    // Cede il thread all'inizio di ogni batch principale (frame completo)
    await yieldToBrowser(UI_FORCE_FRAME_MS + 1);

    const tBatch = perfNow();
    let subMap = null;
    try {
      // ── Preparazione dei frammenti: i canvas di riga restano condivisi e
      //    vengono preparati (costoso: passata sui pixel) solo se e quando
      //    servono davvero ──
      subMap = prepareBatchForOCR(batch);

      // ── Passo 1: recognition dei frammenti ──
      const fragCanvases = [];
      const fragImageData = [];
      const fragSlots = []; // {entry, start, count} — per lo score per frammento
      for (const e of subMap) {
        const start = fragCanvases.length;
        const subs = e.subCanvases || [];
        for (const c of subs) {
          fragCanvases.push(c);
          // entry.imageData è valida solo se il canvas non ha subito
          // modifiche geometriche (nessuno split/upscale/padding).
          fragImageData.push(subs.length === 1 && e.imageData ? e.imageData : null);
        }
        fragSlots.push({ entry: e, start, count: fragCanvases.length - start });
      }

      // Righe da riconoscere in questo passo: tutte e sole le cache miss
      // (policy 'always'). In 'auto' si decide dopo, sullo score.
      const rowsFirstPass = [];
      const seenRows = new Set();
      if (rowAssistAll) {
        for (const e of subMap) {
          for (const rc of e.rowKeys || []) {
            if (seenRows.has(rc) || _rowResults.has(rc)) continue;
            seenRows.add(rc);
            rowsFirstPass.push(rc);
          }
        }
      }

      // Riconosci frammenti e righe in chiamate separate: i gruppi per
      // larghezza non mescolano così crop di frammenti e righe intere
      // (le righe sono molto più larghe → padding inutile sui frammenti).
      const fragResults = await recognizeCanvases(fragCanvases, fragImageData);

      // ── Passo 2: righe di detection ──
      if (rowAssistAll) {
        const rowEntries = rowsFirstPass.map(rc => preparedRow(rc, prepareRowForOCR));
        const validEntries = rowEntries.filter(e => e && e.canvas);
        const rowResults = validEntries.length
          ? await recognizeCanvases(
              validEntries.map(e => e.canvas),
              validEntries.map(e => e.imageData || null))
          : [];
        let cursor = 0;
        for (let r = 0; r < rowsFirstPass.length; r++) {
          const entry = rowEntries[r];
          _rowResults.set(rowsFirstPass[r],
            entry && entry.canvas ? (rowResults[cursor++] || { items: [] }) : { items: [] });
        }
        _recStats.rows += rowsFirstPass.length;
      } else {
        // Policy 'auto': la riga serve solo dove il frammento è insicuro
        // (testo vuoto o score basso). Misurato sul dataset di valutazione:
        // con soglia 0.95 si evitano ~57% delle righe OCR (≈ −30% del tempo
        // OCR) con CER 0.160→0.162 · EM 45%→43% (config/pipeline.js).
        const needRows = [];
        const seenNeed = new Set();
        for (const slot of fragSlots) {
          const sub = fragResults.slice(slot.start, slot.start + slot.count);
          const { text, score } = fragTextAndScore(sub);
          if (text.trim() && score >= REC_ROW_ASSIST_SCORE_MIN) {
            _recStats.rowsSkipped += (slot.entry.rowKeys || []).length ? 1 : 0;
            continue;
          }
          for (const rc of slot.entry.rowKeys || []) {
            if (seenNeed.has(rc) || _rowResults.has(rc)) continue;
            seenNeed.add(rc);
            needRows.push(rc);
          }
        }
        await recognizeRows(needRows, prepareRowForOCR);
        _recStats.rows += needRows.length;
      }

      // ── Espansione nel formato atteso da mapOcrResultsToFragments:
      //    per ogni entry, prima i sub-canvas, poi una voce per rowKey ──
      const expanded = [];
      let fragIdx = 0;
      for (const e of subMap) {
        for (let s = 0; s < (e.subCanvases || []).length; s++) {
          expanded.push(fragResults[fragIdx++] || { items: [] });
        }
        for (const rc of e.rowKeys || []) {
          expanded.push(_rowResults.get(rc) || { items: [] });
        }
      }

      mapOcrResultsToFragments(subMap, expanded, batch);

      const ok = batch.filter(f => f.ocr?.status === 'done').length;
      perfAdd('ocr.batch', perfNow() - tBatch, batch.length);
      console.log(`[OCR] Batch ${Math.floor(i / BATCH) + 1}: ${ok}/${batch.length} OK`);
    } catch (err) {
      console.warn('[OCR] Batch failed, individual retry:', err);
      // Re-try: processa ogni frammento individualmente. Se subMap è già
      // stato preparato lo riusiamo (evita di riapplicare la color
      // compensation in place su canvas già compensati).
      await retryBatchIndividual(batch, subMap, prepareBatchForOCR,
        mapOcrResultsToFragments, prepareRowForOCR);
    }

    // Rilascia i rowCanvas solo quando l'ultimo frammento che li referenzia
    // è stato processato (vedi refcount sopra).
    for (const f of batch) releaseRowIfDone(f);
  }

  const ok = cropData.filter(f => f.ocr?.status === 'done').length;
  const paddingPct = _recStats.paddedPx > 0
    ? ((1 - _recStats.idealPx / _recStats.paddedPx) * 100).toFixed(0)
    : '0';
  console.log(`[OCR] Completed: ${ok}/${totalFragments} fragments recognized`);
  console.log(`[OCR] rec: ${_recStats.crops} inputs in ${_recStats.groups} groups · ` +
    `group padding +${paddingPct}% (Σ n·maxW ${(_recStats.paddedPx / 1e6).toFixed(3)} Mpx) · ` +
    `OCR rows ${_recStats.rows}${_recStats.rowsSkipped ? ` (skipped ${_recStats.rowsSkipped})` : ''}`);
}

/**
 * Riprova un batch fallito processando un frammento alla volta.
 * Riusa le entry preparate (subMap) se disponibili, così i canvas già
 * compensati non vengono preparati di nuovo.
 *
 * @param {Array} batch — frammenti falliti
 * @param {Array|null} subMap — entry preparate del batch (o null)
 * @param {Function} prepareBatchForOCR
 * @param {Function} mapOcrResultsToFragments
 * @param {Function} prepareRowForOCR
 */
async function retryBatchIndividual(batch, subMap, prepareBatchForOCR,
                                    mapOcrResultsToFragments, prepareRowForOCR) {
  for (let bi = 0; bi < batch.length; bi++) {
    const f = batch[bi];
    try {
      let entry = subMap && subMap[bi] ? subMap[bi] : null;
      if (!entry) entry = prepareBatchForOCR([f])[0];
      // fragIndex deve riferirsi al batch [f] passato a mapOcrResults
      entry = { ...entry, fragIndex: 0 };
      const flatCanvases = [];
      const flatImageData = [];
      const subs = entry.subCanvases || [];
      for (const c of subs) {
        flatCanvases.push(c);
        flatImageData.push(subs.length === 1 && entry.imageData ? entry.imageData : null);
      }
      for (const rc of entry.rowKeys || []) {
        const pe = preparedRow(rc, prepareRowForOCR);
        if (pe && pe.canvas) {
          flatCanvases.push(pe.canvas);
          flatImageData.push(pe.imageData || null);
        }
      }
      const flatResults = flatCanvases.length
        ? await recognizeCanvases(flatCanvases, flatImageData)
        : [];
      mapOcrResultsToFragments([entry], flatResults, [f]);
      // Cede il thread dopo ogni frammento
      await yieldToBrowser();
    } catch (singleErr) {
      console.warn('[OCR] Fragment failed permanently:', singleErr);
      f.ocr = { status: 'error', engine: 'PaddleOCR', text: null, confidence: null, error: singleErr.message };
    }
  }
}

/**
 * Ottiene il riferimento al modello di detection PaddleOCR.
 *
 * @returns {{ detModel: Object|null, cv: Object|null }}
 */
export function getDetModel() {
  if (!_paddleOCR) return { detModel: null, cv: null };
  return {
    detModel: _paddleOCR.detModel || null,
    cv: _paddleOCR.cv || null,
  };
}

/**
 * Rilascia PaddleOCR e libera la memoria GPU.
 * Dopo questa chiamata, initPaddleOCR() ricaricherà i modelli.
 */
export async function releasePaddleOCR() {
  if (_paddleOCR) {
    try {
      await _paddleOCR.dispose();
      console.log('[OCR] Models released');
    } catch (e) {
      console.warn('[OCR] Dispose error:', e.message);
    }
    _paddleOCR = null;
  }
  _paddleOCRPromise = null;
  _currentLang = null;
}
