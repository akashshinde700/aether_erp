import { NextResponse } from "next/server";
import { getFreshSessionUser } from "@/lib/auth";

export async function GET() {
  const user = await getFreshSessionUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  return NextResponse.json({ user });
}
