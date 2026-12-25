"use client";

import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from "pdfjs-dist";
import { parsePageSpec } from "./pageRanges";

type PdfJsModule = typeof import("pdfjs-dist");

let loader: Promise<PdfJsModule> | null = null;

/**
 * Load pdf.js once, in the browser only. The worker module runs on the main thread
 * ("fake worker"): pdf.js picks it up from globalThis.pdfjsWorker, so there is no
 * separate worker URL for Turbopack to emit and nothing that needs `eval` under the
 * app's strict CSP. Drawings are a few pages, so main-thread parsing is fine.
 */
export function loadPdfJs(): Promise<PdfJsModule> {
  if (typeof window === "undefined") return Promise.reject(new Error("PDF preview runs in the browser only"));
  if (!loader) {
    loader = (async () => {
      const [pdfjs, worker] = await Promise.all([
        import("pdfjs-dist"),
        import("pdfjs-dist/build/pdf.worker.min.mjs"),
      ]);
      (globalThis as { pdfjsWorker?: unknown }).pdfjsWorker = worker;
      return pdfjs;
    })();
    loader.catch(() => {
      loader = null;
    });
  }
  return loader;
}

export type LoadedPdf = {
  doc: PDFDocumentProxy;
  numPages: number;
  /**
   * Original page numbers of the served file when the server sent only the caller's
   * assigned pages (page i of `doc` is servedPages[i - 1]); null = the whole drawing.
   */
  servedPages: number[] | null;
};

/** Fetch a drawing through the authenticated attachment endpoint and open it with pdf.js. */
export async function openPdf(url: string, signal?: AbortSignal): Promise<LoadedPdf> {
  const res = await fetch(url, { credentials: "same-origin", cache: "no-store", signal });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error((data as { error?: string }).error || `Could not open the drawing (HTTP ${res.status})`);
  }
  const header = res.headers.get("x-pdf-pages");
  const bytes = new Uint8Array(await res.arrayBuffer());
  const pdfjs = await loadPdfJs();
  const doc = await pdfjs.getDocument({
    data: bytes,
    isEvalSupported: false,
    disableAutoFetch: true,
    disableStream: true,
  }).promise;
  let servedPages: number[] | null = null;
  if (header) {
    try {
      const parsed = parsePageSpec(header);
      servedPages = parsed.length === doc.numPages ? parsed : null;
    } catch {
      servedPages = null;
    }
  }
  return { doc, numPages: doc.numPages, servedPages };
}

/**
 * Render one page into a canvas at a CSS width (thumbnails) or a zoom factor
 * (preview). Returns the render task so callers can cancel it on unmount.
 */
export async function renderPage(
  page: PDFPageProxy,
  canvas: HTMLCanvasElement,
  size: { width: number } | { scale: number },
): Promise<RenderTask | null> {
  const base = page.getViewport({ scale: 1 });
  const cssScale = "width" in size ? size.width / base.width : size.scale;
  const ratio = Math.min(window.devicePixelRatio || 1, 2);
  const viewport = page.getViewport({ scale: cssScale * ratio });
  const context = canvas.getContext("2d");
  if (!context) return null;
  canvas.width = Math.max(1, Math.floor(viewport.width));
  canvas.height = Math.max(1, Math.floor(viewport.height));
  canvas.style.width = `${Math.floor(viewport.width / ratio)}px`;
  canvas.style.height = `${Math.floor(viewport.height / ratio)}px`;
  return page.render({ canvasContext: context, viewport });
}
