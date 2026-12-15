/**
 * Rec Batching — pianificazione dei gruppi di inferenza del modello di
 * recognition (PP-OCR).
 *
 * PERCHÉ ESISTE QUESTO MODULO
 * Il costo dominante dell'OCR non è il calcolo del modello ma la sua
 * USCITA: il rec model emette un tensore [batch, T, classi] con
 * T = larghezza_input/8 e classi = 18710 (PP-OCRv6_small_rec, dizionario
 * multilingua). Un crop di 1000×50 px produce ~120·18710 ≈ 2.2M float
 * (≈ 9 MB) che ONNX Runtime scarica dalla GPU (o alloca nell'heap WASM)
 * e che il decoder CTC deve poi scorrere in JS.
 *
 * Il costo per crop è quindi proporzionale alla LARGHEZZA dell'input del
 * modello (la formula del runtime, replicata qui in recInputWidth):
 *
 *   W = 48 · max(320/48, w/h)      (clamp a 3200)
 *   costo ≈ W · classi/8 · 4 byte
 *
 * Conseguenze pratiche:
 *
 * 1. Raggruppare crop di larghezze diverse è costoso: il batch viene
 *    paddato alla larghezza MASSIMA del gruppo, quindi il lavoro si
 *    misura su Σ (n · maxW) e non sulla somma delle larghezze reali.
 *    → ordinare per larghezza e raggruppare per fasce (ratio ≤ 1.25)
 *      recupera ~25% del lavoro totale: misurato sul dataset del repo
 *      (data/ocr_valuation, 362 input reali) Σ n·maxW passa da
 *      0.301 a 0.227 Mpx con gli stessi risultati di OCR.
 *
 * 2. Il batch NON si può alzare a piacere: il tensore di uscita di un
 *    gruppo vale n · maxW · (classi/8) · 4 byte — un gruppo da 4 crop
 *    larghi sfiora già 40–77 MB. Il gruppo resta perciò piccolo, con un
 *    budget esplicito su n·maxW (config/device.js) che dimezza anche il
 *    picco di memoria per run rispetto al chunking a 4 fisso.
 *
 * 3. L'ordine dei risultati non cambia: i gruppi sono indici, la
 *    ricomposizione avviene per indice originale (vedi scatterRecResults).
 */

/* ─── Costanti del modello rec (image_shape [3,48,320] dei PP-OCR) ─── */
/** Altezza di input del recognition (normalizzazione del modello). */
export const REC_TARGET_H = 48;
/** Larghezza "base" del modello: W non scende mai sotto questo valore. */
export const REC_BASE_W = 320;
/** Larghezza massima accettata dal runtime (paddleocr-js MAX_REC_WIDTH). */
export const REC_MAX_W = 3200;
/** Fattore di downsample in larghezza della testa CTC: T = W/8. */
export const REC_DOWNSAMPLE = 8;
/**
 * Classi di uscita del modello rec in uso (PP-OCRv6_small_rec: 18708
 * caratteri nel dizionario + blank). Serve solo a stimare i byte di
 * uscita per il budget di memoria; una stima grossolana è sufficiente.
 */
export const REC_CLASSES = 18710;

/**
 * Larghezza di input che il runtime darà a questo crop.
 * Replica esatta di preprocessSample() di paddleocr-js: senza questa
 * replica la pianificazione dei gruppi non corrisponderebbe al padding
 * reale applicato dal runtime.
 *
 * @param {number} w — larghezza del crop (px)
 * @param {number} h — altezza del crop (px)
 * @returns {number} larghezza del tensore di input (px)
 */
export function recInputWidth(w, h) {
  const ratio = w / Math.max(1, h);
  const maxWhRatio = Math.max(REC_BASE_W / REC_TARGET_H, ratio);
  return Math.max(1, Math.min(Math.trunc(REC_TARGET_H * maxWhRatio), REC_MAX_W));
}

/**
 * Byte del tensore di uscita per un gruppo di `count` crop paddati a `maxW`.
 * È la quantità di dati che ONNX Runtime scarica dal device (GPU) a ogni run.
 *
 * @param {number} count
 * @param {number} maxW
 * @returns {number} byte stimati
 */
export function recOutputBytes(count, maxW) {
  const timeSteps = Math.ceil(maxW / REC_DOWNSAMPLE);
  return count * timeSteps * REC_CLASSES * 4;
}

/**
 * Costo di un gruppo in "pixel di larghezza" (Σ n·maxW): metrica lineare
 * del lavoro del modello e dei byte di uscita, usata per il budget.
 *
 * @param {number[]} group — larghezze dei crop del gruppo
 * @returns {number}
 */
export function groupCost(group) {
  if (!group.length) return 0;
  let max = 0;
  for (const w of group) if (w > max) max = w;
  return group.length * max;
}

/**
 * Pianifica i gruppi di inferenza rec.
 *
 * I crop vengono ordinati per larghezza crescente e raggruppati finché
 * tutte queste condizioni reggono:
 *   - il gruppo non supera `maxItems` elementi (batch del motore rec);
 *   - lo spread interno resta entro `maxRatio` (maxW/minW): più il gruppo
 *     è omogeneo, meno padding inutile paga ogni elemento;
 *   - il costo stimato (n·maxW) resta entro `maxPx` → picco di memoria
 *     dell'uscita limitato.
 *
 * Ordinando per larghezza il gruppo è già "a fasce": il primo elemento di
 * ogni gruppo è il più stretto e l'ultimo il più largo, quindi il budget
 * si verifica sul nuovo massimo (l'elemento appena aggiunto).
 *
 * @param {number[]} widths — larghezza rec di ogni input (recInputWidth)
 * @param {{maxItems:number, maxRatio:number, maxPx:number}} opts
 * @returns {number[][]} gruppi di indici (riferiti a `widths`)
 */
export function planRecGroups(widths, opts) {
  const maxItems = Math.max(1, opts.maxItems | 0);
  const maxRatio = opts.maxRatio > 0 ? opts.maxRatio : Infinity;
  const maxPx = opts.maxPx > 0 ? opts.maxPx : Infinity;

  const order = widths.map((w, i) => i)
    .sort((a, b) => (widths[a] - widths[b]) || (a - b));

  const groups = [];
  let cur = [];
  for (const idx of order) {
    const w = Math.max(1, widths[idx]);
    if (!cur.length) {
      cur = [idx];
      continue;
    }
    const firstW = Math.max(1, widths[cur[0]]);
    const fits = cur.length < maxItems
      && w <= firstW * maxRatio
      && (cur.length + 1) * w <= maxPx;
    if (fits) {
      cur.push(idx);
    } else {
      groups.push(cur);
      cur = [idx];
    }
  }
  if (cur.length) groups.push(cur);
  return groups;
}

/**
 * Ricompone i risultati dei gruppi nell'ordine originale degli input.
 *
 * @param {number[][]} groups — gruppi di indici (da planRecGroups)
 * @param {Array[]} groupResults — risultati per gruppo, nello stesso ordine
 * @param {number} total — numero di input originali
 * @returns {Array} array di `total` risultati nell'ordine originale
 */
export function scatterRecResults(groups, groupResults, total) {
  const out = new Array(total);
  for (let g = 0; g < groups.length; g++) {
    const group = groups[g];
    const res = groupResults[g] || [];
    for (let k = 0; k < group.length; k++) {
      out[group[k]] = res[k] ?? { items: [] };
    }
  }
  for (let i = 0; i < total; i++) {
    if (out[i] === undefined) out[i] = { items: [] };
  }
  return out;
}
