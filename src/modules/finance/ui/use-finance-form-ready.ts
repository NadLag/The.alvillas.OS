"use client";

import { useSyncExternalStore } from "react";

const subscribe = () => () => {};
const clientReady = () => true;
const serverReady = () => false;

// Keep a native submit from racing the client-side validation and review handlers.
export function useFinanceFormReady() {
  return useSyncExternalStore(subscribe, clientReady, serverReady);
}
