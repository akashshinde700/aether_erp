import Link from "next/link";
import { Fragment } from "react";

/** A linked document number (e.g. "SO-26-00011" → /sales-orders/11), or "-" when absent. */
export function DocLink({ base, doc }: { base: string; doc: { id: number; number?: string | null; code?: string | null } | null | undefined }) {
  if (!doc) return <>-</>;
  return (
    <Link href={`${base}/${doc.id}`} className="text-indigo-700 hover:underline">
      {doc.number ?? doc.code ?? `#${doc.id}`}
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
