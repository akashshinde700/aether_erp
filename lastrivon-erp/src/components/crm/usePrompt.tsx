"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Button } from "../ui";

export type PromptField = {
  key: string; label: string; type?: "text" | "textarea" | "date"; required?: boolean; placeholder?: string; defaultValue?: string;
};
export type PromptConfig = {
  title: string; message?: string; fields: PromptField[]; confirmLabel?: string; tone?: "primary" | "danger" | "success";
};
export type PromptResult = Record<string, string>;

/**
 * Small modal used before a status / stage change that needs input (lost reason,
 * competitor, next contact date). With no fields it is a plain confirmation.
 * `ask()` resolves to the entered values, or null when cancelled.
 */
export function usePrompt(): [ReactNode, (cfg: PromptConfig) => Promise<PromptResult | null>] {
  const [cfg, setCfg] = useState<PromptConfig | null>(null);
  const resolver = useRef<((v: PromptResult | null) => void) | null>(null);

  const ask = useCallback((c: PromptConfig) => new Promise<PromptResult | null>((resolve) => {
    resolver.current?.(null);
    resolver.current = resolve;
    setCfg(c);
  }), []);

  const close = useCallback((v: PromptResult | null) => {
    resolver.current?.(v);
    resolver.current = null;
    setCfg(null);
  }, []);

  return [cfg ? <PromptModal key={cfg.title} cfg={cfg} onClose={close} /> : null, ask];
}

function PromptModal({ cfg, onClose }: { cfg: PromptConfig; onClose: (v: PromptResult | null) => void }) {
  const [values, setValues] = useState<PromptResult>(() => Object.fromEntries(cfg.fields.map((f) => [f.key, f.defaultValue ?? ""])));
  const [error, setError] = useState("");
  const firstRef = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);
  const confirmRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    (firstRef.current ?? confirmRef.current)?.focus();
    const onKey = (e: globalThis.KeyboardEvent) => { if (e.key === "Escape") onClose(null); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  function submit(e: FormEvent) {
    e.preventDefault();
    const missing = cfg.fields.find((f) => f.required && !values[f.key]?.trim());
    if (missing) { setError(`${missing.label} is required`); return; }
    onClose(Object.fromEntries(Object.entries(values).map(([k, v]) => [k, v.trim()])));
  }

  const inputCls = "w-full rounded-md border-0 bg-white px-3 py-2 text-sm text-slate-900 ring-1 ring-inset ring-slate-300 focus:ring-2 focus:ring-inset focus:ring-indigo-500";
  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-900/50 p-4" role="dialog" aria-modal="true" aria-label={cfg.title}
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(null); }}>
      <form onSubmit={submit} className="w-full max-w-md rounded-xl bg-white p-5 shadow-2xl">
        <h3 className="text-base font-semibold text-slate-900">{cfg.title}</h3>
        {cfg.message && <p className="mt-1 text-sm text-slate-500">{cfg.message}</p>}
        {error && <p className="mt-3 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200">{error}</p>}
        <div className="mt-4 space-y-3">
          {cfg.fields.map((f, i) => (
            <label key={f.key} className="block">
              <span className="mb-1 block text-xs font-medium text-slate-600">{f.label}{f.required ? " *" : ""}</span>
              {f.type === "textarea" ? (
                <textarea rows={3} value={values[f.key]} placeholder={f.placeholder} className={inputCls}
                  ref={i === 0 ? (el) => { firstRef.current = el; } : undefined}
                  onKeyDown={(e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) submit(e as unknown as FormEvent); }}
                  onChange={(e) => setValues((s) => ({ ...s, [f.key]: e.target.value }))} />
              ) : (
                <input type={f.type === "date" ? "date" : "text"} value={values[f.key]} placeholder={f.placeholder} className={inputCls}
                  ref={i === 0 ? (el) => { firstRef.current = el; } : undefined}
                  onChange={(e) => setValues((s) => ({ ...s, [f.key]: e.target.value }))} />
              )}
            </label>
          ))}
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <Button variant="secondary" onClick={() => onClose(null)}>Cancel</Button>
          <button ref={confirmRef} type="submit"
            className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-2 text-sm font-medium text-white focus:outline-none focus:ring-2 focus:ring-indigo-300 ${cfg.tone === "danger" ? "bg-rose-600 hover:bg-rose-700" : cfg.tone === "success" ? "bg-emerald-600 hover:bg-emerald-700" : "bg-indigo-600 hover:bg-indigo-700"}`}>
            {cfg.confirmLabel ?? "Confirm"}
          </button>
        </div>
      </form>
    </div>
  );
}
