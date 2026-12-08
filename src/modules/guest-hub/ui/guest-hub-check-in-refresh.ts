"use client";

import { createContext } from "react";
import type { GuestHubCheckInRequirement } from "@/platform/config/guest-hub-check-in-policy";

export const GuestHubCheckInRefresh = createContext<(...forms: GuestHubCheckInRequirement[]) => void>(() => {});
