import { randomUUID } from "node:crypto";
import { cutoverHeaders, type CutoverSource } from "@/platform/imports/cutover";

export function cutoverPacket(ids:Partial<Record<"org"|"bank"|"claim"|"wallet"|"holder"|"owner"|"supplier"|"city"|"location"|"item",string>>={}): CutoverSource {
  const {org=randomUUID(),bank=randomUUID(),claim=randomUUID(),wallet=randomUUID(),holder=randomUUID(),
    owner=randomUUID(),supplier=randomUUID(),city=randomUUID(),location=randomUUID(),item=randomUUID()}=ids;
  return {
    manifest: {batch:"DEC13",organizationId:org,asOf:new Date().toISOString(),reason:"Rehearse the reviewed source documents",
      properties:1,ownership:1,stockRows:1,usable:"11",damaged:"2",prices:2,openingRows:3,controls:[{currency:"MAD",debit:"1000.07",credit:"1000.07"}]},
    ownership:[cutoverHeaders.ownership,`${org},A1,V001,${owner},10000,true`].join("\n"),
    properties:[cutoverHeaders.properties, `${org},V001,${owner},"Villa, Atlas",Marrakech 1,${city},MA,Africa/Casablanca,VILLA,4,3,1,8,0,true,false`].join("\n"),
    stock:[cutoverHeaders.stock,`${org},S1,${item},${location},11,2`].join("\n"),
    openings:[cutoverHeaders.openings,`${org},B1,${bank},BANK,,,DEBIT,MAD,984.94`,`${org},W1,${wallet},WALLET,,${holder},DEBIT,MAD,15.13`,
      `${org},O1,${claim},OWNER,V001,${owner},CREDIT,MAD,1000.07`].join("\n"),
    prices:[cutoverHeaders.prices,`${org},P1,${supplier},0,2026-01-01,MAD,AA,"Linge, blanc",kg,3.07`,
      `${org},P2,${supplier},0,2026-01-01,MAD,BB,"أغطية",kg,3.09`].join("\n")
  };
}
