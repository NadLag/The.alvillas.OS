import type { NextRequest } from "next/server";
import { nativeGuestHubVisit } from "../native-visit";

export function POST(request: NextRequest) {
  return nativeGuestHubVisit(request);
}
