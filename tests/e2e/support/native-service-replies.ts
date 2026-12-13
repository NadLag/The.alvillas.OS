import type {IncomingHttpHeaders} from "node:http";
import type {APIResponse,Page,Route} from "@playwright/test";
import {forwardBrowserPostOnce} from "./forward-browser-post";

type NativeReply = Pick<APIResponse, "body" | "headers" | "json" | "ok" | "status" | "text">;

async function captureOnFreshConnection(route: Route): Promise<NativeReply> {
 const request = route.request();
 let body: Buffer = Buffer.alloc(0), received: Readonly<IncomingHttpHeaders> = {};
 const status = await forwardBrowserPostOnce({
  url: () => request.url(), method: () => request.method(), postDataBuffer: () => request.postDataBuffer(),
  allHeaders: async () => ({ ...await request.allHeaders(), "accept-encoding": "identity" }),
 }, (bytes, headers) => { body = bytes; received = headers; });
 if (received["content-encoding"] && received["content-encoding"] !== "identity") {
  throw Error("The native private reply must use identity encoding");
 }
 const headers: Record<string, string> = {};
 for (const [name, value] of Object.entries(received)) {
  if (value === undefined || ["connection", "keep-alive", "transfer-encoding"].includes(name)) continue;
  headers[name] = Array.isArray(value) ? value.join(name === "set-cookie" ? "\n" : ", ") : value;
 }
 await route.fulfill({status, headers, body});
 return {
  status: () => status, ok: () => status >= 200 && status < 300, headers: () => ({...headers}),
  body: () => Promise.resolve(Buffer.from(body)), text: () => Promise.resolve(body.toString("utf8")),
  json: () => Promise.resolve(JSON.parse(body.toString("utf8")) as unknown),
 };
}

async function captureWithPlaywright(route: Route): Promise<APIResponse> {
 const original = await route.fetch({maxRetries:0,maxRedirects:0});
 await original.body();
 await route.fulfill({response:original});
 return original;
}

/** Keep the original HTTP reply available after the client cancels a completed read.
 * Forward each observed browser POST once, with its actual cookies and headers;
 * return that exact server response to the UI without changing its body or status. */
export async function nativeServiceReplies(page:Page,family:"catalog"|"orders",freshConnectionFor?:"financial"|"chefTask"){
 const path = family==="catalog" ? "/api/services/catalog/" : "/api/services/orders/";
 return observeNativeReplies<NativeReply>(page, path, (route, operation) =>
  operation===freshConnectionFor ? captureOnFreshConnection(route) : captureWithPlaywright(route));
}
export async function nativePrivateReplies(page:Page,path:"/api/services/catalog/"|"/api/services/orders/"|"/api/inventory/items/"|"/api/inventory/locations/"|"/api/inventory/movements/"|"/api/inventory/stock/"|"/api/inventory/reorder/"|"/api/inventory/stocktakes/"|"/api/inventory/purchases/"|"/api/inventory/stays/"|"/api/inventory/procurement/"|"/api/inventory/linen/"|"/api/inventory/laundry/"|"/api/inventory/supplier-prices/"|"/api/inventory/expected-laundry/"|"/api/inventory/actual-laundry/"|"/api/maintenance/issues/"|"/api/maintenance/work-orders/"){
 return observeNativeReplies(page, path, captureWithPlaywright);
}

async function observeNativeReplies<Reply>(page: Page, path: string, capture: (route: Route, operation: string) => Promise<Reply>) {
 const pending=new Map<string,{resolve:(response:Reply)=>void;reject:(error:unknown)=>void}>();
 await page.route("**"+path+"*",async route=>{
  const request=route.request(),url=new URL(request.url()),operation=url.pathname.slice(path.length),consumer=pending.get(operation);
  if(request.method()!=="POST"||!consumer||!["127.0.0.1","localhost","[::1]"].includes(url.hostname)){await route.continue();return;}
  pending.delete(operation);
  try{consumer.resolve(await capture(route, operation));}catch(error){consumer.reject(error);throw error;}
 });
 page.once("close",()=>{for(const consumer of pending.values())consumer.reject(Error("The native service page closed"));pending.clear();});
 return(operation:string)=>new Promise<Reply>((resolve,reject)=>{
  if(pending.has(operation)){reject(Error("A native service reply is already pending"));return;}
  const timeout=setTimeout(()=>{pending.delete(operation);reject(Error("The actual native service reply was not observed"));},30000);
  pending.set(operation,{resolve:response=>{clearTimeout(timeout);resolve(response);},reject:error=>{clearTimeout(timeout);reject(error instanceof Error?error:Error("The actual native service reply failed"));}});
 });
}
