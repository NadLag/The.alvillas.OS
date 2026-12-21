import {readBoundedResponseBytes} from "@/platform/http/read-exact-response";

export const guestHubResponseMaxBytes = 262144;

export function privateGuestVisit(response: Response, path: string) {
 const cache = response.headers.get("cache-control")?.toLowerCase().split(",").map(value => value.trim());
 return response.status === 200 && !response.redirected && response.url === location.origin + "/api/guest-hub/" + path &&
  cache?.includes("private") && cache.includes("no-store");
}

export async function readGuestJson(response: Response): Promise<unknown> {
 const bytes=await readBoundedResponseBytes(response,guestHubResponseMaxBytes);
 try { return JSON.parse(new TextDecoder("utf8",{fatal:true}).decode(bytes)) as unknown; }
 finally { bytes.fill(0); }
}
export type GuestHubBrowserState="loading"|"ready"|"uncertain"|"forbidden"|"offline"|"validation"|"conflict"|"configuration_unavailable"|"rate_limited"|"link_unavailable"|"unavailable";
export class GuestHubBrowserError extends Error{constructor(readonly state:GuestHubBrowserState){super(state);}}
export class GuestHubBrowserValidationError extends GuestHubBrowserError{constructor(readonly fields:Readonly<Record<string,string>>){super("validation");}}
type Options={validationFields?:(value:unknown)=>Readonly<Record<string,string>>|null;binary?:Uint8Array;initialVisit?:Promise<Response|null>};
const nativeErrors = ["validation", "conflict", "configuration_unavailable", "rate_limited", "link_unavailable"] as const;
export async function guestHubRequest(path:string,input:unknown,signal:AbortSignal,scope?:string,options?:Options):Promise<unknown>{
 const binary=options?.binary,mutation=binary!==undefined||path==="issue/admit"||path==="revoke/admit"||path==="agreement/release/admit"||path==="delivery/admit"||/^(?:profile|stay-details|identity-documents|house-rules|service-orders)\/grant\/admit$|^links\/[a-f0-9-]{36}\/(?:profile|stay-details|identity-documents|house-rules|service-orders|agreement)\/admit$|^links\/[a-f0-9-]{36}\/identity-documents\/[a-f0-9-]{36}\/files\/[a-f0-9-]{36}\/(?:admit|complete)$/u.test(path);
 try{
  const jsonPath=/^(?:issue\/(?:review|admit|recover)|revoke\/(?:review|admit|recover)|directory|visit|delivery\/(?:review|admit)|agreement\/history|agreement\/release\/(?:status|choices|review|admit|recover)|house-rules\/history|(?:profile|stay-details|identity-documents|house-rules|service-orders)\/grant\/(?:status|review|admit|recover)|links\/[a-f0-9-]{36}\/(?:visit|(?:profile|stay-details|identity-documents|house-rules|service-orders|agreement)\/(?:view|review|admit|recover)|service-orders\/(?:status|grocery-list)|identity-documents\/[a-f0-9-]{36}\/files\/[a-f0-9-]{36}\/(?:status|admit|complete)))$/u;
  const binaryPath=/^links\/[a-f0-9-]{36}\/identity-documents\/[a-f0-9-]{36}\/files\/[a-f0-9-]{36}\/(?:upload|parts\/(?:0|[1-9]\d*))$/u;
  if(binary===undefined?!jsonPath.test(path):scope!==undefined||!binaryPath.test(path))throw new GuestHubBrowserError("validation");
  const response=await (path==="visit"&&!scope&&binary===undefined&&options?.initialVisit ? options.initialVisit :
    fetch("/api/guest-hub/"+path,{method:"POST",credentials:"same-origin",cache:"no-store",redirect:"error",signal,headers:{"content-type":binary===undefined?"application/json":"application/octet-stream",...scope?{"x-alvillas-guest-hub-scope":scope}:{}},body:binary===undefined?JSON.stringify(input):new Uint8Array(binary)}));
  if(!response)throw new GuestHubBrowserError(navigator.onLine?"unavailable":"offline");
  if(response.status===401||response.status===403){await response.body?.cancel().catch(()=>undefined);throw new GuestHubBrowserError("forbidden");}
  // The closed three-language processing notice may contain 30 paragraphs of 240 Unicode characters.
  if(response.ok && (path==="visit" || path.endsWith("/visit")) && !privateGuestVisit(response,path)){
   void response.body?.cancel().catch(()=>undefined);
   throw new GuestHubBrowserError("unavailable");
  }
  const value=await readGuestJson(response);
  if(!response.ok){const error=value&&typeof value==="object"&&"error" in value?nativeErrors.find(code=>code===value.error):undefined;if(error){const fields=error==="validation"?options?.validationFields?.(value):null;if(fields)throw new GuestHubBrowserValidationError(fields);throw new GuestHubBrowserError(error);}throw new GuestHubBrowserError(mutation?"uncertain":"unavailable");}
  if(!response.headers.get("content-type")?.includes("application/json"))throw new GuestHubBrowserError(mutation?"uncertain":"unavailable");return value;
 }catch(error){if(error instanceof GuestHubBrowserError)throw error;if(signal.aborted)throw error;throw new GuestHubBrowserError(mutation?"uncertain":typeof navigator!=="undefined"&&!navigator.onLine?"offline":"unavailable");}
}
