// pdf.js ships its worker as a plain ES module without type declarations.
// pdfjs.ts imports it on the main thread ("fake worker" mode) and only needs this export.
declare module "pdfjs-dist/build/pdf.worker.min.mjs" {
  export const WorkerMessageHandler: unknown;
}
