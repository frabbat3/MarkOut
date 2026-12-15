/**
 * MarkOut — Entry point.
 *
 * Inizializza tema, UI, upload, export, e avvia l'app.
 *
 * Pipeline: PDF → render → HT_detector_v7.9.onnx → crop → PaddleOCR.js
 *
 * Build: Vite (npm run dev / npm run build)
 */
import { DEBUG } from './config/pipeline.js';
import { IS_MOBILE } from './config/device.js';
import { initGitHubStars, registerServiceWorker, initLangSwitch } from './banner.js';
import { initI18n } from './i18n.js';
import { initThemeToggle, initHamburger, initDebugMode, updateAcceleratorBadge, initWebgpuToggle } from './presentation/dom.js';
import { initTabs } from './presentation/resultRenderer.js';
import { initUploadController } from './presentation/uploadController.js';
import { initMarkdownExport } from './presentation/markdownExporter.js';
import { initBBoxExport } from './presentation/bboxExporter.js';
import { initBoxEditor } from './presentation/boxEditor.js';
import { loadModel, getProvider } from './services/yoloService.js';
import { initPaddleOCR } from './services/ocrService.js';
import { initDebugConsole } from './presentation/debugConsole.js';
import { initDebugInspector } from './presentation/debugInspector.js';
import { initDebugReport } from './presentation/debugReport.js';
import { initDiagnostics } from './app/diagnostics.js';
import { setSessionInfo } from './app/state.js';

/* ─── Inizializzazione ─── */
initI18n();
initDiagnostics();
initThemeToggle();
initHamburger();
initGitHubStars();
initLangSwitch();
registerServiceWorker();
initTabs();
initUploadController();
initMarkdownExport();
initBBoxExport();
initBoxEditor();
initDebugMode(DEBUG);
initDebugConsole();
initDebugInspector();
initDebugReport();

/* ─── Accelerazione GPU (desktop) ─── */
initWebgpuToggle();

/* ─── Pre-caricamento modelli AI ───
 * YOLO viene pre-caricato subito (indipendente dalla lingua).
 * PaddleOCR invece aspetta la scelta lingua dell'utente e viene
 * caricato al primo upload (o al cambio lingua).
 *
 * MOBILE: il precarico viene saltato per risparmiare memoria
 * (RAM/VRAM condivisa): il modello viene caricato al primo upload,
 * quando la pipeline mostra comunque il progresso. La barra GPU
 * si aggiorna in quel momento.
 */
function scheduleYoloPreload() {
  if (IS_MOBILE) {
    console.log('[YOLO] Mobile: model preload skipped to save memory (loaded on first upload)');
    return;
  }
  const run = async () => {
    try {
      await loadModel();
      if (DEBUG) console.log('[YOLO] Model preloaded successfully');
      updateAcceleratorBadge(getProvider());
      setSessionInfo({ yoloProvider: getProvider() });
    } catch (err) {
      console.warn('[YOLO] Pre-load failed (will load on upload):', err);
    }
  };
  // Non competere con il caricamento iniziale/LCP: parte a pagina pronta,
  // quando il browser è idle (fallback: 800 ms dopo load).
  const start = () => {
    if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(run, { timeout: 2500 });
    } else {
      setTimeout(run, 800);
    }
  };
  if (document.readyState === 'complete') start();
  else window.addEventListener('load', start, { once: true });
}
scheduleYoloPreload();

if (DEBUG) {
  console.log('[MarkOut] Ready — DEBUG mode');
} else {
  console.log('[MarkOut] Ready');
}
