import "server-only";
import { cache } from "react";
import { auth } from "./session";

// One session validation per React server render. Mutations, route handlers and
// later requests still validate the session and current grants independently.
export const renderSession = cache(async () => auth());
