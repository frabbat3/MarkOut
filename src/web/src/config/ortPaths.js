/**
 * Base URL dei file WASM di ONNX Runtime serviti dal sito.
 *
 * In produzione i bundle ORT usano `new URL('ort-wasm-*.wasm',
 * import.meta.url)`, che Vite/Rolldown emette come asset hashati in
 * `assets/`; qui invece serviamo una sola copia stabile nella root del
 * sito (dist/ort-wasm-*.wasm) e diamo lo stesso path sia a YOLO sia a
 * PaddleOCR. In dev il middleware Vite serve `/ort-wasm-*.wasm` dalla
 * root.
 * @returns {string} URL che termina con '/'
 */
export function getOrtWasmBase() {
  if (import.meta.env?.DEV) return '/';
  try {
    // I chunk JS stanno in <base>/assets/ → '../' è la root del sito.
    return new URL('../', import.meta.url).href;
  } catch {
    return './';
  }
}
