import Link from "next/link";

export default function NotFound() {
  return (
    <main className="mx-auto flex min-h-[70vh] max-w-lg flex-col items-center justify-center gap-4 px-6 text-center">
      <div className="rounded-full bg-slate-100 px-3 py-1 text-xs font-semibold uppercase tracking-wide text-slate-600 ring-1 ring-slate-200">
        404
      </div>
      <h1 className="text-xl font-bold text-slate-900">Page or record not found</h1>
      <p className="text-sm text-slate-500">
        The link may be outdated, or the record was removed or is outside your access scope.
      </p>
      <Link
        href="/home"
        className="rounded-md bg-indigo-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-indigo-700"
      >
        Back to dashboard
      </Link>
    </main>
  );
}
