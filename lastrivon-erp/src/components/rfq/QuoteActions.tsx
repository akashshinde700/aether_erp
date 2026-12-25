"use client";

import Link from "next/link";
import { Ban, Pencil, Undo2, Trash2 } from "lucide-react";
import { ConfirmButton, ReasonButton } from "./dialogs";

/** Revise / withdraw / reject / reinstate one supplier quote while its RFQ is open. */
export function QuoteActions({ rfqId, quoteId, number, partyName, status, manuallyRejected, rfqOpen, canWrite }: {
  rfqId: number;
  quoteId: number;
  number: string;
  partyName: string;
  status: string;
  manuallyRejected: boolean;
  rfqOpen: boolean;
  canWrite: boolean;
}) {
  if (!canWrite || !rfqOpen) return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Link href={`/rfqs/${rfqId}/quotes/${quoteId}?edit=1`} className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-indigo-700">
        <Pencil className="h-4 w-4" />Revise quote
      </Link>
      {status === "RECEIVED" && (
        <ReasonButton label="Reject" icon={<Ban className="h-4 w-4" />} title={`Reject ${number}`} endpoint={`/api/supplier-quotes/${quoteId}/reject`}
          placeholder="e.g. does not meet the specification, no test certificate" confirmLabel="Reject quote"
          message={<p>A rejected quote stays on record but is not ranked or awarded. You can reinstate it later.</p>} />
      )}
      {manuallyRejected && (
        <ConfirmButton label="Reinstate" icon={<Undo2 className="h-4 w-4" />} endpoint={`/api/supplier-quotes/${quoteId}/reinstate`} confirmLabel="Reinstate"
          message={<p>Reinstate {number} so it is ranked and can be awarded again?</p>} />
      )}
      <ConfirmButton label="Withdraw" icon={<Trash2 className="h-4 w-4" />} variant="ghost" danger method="DELETE" endpoint={`/api/supplier-quotes/${quoteId}`}
        confirmLabel="Withdraw quote" redirectTo={`/rfqs/${rfqId}`}
        message={<p>Withdraw {number} from {partyName}? The quote is deleted and the supplier goes back to “invited”.</p>} />
    </div>
  );
}
