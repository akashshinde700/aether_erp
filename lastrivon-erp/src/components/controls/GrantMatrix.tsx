"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Badge, Button, Input, Select } from "@/components/ui";
import { fmtMoney } from "@/lib/format";
import type { GrantKey } from "@/lib/grantsMeta";
import type { Persona } from "./meta";

export type MatrixUser = { id: number; name: string; email: string; role: string; isActive: boolean; implicit: boolean; eligible: boolean };
export type MatrixGrantRow = { id: number; userId: number; grant: GrantKey; limitAmount: number | null; grantedByName: string | null };
export type MatrixGrant = { key: GrantKey; label: string; hint: string };

const ROLE_LABEL: Record<string, string> = {
  ADMIN: "Admin", MANAGER: "Manager", STAFF: "Staff", PROJECT_ENGINEER: "Project Engineer", DEPARTMENT_HEAD: "Department Head", OPERATOR: "Operator",
};

async function send(url: string, method: "POST" | "DELETE", body?: unknown): Promise<Record<string, unknown>> {
  const res = await fetch(url, { method, headers: body ? { "Content-Type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(String(data.error || `Request failed (${res.status})`));
  return data;
}

/** settings/approvers: who holds which approval right. Editable only for ADMIN (`canEdit`). */
export function GrantMatrix({
  users, rows, grants, personas, companyPoLimit, canEdit,
}: {
  users: MatrixUser[]; rows: MatrixGrantRow[]; grants: MatrixGrant[]; personas: readonly Persona[]; companyPoLimit: number | null; canEdit: boolean;
}) {
  const router = useRouter();
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [limitEdit, setLimitEdit] = useState<{ userId: number; value: string } | null>(null);
  const [persona, setPersona] = useState<{ userId: string; key: string; limit: string }>({ userId: "", key: "", limit: "" });

  const byUser = useMemo(() => {
    const m = new Map<number, Map<GrantKey, MatrixGrantRow>>();
    for (const r of rows) {
      const inner = m.get(r.userId) ?? new Map<GrantKey, MatrixGrantRow>();
      inner.set(r.grant, r);
      m.set(r.userId, inner);
    }
    return m;
  }, [rows]);

  const shown = users.filter((u) => {
    const s = q.trim().toLowerCase();
    return !s || `${u.name} ${u.email} ${ROLE_LABEL[u.role] ?? u.role}`.toLowerCase().includes(s);
  });
  const eligible = users.filter((u) => u.eligible);
  const presetPersonas = personas.filter((p) => p.grants.length > 0);
  const chosen = presetPersonas.find((p) => p.key === persona.key);

  async function run(key: string, fn: () => Promise<string | null>) {
    setBusy(key);
    setError("");
    setNotice("");
    try {
      const msg = await fn();
      if (msg) setNotice(msg);
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setBusy(null);
    }
  }

  function toggle(u: MatrixUser, g: MatrixGrant, row: MatrixGrantRow | undefined) {
    if (row) {
      if (!window.confirm(`Remove the ${g.label} right from ${u.name}?`)) return;
      void run(`${u.id}:${g.key}`, async () => {
        await send(`/api/user-grants/${row.id}`, "DELETE");
        return `${g.label} removed from ${u.name}.`;
      });
    } else {
      void run(`${u.id}:${g.key}`, async () => {
        await send("/api/user-grants", "POST", { userId: u.id, grant: g.key });
        return `${u.name} now holds ${g.label}${g.key === "APPROVE_PO" ? " (no personal limit — set one below the checkbox if needed)" : ""}.`;
      });
    }
  }

  function saveLimit(u: MatrixUser) {
    if (!limitEdit) return;
    const raw = limitEdit.value.trim();
    const amount = raw === "" ? null : Number(raw);
    if (amount !== null && (!Number.isFinite(amount) || amount <= 0)) {
      setError("The PO limit must be more than ₹0, or empty for no personal limit");
      return;
    }
    void run(`${u.id}:limit`, async () => {
      await send("/api/user-grants", "POST", { userId: u.id, grant: "APPROVE_PO", limitAmount: amount });
      setLimitEdit(null);
      return `${u.name}'s PO approval limit is now ${amount === null ? "uncapped (company limit still applies)" : fmtMoney(amount)}.`;
    });
  }

  function applyPersona() {
    const user = eligible.find((u) => String(u.id) === persona.userId);
    if (!user || !chosen) return;
    const limit = persona.limit.trim();
    if (limit !== "" && (!Number.isFinite(Number(limit)) || Number(limit) <= 0)) {
      setError("The PO limit must be more than ₹0, or empty for no personal limit");
      return;
    }
    const hasPo = chosen.grants.includes("APPROVE_PO");
    const capText = hasPo ? ` The PO approval limit becomes ${limit === "" ? "no personal limit (the company limit still applies)" : fmtMoney(Number(limit))}.` : "";
    if (!window.confirm(`Set up ${user.name} as ${chosen.label}? This adds: ${chosen.grants.map((g) => grants.find((x) => x.key === g)?.label ?? g).join(", ")}. Other rights are kept.${capText}`)) return;
    void run("persona", async () => {
      // An empty limit is sent as null (no personal cap); omitting it would apply the persona default.
      const data = await send("/api/user-grants/persona", "POST", {
        userId: user.id, persona: chosen.key, ...(hasPo ? { limitAmount: limit === "" ? null : Number(limit) } : {}),
      });
      setPersona({ userId: "", key: "", limit: "" });
      return `${user.name} is set up as ${chosen.label}.${data.warning ? ` Note: ${String(data.warning)}` : ""}`;
    });
  }

  return (
    <div className="space-y-4">
      {error && <p className="rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200" role="alert">{error}</p>}
      {notice && <p className="rounded-md bg-emerald-50 px-3 py-2 text-sm text-emerald-700 ring-1 ring-emerald-200" role="status">{notice}</p>}

      {canEdit && (
        <section className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200" aria-labelledby="persona-head">
          <h2 id="persona-head" className="text-sm font-semibold text-slate-800">Apply a persona preset</h2>
          <p className="mt-0.5 text-xs text-slate-500">Adds the persona&apos;s approval rights to a Staff, Project Engineer or Department Head user. Rights the user already holds are kept.</p>
          {eligible.length === 0 ? (
            <p className="mt-3 text-sm text-slate-500">No active Staff, Project Engineer or Department Head users yet — <a className="text-indigo-700 underline" href="/users">add a user</a> first.</p>
          ) : (
            <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-[1fr_1fr_160px_auto] sm:items-end">
              <label className="block">
                <span className="mb-1 block text-xs font-medium text-slate-600">User</span>
                <Select value={persona.userId} onChange={(e) => setPersona((p) => ({ ...p, userId: e.target.value }))}>
                  <option value="">Select a user…</option>
                  {eligible.map((u) => <option key={u.id} value={u.id}>{u.name} · {ROLE_LABEL[u.role] ?? u.role}</option>)}
                </Select>
              </label>
              <label className="block">
                <span className="mb-1 block text-xs font-medium text-slate-600">Persona</span>
                <Select value={persona.key} onChange={(e) => {
                  const next = presetPersonas.find((p) => p.key === e.target.value);
                  setPersona((p) => ({ ...p, key: e.target.value, limit: next?.poLimit ? String(next.poLimit) : "" }));
                }}>
                  <option value="">Select a persona…</option>
                  {presetPersonas.map((p) => <option key={p.key} value={p.key}>{p.label}</option>)}
                </Select>
              </label>
              <label className="block">
                <span className="mb-1 block text-xs font-medium text-slate-600">PO limit (₹)</span>
                <Input type="number" min={1} step="any" inputMode="decimal" value={persona.limit} disabled={!chosen?.grants.includes("APPROVE_PO")}
                  placeholder={chosen?.grants.includes("APPROVE_PO") ? "No personal limit" : "—"} onChange={(e) => setPersona((p) => ({ ...p, limit: e.target.value }))} />
              </label>
              <Button onClick={applyPersona} disabled={!persona.userId || !chosen || busy === "persona"}>{busy === "persona" ? "Applying…" : "Apply persona"}</Button>
            </div>
          )}
          {chosen && <p className="mt-2 text-xs text-slate-500">{chosen.note}</p>}
        </section>
      )}

      <section className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200" aria-labelledby="matrix-head">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 px-4 py-3">
          <h2 id="matrix-head" className="text-sm font-semibold text-slate-800">Approval rights by user</h2>
          <div className="w-full sm:w-64">
            <Input type="search" placeholder="Search name, email or role…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search users" />
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="min-w-full border-collapse text-xs">
            <thead>
              <tr className="bg-slate-50 text-[10px] uppercase tracking-wide text-slate-500">
                <th className="sticky left-0 bg-slate-50 px-3 py-2 text-left">User</th>
                {grants.map((g) => <th key={g.key} className="px-2 py-2 text-center" title={g.hint}>{g.label}</th>)}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {shown.length === 0 && (
                <tr><td colSpan={grants.length + 1} className="px-3 py-8 text-center text-sm text-slate-400">No users match “{q}”.</td></tr>
              )}
              {shown.map((u) => {
                const held = byUser.get(u.id);
                return (
                  <tr key={u.id} className={u.isActive ? "" : "opacity-60"}>
                    <td className="sticky left-0 bg-white px-3 py-2 align-top">
                      <div className="font-medium text-slate-800">{u.name}</div>
                      <div className="text-[11px] text-slate-500">{u.email}</div>
                      <div className="mt-0.5 flex flex-wrap gap-1">
                        <Badge status="PLAIN" label={ROLE_LABEL[u.role] ?? u.role} />
                        {!u.isActive && <Badge status="INACTIVE" label="Inactive" />}
                      </div>
                    </td>
                    {u.implicit ? (
                      <td colSpan={grants.length} className="px-3 py-2 align-top text-slate-500">
                        Every approval right — implied by the {ROLE_LABEL[u.role]} role
                        {u.role === "MANAGER" && companyPoLimit !== null ? ` (PO approvals up to ${fmtMoney(companyPoLimit)}, the company limit)` : u.role === "ADMIN" ? " (never capped)" : ""}.
                      </td>
                    ) : !u.eligible ? (
                      <td colSpan={grants.length} className="px-3 py-2 align-top text-slate-400">
                        {!u.isActive ? "Inactive users hold no approval rights." : "Operators cannot hold approval rights."}
                        {held?.size ? (
                          <span>
                            {` Stored right${held.size === 1 ? "" : "s"} (no effect now, back in force if the user is reactivated or their role changes): `}
                            {[...held.values()].map((r) => {
                              const g = grants.find((x) => x.key === r.grant);
                              return (
                                <span key={r.id} className="mr-2 inline-flex items-center gap-1 text-slate-500">
                                  {g?.label ?? r.grant}
                                  {canEdit && g && (
                                    <button type="button" className="font-medium text-rose-700 hover:underline disabled:opacity-50" disabled={busy !== null}
                                      aria-label={`Revoke the stored ${g.label} right of ${u.name}`} onClick={() => toggle(u, g, r)}>
                                      revoke
                                    </button>
                                  )}
                                </span>
                              );
                            })}
                          </span>
                        ) : null}
                      </td>
                    ) : (
                      grants.map((g) => {
                        const row = held?.get(g.key);
                        const key = `${u.id}:${g.key}`;
                        return (
                          <td key={g.key} className="px-2 py-2 text-center align-top">
                            <input
                              type="checkbox"
                              className="h-4 w-4 accent-indigo-600"
                              checked={!!row}
                              disabled={!canEdit || busy !== null}
                              aria-label={`${g.label} for ${u.name}`}
                              data-testid={`grant-${u.id}-${g.key}`}
                              onChange={() => toggle(u, g, row)}
                            />
                            {busy === key && <div className="text-[10px] text-slate-400">saving…</div>}
                            {g.key === "APPROVE_PO" && row && (
                              limitEdit?.userId === u.id ? (
                                <div className="mt-1 flex items-center justify-center gap-1">
                                  <input type="number" min={1} step="any" inputMode="decimal" value={limitEdit.value} autoFocus
                                    className="w-24 rounded border border-slate-300 px-1 py-0.5 text-[11px]" aria-label={`PO limit for ${u.name}`}
                                    onChange={(e) => setLimitEdit({ userId: u.id, value: e.target.value })}
                                    onKeyDown={(e) => { if (e.key === "Enter") saveLimit(u); if (e.key === "Escape") setLimitEdit(null); }} />
                                  <button type="button" className="text-[11px] font-medium text-indigo-700" onClick={() => saveLimit(u)} disabled={busy !== null}>Save</button>
                                </div>
                              ) : (
                                <div className="mt-1 text-[10px] text-slate-500">
                                  {row.limitAmount === null ? "no personal limit" : `up to ${fmtMoney(row.limitAmount)}`}
                                  {canEdit && (
                                    <button type="button" className="ml-1 font-medium text-indigo-700" onClick={() => setLimitEdit({ userId: u.id, value: row.limitAmount === null ? "" : String(row.limitAmount) })}>
                                      edit
                                    </button>
                                  )}
                                </div>
                              )
                            )}
                          </td>
                        );
                      })
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="px-4 py-3 text-[11px] text-slate-400">
          Rights are checked afresh on every approval. The effective PO limit is the lower of the personal limit and the company limit
          {companyPoLimit !== null ? ` (${fmtMoney(companyPoLimit)})` : " (none set)"}.
        </p>
      </section>
    </div>
  );
}
