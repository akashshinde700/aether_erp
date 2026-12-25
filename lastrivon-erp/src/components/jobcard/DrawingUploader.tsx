"use client";

import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, Boxes, CheckCircle2, FileText, Loader2, Puzzle, RefreshCw, UploadCloud, Wrench, X } from "lucide-react";

export type DrawingCategory = "ASSEMBLY" | "SUBASSEMBLY" | "SUBPART" | "GENERAL";

export const DRAWING_ZONES: { key: DrawingCategory; label: string; hint: string; icon: typeof FileText }[] = [
  { key: "ASSEMBLY", label: "Assembly drawings", hint: "General arrangement / main assembly", icon: FileText },
  { key: "SUBASSEMBLY", label: "Sub-assembly drawings", hint: "Weldments and sub-assemblies", icon: Puzzle },
  { key: "SUBPART", label: "Sub-part drawings", hint: "Individual part details", icon: Wrench },
  { key: "GENERAL", label: "Other files", hint: "Specs, QAP, photos", icon: Boxes },
];

export type QueuedFile = {
  key: number;
  file: File;
  category: DrawingCategory;
  state: "queued" | "uploading" | "done" | "error";
  /** 0..1 while uploading. */
  progress: number;
  error?: string;
  /** Validation failures (type / size) cannot be retried. */
  fatal?: boolean;
};

const ACCEPT = "application/pdf,image/png,image/jpeg,image/webp";
const ALLOWED_NAME = /\.(pdf|png|jpe?g|webp)$/i;
const DEFAULT_MAX_MB = 10;

let queueSeq = 1;

export function formatBytes(n: number): string {
  if (n >= 1048576) return `${(n / 1048576).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

function toQueue(files: FileList | File[], category: DrawingCategory, maxMb: number): QueuedFile[] {
  return Array.from(files).map((file) => {
    const base: QueuedFile = { key: queueSeq++, file, category, state: "queued", progress: 0 };
    if (!ALLOWED_NAME.test(file.name)) return { ...base, state: "error", fatal: true, error: "Only PDF, PNG, JPG or WEBP files can be uploaded" };
    if (file.size > maxMb * 1024 * 1024) return { ...base, state: "error", fatal: true, error: `Larger than ${maxMb} MB — compress or split the PDF` };
    if (file.size === 0) return { ...base, state: "error", fatal: true, error: "The file is empty" };
    return base;
  });
}

/** POST one file as multipart (category + files) with upload progress. */
function xhrUpload(url: string, item: QueuedFile, onProgress: (fraction: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const form = new FormData();
    form.set("category", item.category);
    form.append("files", item.file, item.file.name);
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) onProgress(event.loaded / event.total);
    };
    xhr.onload = () => {
      let message = "";
      try {
        const data = JSON.parse(xhr.responseText || "{}") as { error?: string };
        message = data.error ?? "";
      } catch {
        /* non-JSON error page */
      }
      if (xhr.status >= 200 && xhr.status < 300) resolve();
      else reject(new Error(message || `Upload failed (HTTP ${xhr.status})`));
    };
    xhr.onerror = () => reject(new Error("Network error — check the connection and retry"));
    xhr.onabort = () => reject(new Error("Upload cancelled"));
    xhr.send(form);
  });
}

/**
 * Upload queue shared by the jobcard create form (files wait until the jobcard
 * exists) and the detail page (files upload as soon as they are dropped).
 */
export function useDrawingQueue(maxMb = DEFAULT_MAX_MB) {
  const [items, setItemsState] = useState<QueuedFile[]>([]);
  const itemsRef = useRef<QueuedFile[]>([]);

  const setItems = useCallback((next: (current: QueuedFile[]) => QueuedFile[]) => {
    itemsRef.current = next(itemsRef.current);
    setItemsState(itemsRef.current);
  }, []);

  const patch = useCallback((key: number, change: Partial<QueuedFile>) => {
    setItems((current) => current.map((item) => (item.key === key ? { ...item, ...change } : item)));
  }, [setItems]);

  const add = useCallback((files: FileList | File[], category: DrawingCategory): number[] => {
    const queued = toQueue(files, category, maxMb);
    setItems((current) => [...current, ...queued]);
    return queued.filter((item) => item.state === "queued").map((item) => item.key);
  }, [maxMb, setItems]);

  const remove = useCallback((key: number) => {
    setItems((current) => current.filter((item) => item.key !== key || item.state === "uploading"));
  }, [setItems]);

  const clearDone = useCallback(() => setItems((current) => current.filter((item) => item.state !== "done")), [setItems]);

  /** Upload queued (and retryable failed) files one by one; returns the counts. */
  const uploadAll = useCallback(async (refType: string, refId: number, only?: number[]) => {
    let uploaded = 0;
    let failed = 0;
    const targets = itemsRef.current.filter((item) =>
      (item.state === "queued" || (item.state === "error" && !item.fatal)) && (!only || only.includes(item.key)));
    for (const item of targets) {
      patch(item.key, { state: "uploading", progress: 0, error: undefined });
      try {
        await xhrUpload(`/api/attachments/${refType}/${refId}`, item, (fraction) => patch(item.key, { progress: fraction }));
        patch(item.key, { state: "done", progress: 1 });
        uploaded++;
      } catch (cause) {
        patch(item.key, { state: "error", error: cause instanceof Error ? cause.message : "Upload failed" });
        failed++;
      }
    }
    return { uploaded, failed };
  }, [patch]);

  return { items, add, remove, clearDone, uploadAll, patch };
}

export type DrawingQueue = ReturnType<typeof useDrawingQueue>;

/** Drop zones (Assembly / Sub-assembly / Sub-part / Other) with per-file progress, errors and retry. */
export function DrawingDropZones({ queue, onFilesAdded, onRetry, disabled, zones = DRAWING_ZONES, compact = false, note }: {
  queue: DrawingQueue;
  /** Called with the keys that were accepted (detail page uploads them immediately). */
  onFilesAdded?: (keys: number[]) => void;
  /** Present when failed files can be retried right away (detail page). */
  onRetry?: (key: number) => void;
  disabled?: boolean;
  zones?: typeof DRAWING_ZONES;
  compact?: boolean;
  note?: string;
}) {
  const [dragOver, setDragOver] = useState<DrawingCategory | null>(null);

  function accept(files: FileList | File[] | null, category: DrawingCategory) {
    if (!files || !files.length || disabled) return;
    const keys = queue.add(files, category);
    if (keys.length) onFilesAdded?.(keys);
  }

  return (
    <div className="space-y-2">
      <div className={`grid gap-2 ${compact ? "sm:grid-cols-2 xl:grid-cols-4" : "sm:grid-cols-2 lg:grid-cols-4"}`}>
        {zones.map((zone) => {
          const Icon = zone.icon;
          const files = queue.items.filter((item) => item.category === zone.key);
          return (
            <div key={zone.key}
              onDragOver={(event) => {
                if (disabled) return;
                event.preventDefault();
                setDragOver(zone.key);
              }}
              onDragLeave={() => setDragOver((current) => (current === zone.key ? null : current))}
              onDrop={(event) => {
                event.preventDefault();
                setDragOver(null);
                accept(event.dataTransfer.files, zone.key);
              }}
              className={`flex flex-col rounded-lg border-2 border-dashed p-3 transition ${
                dragOver === zone.key ? "border-indigo-400 bg-indigo-50" : "border-slate-200 bg-white"
              } ${disabled ? "opacity-60" : ""}`}>
              <div className="flex items-center gap-2">
                <Icon className="h-4 w-4 shrink-0 text-indigo-500" />
                <span className="text-sm font-semibold text-slate-800">{zone.label}</span>
              </div>
              <p className="mt-0.5 text-[11px] text-slate-500">{zone.hint}</p>
              <label className={`mt-2 inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-md px-2.5 py-2 text-xs font-medium ${
                disabled ? "cursor-not-allowed bg-slate-100 text-slate-400" : "bg-indigo-600 text-white hover:bg-indigo-500"
              }`}>
                <UploadCloud className="h-3.5 w-3.5" /> {compact ? "Upload" : "Choose PDFs"}
                <input type="file" multiple accept={ACCEPT} className="hidden" disabled={disabled}
                  aria-label={`Upload ${zone.label.toLowerCase()}`}
                  onChange={(event) => {
                    accept(event.target.files, zone.key);
                    event.currentTarget.value = "";
                  }} />
              </label>
              <p className="mt-1 text-center text-[10px] text-slate-400">or drag &amp; drop here</p>
              {files.length > 0 && (
                <ul className="mt-2 space-y-1.5">
                  {files.map((item) => <QueueRow key={item.key} item={item} onRemove={() => queue.remove(item.key)} onRetry={onRetry && !item.fatal ? () => onRetry(item.key) : undefined} />)}
                </ul>
              )}
            </div>
          );
        })}
      </div>
      {note && <p className="text-[11px] text-slate-500">{note}</p>}
    </div>
  );
}

function QueueRow({ item, onRemove, onRetry }: { item: QueuedFile; onRemove: () => void; onRetry?: () => void }) {
  const percent = Math.round(item.progress * 100);
  return (
    <li className="rounded-md bg-slate-50 px-2 py-1.5 ring-1 ring-slate-200">
      <div className="flex items-center gap-1.5">
        {item.state === "done" ? <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
          : item.state === "error" ? <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-rose-600" />
          : item.state === "uploading" ? <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-indigo-600" />
          : <FileText className="h-3.5 w-3.5 shrink-0 text-slate-400" />}
        <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-slate-700" title={item.file.name}>{item.file.name}</span>
        <span className="shrink-0 text-[10px] text-slate-400">{formatBytes(item.file.size)}</span>
        {item.state === "error" && onRetry && (
          <button type="button" onClick={onRetry} className="inline-flex shrink-0 items-center gap-0.5 rounded px-1 text-[10px] font-medium text-indigo-700 hover:bg-indigo-50">
            <RefreshCw className="h-3 w-3" /> Retry
          </button>
        )}
        {item.state !== "uploading" && item.state !== "done" && (
          <button type="button" aria-label={`Remove ${item.file.name}`} onClick={onRemove} className="shrink-0 rounded p-0.5 text-slate-400 hover:bg-slate-200 hover:text-slate-600">
            <X className="h-3 w-3" />
          </button>
        )}
      </div>
      {item.state === "uploading" && (
        <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-slate-200" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100} aria-label={`Uploading ${item.file.name}`}>
          <div className="h-full rounded-full bg-indigo-500 transition-all" style={{ width: `${Math.max(4, percent)}%` }} />
        </div>
      )}
      {item.state === "queued" && <p className="mt-0.5 text-[10px] text-slate-400">Waiting to upload</p>}
      {item.state === "done" && <p className="mt-0.5 text-[10px] text-emerald-700">Uploaded</p>}
      {item.state === "error" && <p className="mt-0.5 text-[10px] text-rose-700">{item.error}</p>}
    </li>
  );
}

/** Detail-page uploader: files upload as soon as they are chosen or dropped, then the page refreshes. */
export function DrawingUploader({ refType = "JOBCARD", refId, disabled, maxUploadMb, compact = true }: {
  refType?: string;
  refId: number;
  disabled?: boolean;
  maxUploadMb?: number;
  compact?: boolean;
}) {
  const router = useRouter();
  const queue = useDrawingQueue(maxUploadMb);
  const [refreshing, startTransition] = useTransition();
  const [busy, setBusy] = useState(false);
  const waitingForRefresh = useRef(false);
  const { clearDone, uploadAll } = queue;

  useEffect(() => {
    // Once the refreshed server data has arrived the uploaded files show up as cards.
    if (!refreshing && waitingForRefresh.current) {
      waitingForRefresh.current = false;
      clearDone();
    }
  }, [refreshing, clearDone]);

  async function run(keys?: number[]) {
    setBusy(true);
    try {
      const { uploaded } = await uploadAll(refType, refId, keys);
      if (uploaded) {
        waitingForRefresh.current = true;
        startTransition(() => router.refresh());
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <DrawingDropZones queue={queue} disabled={disabled} compact={compact}
      onFilesAdded={(keys) => void run(keys)}
      onRetry={(key) => void run([key])}
      note={busy ? "Uploading… keep this page open until every file shows Uploaded." : "Several PDFs per section are fine. Page counts are read automatically so pages can be assigned."} />
  );
}
