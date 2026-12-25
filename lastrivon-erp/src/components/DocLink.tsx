import Link from "next/link";
import { Fragment } from "react";

/**
 * A linked document number (e.g. "SO-26-00011" → /sales-orders/11), or "-" when absent.
 * `open={false}` shows the number as plain text, for a viewer who cannot open the target page.
 */
export function DocLink({ base, doc, open = true }: { base: string; doc: { id: number; number?: string | null; code?: string | null } | null | undefined; open?: boolean }) {
  if (!doc) return <>-</>;
  const label = doc.number ?? doc.code ?? `#${doc.id}`;
  if (!open) return <>{label}</>;
  return (
    <Link href={`${base}/${doc.id}`} className="text-indigo-700 hover:underline">
      {label}
    </Link>
  );
}

/** Comma-separated linked document numbers, or "-" for an empty list. */
export function DocLinks({ base, docs }: { base: string; docs: { id: number; number?: string | null }[] }) {
  if (!docs.length) return <>-</>;
  return (
    <>
      {docs.map((d, i) => (
        <Fragment key={d.id}>
          {i > 0 && ", "}
          <DocLink base={base} doc={d} />
        </Fragment>
      ))}
    </>
  );
}
