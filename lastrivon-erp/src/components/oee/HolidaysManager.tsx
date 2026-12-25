"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { CalendarPlus, ChevronLeft, ChevronRight, Pencil, Plus, Trash2 } from "lucide-react";
import { Button, Card, Field, Input, td, th } from "@/components/ui";
import { longDayLabel } from "@/lib/oee";
import { errorText, send } from "./send";

export type HolidayRow = { id: number; date: string; name: string };

/** Holiday calendar for one year: add, rename / move, delete, and add the fixed national holidays. */
export function HolidaysManager({ year, holidays, canWrite }: { year: number; holidays: HolidayRow[]; canWrite: boolean }) {
  const router = useRouter();
  const [date, setDate] = useState("");
  const [name, setName] = useState("");
  const [edit, setEdit] = useState<{ id: number; date: string; name: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [info, setInfo] = useState("");

  async function run(fn: () => Promise<unknown>, after?: () => void) {
    setBusy(true);
    setError("");
    setInfo("");
    try {
      await fn();
      after?.();
      router.refresh();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  const add = (e: React.FormEvent) => {
    e.preventDefault();
    const added = date;
    void run(() => send("/api/holidays", "POST", { date, name }), () => {
      setDate("");
      setName("");
      // A date in another year is saved but not listed on this page; say where it went.
      const y = Number(added.slice(0, 4));
      if (y && y !== year) setInfo(`Added to ${y}. Use the arrows above the list to see the ${y} calendar.`);
    });
  };

  const national = () => run(async () => {
    const r = await send<{ created: number; skipped: number }>("/api/holidays/national", "POST", { year });
    setInfo(r.created ? `Added ${r.created} national holiday(s)${r.skipped ? `; ${r.skipped} were already there` : ""}.` : "Republic Day, Independence Day and Gandhi Jayanti are already in the calendar.");
  });

  const yearNav = (
    <div className="flex items-center gap-1 text-sm">
      <Link href={`/shifts?tab=holidays&year=${year - 1}`} className="rounded p-1 text-slate-500 hover:bg-slate-100" aria-label={`Holidays ${year - 1}`}><ChevronLeft className="h-4 w-4" /></Link>
      <span className="min-w-12 text-center font-semibold tabular-nums text-slate-800">{year}</span>
      <Link href={`/shifts?tab=holidays&year=${year + 1}`} className="rounded p-1 text-slate-500 hover:bg-slate-100" aria-label={`Holidays ${year + 1}`}><ChevronRight className="h-4 w-4" /></Link>
    </div>
  );

  return (
    <div className="grid gap-4 lg:grid-cols-3">
      <Card title={`Holidays ${year}`} actions={yearNav} className="lg:col-span-2">
        <div className="-m-4 overflow-x-auto">
          <table className="w-full border-collapse">
            <thead>
              <tr>
                <th className={th}>Date</th>
                <th className={th}>Holiday</th>
                {canWrite && <th className={`${th} relative`}><span className="sr-only">Actions</span></th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {holidays.length === 0 && (
                <tr><td colSpan={canWrite ? 3 : 2} className="px-3 py-8 text-center text-sm text-slate-500">No holidays for {year} yet.</td></tr>
              )}
              {holidays.map((h) => (
                <tr key={h.id}>
                  {edit?.id === h.id ? (
                    <>
                      <td className={td}><Input type="date" value={edit.date} onChange={(e) => setEdit({ ...edit, date: e.target.value })} aria-label="Date" /></td>
                      <td className={td}><Input value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} maxLength={100} aria-label="Holiday name" /></td>
                      <td className={`${td} whitespace-nowrap text-right`}>
                        <div className="flex justify-end gap-1">
                          <Button size="sm" disabled={busy} onClick={() => run(() => send(`/api/holidays/${h.id}`, "PUT", { date: edit.date, name: edit.name }), () => setEdit(null))}>Save</Button>
                          <Button size="sm" variant="ghost" onClick={() => setEdit(null)}>Cancel</Button>
                        </div>
                      </td>
                    </>
                  ) : (
                    <>
                      <td className={`${td} whitespace-nowrap tabular-nums`}>{longDayLabel(h.date)}</td>
                      <td className={`${td} font-medium text-slate-900`}>{h.name}</td>
                      {canWrite && (
                        <td className={`${td} whitespace-nowrap text-right`}>
                          <div className="flex justify-end gap-1">
                            <Button size="sm" variant="ghost" onClick={() => setEdit({ id: h.id, date: h.date, name: h.name })} title="Edit"><Pencil className="h-3.5 w-3.5" /></Button>
                            <Button size="sm" variant="ghost" disabled={busy} title="Delete"
                              onClick={() => { if (window.confirm(`Delete ${h.name} (${longDayLabel(h.date)})?`)) void run(() => send(`/api/holidays/${h.id}`, "DELETE")); }}>
                              <Trash2 className="h-3.5 w-3.5" />
                            </Button>
                          </div>
                        </td>
                      )}
                    </>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <div className="space-y-4">
        {canWrite && (
          <Card title="Add a holiday">
            <form onSubmit={add} className="space-y-3">
              <Field label="Date"><Input type="date" value={date} onChange={(e) => setDate(e.target.value)} required /></Field>
              <Field label="Name"><Input value={name} onChange={(e) => setName(e.target.value)} maxLength={100} required placeholder="Diwali (Laxmi Puja)" /></Field>
              <div className="flex flex-wrap gap-2">
                <Button type="submit" disabled={busy}><Plus className="h-3.5 w-3.5" /> Add</Button>
                <Button variant="secondary" disabled={busy} onClick={national} title="Republic Day, Independence Day and Gandhi Jayanti">
                  <CalendarPlus className="h-3.5 w-3.5" /> National holidays {year}
                </Button>
              </div>
            </form>
          </Card>
        )}
        {(error || info) && <p className={`text-sm ${error ? "text-rose-600" : "text-emerald-700"}`}>{error || info}</p>}
        <Card title="How holidays are used">
          <ul className="list-disc space-y-1 pl-4 text-sm text-slate-600">
            <li>No production log is expected on a holiday, so it does not count as a missing machine-shift in the OEE report.</li>
            <li>Logging production on a holiday is allowed (overtime); the form shows a reminder.</li>
            <li>Festival dates move every year (Diwali, Holi, Ganesh Chaturthi): add them by hand.</li>
          </ul>
        </Card>
      </div>
    </div>
  );
}
