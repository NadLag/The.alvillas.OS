import {z} from "zod";
import {localClockLabel} from "@/platform/time/local-instant";
import {guestHubPublicPhotoOrigin, guestHubPublicPhotoUrl} from "./guest-hub-public-view";

export const guestHubPresentationPolicyKey="guest_hub.presentation";
export {guestHubHomeSchema} from "./guest-hub-public-view";
export const guestHubPresentationPolicySchema=z.object({source:z.literal("NATIVE_GUEST_STAY_PRESENTATION"),public_image_origins:z.array(z.string().max(500).refine(value=>{try{guestHubPublicPhotoOrigin(value);return true;}catch{return false;}})).max(30)}).strict().superRefine((value,context)=>{const normalized:string[]=[];for(const origin of value.public_image_origins){try{normalized.push(guestHubPublicPhotoOrigin(origin));}catch{/* The origin validator already records this invalid entry. */}}if(new Set(normalized).size!==normalized.length)context.addIssue({code:"custom",path:["public_image_origins"],message:"distinct_public_image_origins_required"});});
export type GuestHubPresentationPolicy=z.infer<typeof guestHubPresentationPolicySchema>;

/** Original private/signed URLs never become public merely because a property contains them. */
export function guestHubPublicPhoto(raw:unknown,policy:GuestHubPresentationPolicy|null){
 if(!policy||!Array.isArray(raw))return null;const origins=new Set(policy.public_image_origins.map(guestHubPublicPhotoOrigin));
 for(const candidate of raw.slice(0,30)){if(typeof candidate!=="string"||candidate.length>2000)continue;try{const url=guestHubPublicPhotoUrl(candidate);if(!origins.has(url.origin))continue;return url.href;}catch{/* Unsafe or unapproved property media is omitted. */}}
 return null;
}

/** Calendar presentation reports dates; it never asserts form completion or operational check-in. */
export function guestHubCalendarStage(checkIn:string,checkOut:string,timezone:string,now:Date){
 z.iso.date().parse(checkIn);z.iso.date().parse(checkOut);if(checkOut<=checkIn)throw Error("actual_guest_stay_interval_required");
 const today=localClockLabel(now.toISOString(),timezone).slice(0,10);
 return today<checkIn?"UPCOMING":today===checkIn?"ARRIVAL_DAY":today<checkOut?"STAY_DAYS":today===checkOut?"DEPARTURE_DAY":"PAST";
}
