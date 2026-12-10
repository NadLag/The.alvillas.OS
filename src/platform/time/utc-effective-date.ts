import { z } from "zod";

/** An effective date entered in a UTC form has no offset in its HTML value. */
export const utcEffectiveDateSchema = z.preprocess(
  (value) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/u.test(value)
    ? `${value}Z`
    : value,
  z.coerce.date()
);
