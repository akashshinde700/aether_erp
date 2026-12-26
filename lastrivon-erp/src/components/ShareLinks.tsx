import { headers } from "next/headers";
import { Mail, MessageCircle } from "lucide-react";
import { whatsappNumber } from "@/lib/partyMaster";
import { shareLinks } from "@/lib/salesPrint";

/** The app origin for links sent outside the app: APP_ORIGIN (first entry), else this request's host. */
async function appOrigin(): Promise<string> {
  const configured = (process.env.APP_ORIGIN ?? "").split(",").map((s) => s.trim()).find(Boolean);
  if (configured) {
    try {
      return new URL(configured).origin;
    } catch {
      /* fall back to the request host */
    }
  }
  const h = await headers();
  const host = h.get("x-forwarded-host")?.split(",")[0]?.trim() || h.get("host")?.trim() || "localhost:3000";
  const proto = h.get("x-forwarded-proto")?.split(",")[0]?.trim() === "https" ? "https" : host.startsWith("localhost") ? "http" : "https";
  return `${proto}://${host}`;
}

const cls = "inline-flex items-center gap-1.5 rounded-md bg-white px-3 py-2 text-sm font-medium ring-1 ring-slate-300 hover:bg-slate-50";

/**
 * Round 6: "Email" (mailto: the party's email, subject and a body with the print link) and
 * "WhatsApp" (wa.me/<party mobile>) share links for a document. A link whose contact is missing
 * is shown disabled with the reason as its title.
 */
export async function ShareLinks({
  docLabel, number, printPath, party, companyName, amount,
}: {
  docLabel: string;
  number: string;
  printPath: string;
  party: { name: string; email?: string | null; mobile?: string | null; phone?: string | null };
  companyName?: string | null;
  amount?: string | null;
}) {
  const printUrl = `${await appOrigin()}${printPath}`;
  const links = shareLinks(
    { docLabel, number, partyName: party.name, email: party.email, phone: party.mobile || party.phone, printUrl, companyName, amount },
    whatsappNumber,
  );
  return (
    <div className="flex items-center gap-2" data-testid="share-links">
      {links.mailto ? (
        <a href={links.mailto} className={`${cls} text-slate-700`} aria-label={`Email ${docLabel.toLowerCase()} ${number} to ${party.name}`}>
          <Mail className="h-3.5 w-3.5" aria-hidden="true" /> Email
        </a>
      ) : (
        <span className={`${cls} cursor-not-allowed text-slate-400`} title={`${party.name} has no email address on file`} aria-disabled="true">
          <Mail className="h-3.5 w-3.5" aria-hidden="true" /> Email
        </span>
      )}
      {links.whatsapp ? (
        <a href={links.whatsapp} target="_blank" rel="noopener noreferrer" className={`${cls} text-emerald-700`}
          aria-label={`Send ${docLabel.toLowerCase()} ${number} to ${party.name} on WhatsApp`}>
          <MessageCircle className="h-3.5 w-3.5" aria-hidden="true" /> WhatsApp
        </a>
      ) : (
        <span className={`${cls} cursor-not-allowed text-slate-400`} title={`${party.name} has no mobile number on file`} aria-disabled="true">
          <MessageCircle className="h-3.5 w-3.5" aria-hidden="true" /> WhatsApp
        </span>
      )}
    </div>
  );
}
