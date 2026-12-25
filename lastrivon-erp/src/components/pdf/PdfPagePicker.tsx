"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import { ChevronLeft, ChevronRight, Lock, Minus, Plus, Maximize2, Loader2, CheckSquare, Square, RefreshCw } from "lucide-react";
import { openPdf, renderPage } from "./pdfjs";
import { allPages, formatPageRanges } from "./pageRanges";

export type PageLock = { label: string };

export type PdfPagePickerProps = {
  /** Authenticated download URL, e.g. /api/attachments/file/12 */
  fileUrl: string;
  mimeType: string;
  /** Cached page count from the server (null when unknown); pdf.js has the final say. */
  pageCount: number | null;
  /** Original page numbers the caller's download contains (null = whole document). */
  viewerPages: number[] | null;
  /** Pages the caller may pick (delegation keeps DHs inside their incoming pages); null = every page. */
  allowedPages: number[] | null;
  /** Per-page holders. `blocked` pages are taken for every chosen target and cannot be picked. */
  locks: Map<number, PageLock[]>;
  blocked: Set<number>;
  selected: number[];
  /** "all" = whole PDF, "single" = exactly one page, "selected" = any set. */
  mode: "all" | "single" | "selected";
  onChange: (pages: number[], mode: "single" | "selected") => void;
  /** Reports the page list once the document is open (original numbering). */
  onPagesKnown?: (pages: number[]) => void;
};

const THUMB_WIDTH = 112;

/**
 * Visual page chooser for drawing assignments: lazy pdf.js thumbnails, a large
 * preview with page navigation and zoom, click / shift-click / ctrl-click
 * selection, and per-page locks showing who already holds a page.
 */
export function PdfPagePicker(props: PdfPagePickerProps) {
  const { fileUrl, mimeType, pageCount, viewerPages, allowedPages, locks, blocked, selected, mode, onChange, onPagesKnown } = props;
  const isPdf = mimeType === "application/pdf";
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [pages, setPages] = useState<number[]>(() => viewerPages ?? (pageCount ? allPages(pageCount) : isPdf ? [] : [1]));
  const [loading, setLoading] = useState(isPdf);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [focus, setFocus] = useState<number | null>(null);
  const [zoom, setZoom] = useState<number | "fit">("fit");
  const lastClicked = useRef<number | null>(null);
  const onPagesKnownRef = useRef(onPagesKnown);
  // Latest-callback ref, updated after render (never during it). Declared before the loader effect so
  // it runs first in the same commit.
  useEffect(() => {
    onPagesKnownRef.current = onPagesKnown;
  }, [onPagesKnown]);

  useEffect(() => {
    if (!isPdf) {
      onPagesKnownRef.current?.([1]);
      return;
    }
    const controller = new AbortController();
    let opened: PDFDocumentProxy | null = null;
    // The effect owns the PDF load (an external fetch): a new file or a retry resets its status first.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setLoading(true);
    setError("");
    openPdf(fileUrl, controller.signal)
      .then((loaded) => {
        if (controller.signal.aborted) {
          void loaded.doc.destroy();
          return;
        }
        opened = loaded.doc;
        const original = loaded.servedPages
          ?? (viewerPages && viewerPages.length === loaded.numPages ? viewerPages : null)
          ?? allPages(loaded.numPages);
        setDoc(loaded.doc);
        setPages(original);
        onPagesKnownRef.current?.(original);
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        setError(cause instanceof Error ? cause.message : "Could not open the drawing");
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => {
      controller.abort();
      if (opened) void opened.destroy();
    };
    // viewerPages is only a fallback for older servers without the page-map header.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileUrl, isPdf, attempt]);

  const allowed = useMemo(() => new Set(allowedPages ?? pages), [allowedPages, pages]);
  const selectable = useCallback((page: number) => allowed.has(page) && !blocked.has(page), [allowed, blocked]);
  const selectedSet = useMemo(() => new Set(mode === "all" ? [] : selected), [mode, selected]);
  const freePages = useMemo(() => pages.filter(selectable), [pages, selectable]);
  const focusPage = focus ?? pages[0] ?? null;

  function docIndex(page: number): number {
    const i = pages.indexOf(page);
    return i === -1 ? page : i + 1;
  }

  function pick(page: number, event: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }) {
    setFocus(page);
    if (!selectable(page)) return;
    if (mode === "single") {
      onChange([page], "single");
      lastClicked.current = page;
      return;
    }
    const current = mode === "all" ? [] : selected;
    let next: number[];
    if (event.shiftKey && lastClicked.current !== null && pages.includes(lastClicked.current)) {
      const from = pages.indexOf(lastClicked.current);
      const to = pages.indexOf(page);
      const [lo, hi] = from < to ? [from, to] : [to, from];
      const range = pages.slice(lo, hi + 1).filter(selectable);
      next = [...new Set([...current, ...range])];
    } else if (current.includes(page)) {
      next = current.filter((p) => p !== page);
    } else {
      next = [...current, page];
    }
    lastClicked.current = page;
    onChange(next.sort((a, b) => a - b), "selected");
  }

  const focusIndex = focusPage === null ? -1 : pages.indexOf(focusPage);

  return (
    <div className="grid gap-3 md:grid-cols-[minmax(0,15rem)_minmax(0,1fr)]">
      <div className="flex min-h-0 flex-col rounded-lg ring-1 ring-slate-200">
        <div className="flex flex-wrap items-center gap-1.5 border-b border-slate-100 px-2 py-1.5 text-[11px]">
          <span className="font-medium text-slate-600">{pages.length ? `${pages.length} page${pages.length === 1 ? "" : "s"}` : "Pages"}</span>
          <span className="ml-auto" />
          <button type="button" className="rounded px-1.5 py-0.5 font-medium text-indigo-700 hover:bg-indigo-50 disabled:opacity-40"
            disabled={!freePages.length || mode === "single"} onClick={() => onChange(freePages, "selected")}>Select all</button>
          <button type="button" className="rounded px-1.5 py-0.5 font-medium text-slate-600 hover:bg-slate-100 disabled:opacity-40"
            disabled={!selected.length || mode === "all"} onClick={() => onChange([], mode === "single" ? "single" : "selected")}>Clear</button>
        </div>
        <div className="grid max-h-[46vh] grid-cols-2 gap-2 overflow-y-auto p-2" role="listbox" aria-label="Drawing pages" aria-multiselectable={mode !== "single"}>
          {loading && !pages.length && (
            <div className="col-span-2 flex items-center justify-center gap-2 py-10 text-xs text-slate-500">
              <Loader2 className="h-4 w-4 animate-spin" /> Loading drawing…
            </div>
          )}
          {error && (
            <div className="col-span-2 space-y-2 rounded-md bg-amber-50 p-2 text-[11px] text-amber-800 ring-1 ring-amber-200">
              <p>Page previews are unavailable: {error}</p>
              <p>You can still type the pages below.</p>
              <button type="button" onClick={() => setAttempt((n) => n + 1)} className="inline-flex items-center gap-1 font-medium text-amber-900 underline">
                <RefreshCw className="h-3 w-3" /> Try again
              </button>
            </div>
          )}
          {pages.map((page) => {
            const isSelected = mode === "all" ? selectable(page) : selectedSet.has(page);
            const pageLocks = locks.get(page) ?? [];
            const isBlocked = blocked.has(page);
            const outside = !allowed.has(page);
            return (
              <button
                key={page}
                type="button"
                role="option"
                aria-selected={isSelected}
                aria-label={`Page ${page}${isBlocked ? " (already assigned)" : outside ? " (not in your assignment)" : ""}`}
                title={pageLocks.length ? `Already with: ${pageLocks.map((lock) => lock.label).join("; ")}` : outside ? "Not part of the pages you received" : `Page ${page}`}
                onClick={(event) => pick(page, event)}
                className={`group relative flex flex-col items-center rounded-md p-1 text-left ring-1 transition ${
                  isSelected ? "bg-indigo-50 ring-2 ring-indigo-500" : focusPage === page ? "ring-indigo-300" : "ring-slate-200 hover:ring-indigo-300"
                } ${isBlocked || outside ? "opacity-50" : ""}`}
              >
                <Thumb doc={doc} pageIndex={docIndex(page)} fileUrl={fileUrl} isPdf={isPdf} />
                <span className="mt-1 flex w-full items-center gap-1 text-[10px] font-medium text-slate-600">
                  {isSelected ? <CheckSquare className="h-3 w-3 text-indigo-600" /> : <Square className="h-3 w-3 text-slate-300" />}
                  p. {page}
                </span>
                {!!pageLocks.length && (
                  <span className={`mt-0.5 flex w-full items-center gap-0.5 truncate rounded px-1 text-[9px] ${isBlocked ? "bg-slate-200 text-slate-700" : "bg-amber-50 text-amber-800"}`}>
                    <Lock className="h-2.5 w-2.5 shrink-0" />
                    <span className="truncate">{pageLocks[0].label}{pageLocks.length > 1 ? ` +${pageLocks.length - 1}` : ""}</span>
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      <div className="flex min-h-0 flex-col rounded-lg ring-1 ring-slate-200">
        <div className="flex flex-wrap items-center gap-1 border-b border-slate-100 px-2 py-1.5 text-xs">
          <button type="button" aria-label="Previous page" className="rounded p-1 hover:bg-slate-100 disabled:opacity-40" disabled={focusIndex <= 0}
            onClick={() => setFocus(pages[focusIndex - 1])}><ChevronLeft className="h-4 w-4" /></button>
          <span className="tabular-nums text-slate-600">{focusPage ? `Page ${focusPage}` : "—"}{pages.length ? ` · ${focusIndex + 1} of ${pages.length}` : ""}</span>
          <button type="button" aria-label="Next page" className="rounded p-1 hover:bg-slate-100 disabled:opacity-40" disabled={focusIndex === -1 || focusIndex >= pages.length - 1}
            onClick={() => setFocus(pages[focusIndex + 1])}><ChevronRight className="h-4 w-4" /></button>
          <span className="ml-auto" />
          {isPdf && <>
            <button type="button" aria-label="Zoom out" className="rounded p-1 hover:bg-slate-100" onClick={() => setZoom((z) => Math.max(0.25, (z === "fit" ? 1 : z) - 0.25))}><Minus className="h-4 w-4" /></button>
            <span className="w-12 text-center tabular-nums text-slate-500">{zoom === "fit" ? "Fit" : `${Math.round(zoom * 100)}%`}</span>
            <button type="button" aria-label="Zoom in" className="rounded p-1 hover:bg-slate-100" onClick={() => setZoom((z) => Math.min(4, (z === "fit" ? 1 : z) + 0.25))}><Plus className="h-4 w-4" /></button>
            <button type="button" aria-label="Fit to width" className="rounded p-1 hover:bg-slate-100" onClick={() => setZoom("fit")}><Maximize2 className="h-4 w-4" /></button>
          </>}
          {focusPage !== null && (
            <button type="button" disabled={!selectable(focusPage)}
              className="ml-1 rounded-md bg-indigo-50 px-2 py-1 text-[11px] font-medium text-indigo-700 ring-1 ring-indigo-100 hover:bg-indigo-100 disabled:opacity-40"
              onClick={() => pick(focusPage, { shiftKey: false, ctrlKey: false, metaKey: false })}>
              {mode !== "all" && selectedSet.has(focusPage) ? "Unselect page" : "Select page"}
            </button>
          )}
        </div>
        <div className="max-h-[46vh] min-h-48 overflow-auto bg-slate-100 p-2">
          {focusPage !== null && (
            <Preview doc={doc} pageIndex={docIndex(focusPage)} zoom={zoom} fileUrl={fileUrl} isPdf={isPdf} />
          )}
          {focusPage !== null && (locks.get(focusPage)?.length ?? 0) > 0 && (
            <p className="mt-2 rounded bg-white px-2 py-1 text-[11px] text-amber-800 ring-1 ring-amber-200">
              <Lock className="mr-1 inline h-3 w-3" />Already with {locks.get(focusPage)!.map((lock) => lock.label).join("; ")}
            </p>
          )}
        </div>
        {mode !== "all" && selected.length > 0 && (
          <div className="border-t border-slate-100 px-2 py-1.5 text-[11px] text-slate-600">
            Selected: <span className="font-medium text-indigo-700">{formatPageRanges(selected)}</span> ({selected.length} page{selected.length === 1 ? "" : "s"})
          </div>
        )}
      </div>
    </div>
  );
}

/** Lazily rendered thumbnail (renders when scrolled into view). */
function Thumb({ doc, pageIndex, fileUrl, isPdf }: { doc: PDFDocumentProxy | null; pageIndex: number; fileUrl: string; isPdf: boolean }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const holderRef = useRef<HTMLDivElement | null>(null);
  const [visible, setVisible] = useState(false);
  const [done, setDone] = useState(false);

  useEffect(() => {
    const el = holderRef.current;
    if (!el || visible) return;
    if (typeof IntersectionObserver === "undefined") {
      // No observer in this browser: render at once. Decided after mount (not in the initial state) so
      // the server render and hydration agree.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setVisible(true);
        observer.disconnect();
      }
    }, { rootMargin: "200px" });
    observer.observe(el);
    return () => observer.disconnect();
  }, [visible]);

  useEffect(() => {
    if (!isPdf || !doc || !visible || !canvasRef.current) return;
    let task: RenderTask | null = null;
    let cancelled = false;
    doc.getPage(pageIndex)
      .then(async (page) => {
        if (cancelled || !canvasRef.current) return;
        task = await renderPage(page, canvasRef.current, { width: THUMB_WIDTH - 16 });
        await task?.promise;
        if (!cancelled) setDone(true);
      })
      .catch(() => {
        /* cancelled or unreadable page: keep the placeholder */
      });
    return () => {
      cancelled = true;
      task?.cancel();
    };
  }, [doc, pageIndex, visible, isPdf]);

  return (
    <div ref={holderRef} className="flex h-28 w-full items-center justify-center overflow-hidden rounded bg-white">
      {isPdf ? (
        <>
          <canvas ref={canvasRef} className={done ? "" : "hidden"} />
          {!done && <span className="text-[10px] text-slate-300">{pageIndex}</span>}
        </>
      ) : (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={fileUrl} alt="" className="max-h-28 max-w-full object-contain" />
      )}
    </div>
  );
}

/** Large preview of one page at a zoom factor or fitted to the panel width. */
function Preview({ doc, pageIndex, zoom, fileUrl, isPdf }: { doc: PDFDocumentProxy | null; pageIndex: number; zoom: number | "fit"; fileUrl: string; isPdf: boolean }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!isPdf || !doc || !canvasRef.current) return;
    let task: RenderTask | null = null;
    let cancelled = false;
    setFailed(false);
    doc.getPage(pageIndex)
      .then(async (page) => {
        if (cancelled || !canvasRef.current) return;
        const width = Math.max(200, (boxRef.current?.clientWidth ?? 600) - 4);
        task = await renderPage(page, canvasRef.current, zoom === "fit" ? { width } : { scale: zoom });
        await task?.promise;
      })
      .catch((cause: unknown) => {
        if (!cancelled && !(cause instanceof Error && cause.name === "RenderingCancelledException")) setFailed(true);
      });
    return () => {
      cancelled = true;
      task?.cancel();
    };
  }, [doc, pageIndex, zoom, isPdf]);

  if (!isPdf) {
    // eslint-disable-next-line @next/next/no-img-element
    return <img src={fileUrl} alt="Drawing preview" className="mx-auto max-w-full" />;
  }
  return (
    <div ref={boxRef} className="w-full">
      {!doc && <div className="flex h-40 items-center justify-center text-xs text-slate-400"><Loader2 className="mr-2 h-4 w-4 animate-spin" />Preparing preview…</div>}
      {failed && <p className="text-xs text-rose-600">This page could not be rendered.</p>}
      <canvas ref={canvasRef} className="mx-auto bg-white shadow" />
    </div>
  );
}
