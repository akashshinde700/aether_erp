/** Skeleton shown inside the dashboard layout while a page's server data loads. */
export default function DashboardLoading() {
  return (
    <div aria-busy="true" aria-live="polite" className="animate-pulse">
      <span className="sr-only">Loading…</span>
      <div className="mb-5 flex items-end justify-between">
        <div className="space-y-2">
          <div className="h-5 w-48 rounded bg-slate-200" />
          <div className="h-3 w-80 max-w-full rounded bg-slate-100" />
        </div>
        <div className="h-9 w-28 rounded-md bg-slate-200" />
      </div>
      <div className="mb-3 flex gap-2">
        <div className="h-9 w-64 max-w-full rounded-md bg-slate-100" />
        <div className="h-9 w-24 rounded-md bg-slate-100" />
      </div>
      <div className="overflow-hidden rounded-lg bg-white ring-1 ring-slate-200">
        <div className="h-9 bg-slate-50" />
        {Array.from({ length: 8 }, (_, i) => (
          <div key={i} className="flex gap-4 border-t border-slate-100 px-3 py-3">
            <div className="h-3 w-24 rounded bg-slate-100" />
            <div className="h-3 flex-1 rounded bg-slate-100" />
            <div className="h-3 w-20 rounded bg-slate-100" />
            <div className="h-3 w-16 rounded bg-slate-100" />
          </div>
        ))}
      </div>
    </div>
  );
}
