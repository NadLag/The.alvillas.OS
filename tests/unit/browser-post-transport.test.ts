import {createServer,type Server} from "node:http";
import {once} from "node:events";
import {describe,it,expect} from "vitest";
import type {BrowserContext,Page} from "@playwright/test";
import {forwardBrowserPostOnce,postBrowserJsonOnce,postBrowserActionOnce} from "../e2e/support/forward-browser-post";

const browser=()=>({context:()=>({cookies:()=>Promise.resolve([{name:"owned_fixture_session",value:"synthetic"}])}),evaluate:()=>Promise.resolve("Owned transport test agent")} as unknown as Pick<Page,"context"|"evaluate">);
async function listen(server:Server){server.listen(0,"127.0.0.1");await once(server,"listening");const address=server.address();if(!address||typeof address==="string")throw Error("Owned local test server required");return"http://127.0.0.1:"+address.port;}
async function close(server:Server){server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}
describe("single-attempt authenticated browser fixture transport",()=>{
 it("replays exact observed action bytes with each selected context's current identity on independent sockets",async()=>{
  const observed:unknown[]=[],bytes=Buffer.from('0:{"nonce":"original-action","note":"Écriture / حركة"}');let connections=0;
  const server=createServer((request,response)=>{void(async()=>{const chunks:Buffer[]=[];for await(const chunk of request as AsyncIterable<Uint8Array>)chunks.push(Buffer.from(chunk));observed.push({bytes:Buffer.concat(chunks),cookie:request.headers.cookie,action:request.headers["next-action"],agent:request.headers["user-agent"],length:request.headers["content-length"],connection:request.headers.connection});response.writeHead(200,{"content-type":"text/x-component"});response.write('0:{"code":');response.end('"forbidden"}');})().catch(()=>response.destroy());});server.on("connection",()=>connections++);const origin=await listen(server);
  const request={url:()=>origin+"/fr/app/finance/supplier-invoices/owned",method:()=>"POST",allHeaders:()=>Promise.resolve({cookie:"original-admin-must-not-leak","user-agent":"Actual observed browser"}),postDataBuffer:()=>bytes};
  try{for(const cookies of[[],[{name:"actual-session",value:"current-owner"}]]){const context={cookies:(url:string)=>{expect(url).toBe(request.url());return Promise.resolve(cookies);}}as unknown as Pick<BrowserContext,"cookies">;const result=await postBrowserActionOnce(context,request,{origin,"next-action":"observed-action","content-type":"text/plain;charset=UTF-8",cookie:"caller-must-not-leak","content-length":"1"});expect(result.status()).toBe(200);expect(await result.text()).toBe('0:{"code":"forbidden"}');}expect(connections).toBe(2);expect(observed).toEqual(["","actual-session=current-owner"].map(cookie=>({bytes,cookie,action:"observed-action",agent:"Actual observed browser",length:String(bytes.byteLength),connection:"close"})));}finally{await close(server);}
 });
 it("never retries an observed action reset or exports context cookies to another origin",async()=>{
  let attempts=0,credentials=0;const server=createServer(request=>{attempts++;request.socket.destroy();}),origin=await listen(server),context={cookies:()=>{credentials++;return Promise.resolve([]);}}as unknown as Pick<BrowserContext,"cookies">;
  const request={url:()=>origin+"/action",method:()=>"POST",allHeaders:()=>Promise.resolve({}),postDataBuffer:()=>Buffer.from("original")};
  try{await expect(postBrowserActionOnce(context,{...request,url:()=>"https://outside.example.test/action"},{origin})).rejects.toThrow("Same-origin owned browser action required");expect(credentials).toBe(0);await expect(postBrowserActionOnce(context,request,{origin})).rejects.toMatchObject({code:"ECONNRESET"});expect(credentials).toBe(1);expect(attempts).toBe(1);}finally{await close(server);}
 });
 it("retains complete original JSON, exact monetary strings, credentials and nonce on one observed POST",async()=>{
  const observed:Array<{body:unknown;cookie:string|undefined;agent:string|undefined;connection:string|undefined}>=[],data={idempotencyKey:"owned-original-nonce",amount:"9007199254740993.07",currency:"MAD"},server=createServer((request,response)=>{void(async()=>{const chunks:Buffer[]=[];for await(const chunk of request as AsyncIterable<Uint8Array>)chunks.push(Buffer.from(chunk));observed.push({body:JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown,cookie:request.headers.cookie,agent:request.headers["user-agent"],connection:request.headers.connection});response.writeHead(200,{"content-type":"application/json","cache-control":"private, no-store",vary:"Cookie, Origin"});response.write('{"amount":"9007199254740993.07",');response.end('"currency":"MAD"}');})().catch(()=>response.destroy());});const origin=await listen(server);
  try{const result=await postBrowserJsonOnce(browser(),"/runs",{headers:{origin},data});expect(result.status()).toBe(200);expect(await result.json()).toEqual({amount:data.amount,currency:"MAD"});expect(await result.text()).toBe('{"amount":"9007199254740993.07","currency":"MAD"}');expect(result.headers()).toMatchObject({"cache-control":"private, no-store",vary:"Cookie, Origin"});expect(observed).toEqual([{body:data,cookie:"owned_fixture_session=synthetic",agent:"Owned transport test agent",connection:"close"}]);}finally{await close(server);}
 });
 it("opens independent connections for commands separated by another completed request",async()=>{
  let connections=0,requests=0;const server=createServer((_request,response)=>{requests++;response.writeHead(200,{"content-type":"application/json"});response.end('{"recorded":true}');});server.on("connection",()=>connections++);const origin=await listen(server);
  try{for(const idempotencyKey of["first-original","second-original"]){const response=await postBrowserJsonOnce(browser(),"/runs",{headers:{origin},data:{idempotencyKey}});expect(await response.json()).toEqual({recorded:true});}expect(requests).toBe(2);expect(connections).toBe(2);}finally{await close(server);}
 });
 it("never repeats or replaces an unknown original command after a real reset",async()=>{
  const observed:unknown[]=[];const server=createServer(request=>{void(async()=>{const chunks:Buffer[]=[];for await(const chunk of request as AsyncIterable<Uint8Array>)chunks.push(Buffer.from(chunk));observed.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown);request.socket.destroy();})().catch(()=>request.socket.destroy());}),origin=await listen(server),data={idempotencyKey:"retain-this-original-nonce"};
  try{await expect(postBrowserJsonOnce(browser(),"/runs",{headers:{origin},data})).rejects.toMatchObject({code:"ECONNRESET"});expect(observed).toEqual([data]);}finally{await close(server);}
 });
 it("rejects another origin before exporting any browser credentials and preserves the original status-only caller",async()=>{
  let credentialsRead=false;const denied={context:()=>{credentialsRead=true;throw Error("Credentials must not be read");}}as unknown as Pick<Page,"context"|"evaluate">;await expect(postBrowserJsonOnce(denied,"https://outside.example.test/runs",{headers:{origin:"http://127.0.0.1:3000"},data:{}})).rejects.toThrow("Same-origin owned browser POST required");expect(credentialsRead).toBe(false);
  const server=createServer((_request,response)=>{response.writeHead(202);response.end("complete acknowledgement");}),origin=await listen(server);try{expect(await forwardBrowserPostOnce({url:()=>origin+"/observed",method:()=>"POST",allHeaders:()=>Promise.resolve({"content-type":"application/json"}),postDataBuffer:()=>Buffer.from("{}")})).toBe(202);}finally{await close(server);}
 });
 it("retains actual private response headers and the complete streamed body on exactly one observed acknowledgement",async()=>{
  let requests=0,callbacks=0;const server=createServer((_request,response)=>{requests++;response.writeHead(403,{"content-type":"application/json","cache-control":"private, no-store",vary:"Cookie, Origin","x-owned-proof":"retained-original"});response.write('{"error":');response.end('"forbidden"}');}),origin=await listen(server);
  try{const status=await forwardBrowserPostOnce({url:()=>origin+"/actual-read",method:()=>"POST",allHeaders:()=>Promise.resolve({"content-type":"application/json"}),postDataBuffer:()=>Buffer.from("{}")},(body,headers)=>{callbacks++;expect(body.toString("utf8")).toBe('{"error":"forbidden"}');expect(headers).toMatchObject({"content-type":"application/json","cache-control":"private, no-store",vary:"Cookie, Origin","x-owned-proof":"retained-original"});});expect(status).toBe(403);expect(callbacks).toBe(1);expect(requests).toBe(1);}finally{await close(server);}
 });

  it("sends a foreign Origin header to the local application once and preserves its 403",async()=>{
    const observed:unknown[]=[];
    const server=createServer((request,response)=>{
      observed.push({
        method:request.method,path:request.url,origin:request.headers.origin,
        scope:request.headers["x-alvillas-inventory-scope"],cookie:request.headers.cookie
      });
      request.resume();
      response.writeHead(403,{"cache-control":"no-store"});
      response.end();
    });
    const targetOrigin=await listen(server),origin="https://foreign.invalid";
    try{
      const options={targetOrigin,headers:{origin,"x-alvillas-inventory-scope":"tenant.operator"},data:{issueId:"original"}};
      const path="/api/maintenance/issues/read";
      const response=await postBrowserJsonOnce(browser(),path,options);
      expect(response.status()).toBe(403);
      expect(response.headers()["cache-control"]).toBe("no-store");
      expect(observed).toEqual([{method:"POST",path,origin,scope:"tenant.operator",cookie:"owned_fixture_session=synthetic"}]);
    }finally{await close(server);}
  });

 it("preserves native scope headers with current browser credentials and one dedicated socket",async()=>{
  const observed:unknown[]=[],data={idempotencyKey:"original-recovery-nonce",notes:"Écriture privée"};let connections=0;const server=createServer((request,response)=>{void(async()=>{const chunks:Buffer[]=[];for await(const chunk of request as AsyncIterable<Uint8Array>)chunks.push(Buffer.from(chunk));const bytes=Buffer.concat(chunks);observed.push({body:JSON.parse(bytes.toString("utf8"))as unknown,scope:request.headers["x-alvillas-document-scope"],origin:request.headers.origin,cookie:request.headers.cookie,agent:request.headers["user-agent"],type:request.headers["content-type"],length:request.headers["content-length"],connection:request.headers.connection});response.writeHead(200,{"content-type":"application/json"});response.end('{"recorded":true}');})().catch(()=>response.destroy());});server.on("connection",()=>connections++);const origin=await listen(server);
  try{const result=await postBrowserJsonOnce(browser(),"/recover",{headers:{origin,"x-alvillas-document-scope":"owned-org.owned-account",connection:"keep-alive",cookie:"caller-must-not-replace-current-session","user-agent":"caller-agent","content-type":"text/plain","content-length":"1"},data});expect(result.status()).toBe(200);expect(await result.json()).toEqual({recorded:true});expect(observed).toEqual([{body:data,scope:"owned-org.owned-account",origin,cookie:"owned_fixture_session=synthetic",agent:"Owned transport test agent",type:"application/json",length:String(Buffer.byteLength(JSON.stringify(data))),connection:"close"}]);expect(connections).toBe(1);}finally{await close(server);}
 });

});
