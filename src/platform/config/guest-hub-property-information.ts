import { z } from "zod";
import { guestHubPropertyInformationSchema } from "./guest-hub-disclosed-information";

export const guestHubPropertyInformationKey = "guest_hub.property_information";
export { guestHubPropertyInformationSchema };

export const guestHubStoredPropertyInformationSchema = z.object({
  encrypted: z.string().min(1).max(30_000).regex(/^[a-zA-Z0-9_-]+$/u)
}).strict();

export type GuestHubPropertyInformation = z.infer<typeof guestHubPropertyInformationSchema>;
