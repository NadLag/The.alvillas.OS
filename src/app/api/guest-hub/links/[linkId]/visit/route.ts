import type { NextRequest } from "next/server";
import { nativeGuestHubVisit } from "../../../native-visit";

export async function POST(request: NextRequest, { params }: { params: Promise<{ linkId: string }> }) {
  return nativeGuestHubVisit(request, (await params).linkId);
}
