import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { cutoverHeaders, CutoverInputError, planCutover } from "@/platform/imports/cutover";
import { cutoverPacket } from "../support/cutover-source";

describe("cutover inputs",()=>{
  it("uses typed property fields, exact totals and native supplier lists across locale exports",()=>{
    const packet=cutoverPacket();
    packet.stock="\ufeff"+packet.stock.replaceAll(",",";");
    const report=planCutover(packet);
    expect(report.villas[0].property).toMatchObject({name:"Villa, Atlas",status:"DRAFT",hasPool:true,hasGarden:false});
    expect(report.priceLists[0].priceList.items.map(i=>i.name)).toEqual(["Linge, blanc","أغطية"]);
    expect(planCutover(packet).digest).toBe(report.digest);
    packet.prices=packet.prices.replace("3.09","3.08");
    expect(planCutover(packet).digest).not.toBe(report.digest);
  });
  it("conserves centimes above the safe integer limit",()=>{
    const packet=cutoverPacket();
    packet.openings=packet.openings.replace("984.94","9007199254740984.94").replace("1000.07","9007199254741000.07");
    packet.manifest.controls[0]={currency:"MAD",debit:"9007199254741000.07",credit:"9007199254741000.07"};
    expect(planCutover(packet).lines).toHaveLength(3);
    packet.openings=packet.openings.replace(".94",".93");
    expect(()=>planCutover(packet)).toThrow(CutoverInputError);
  });
  it("supports a full portfolio in a single property source",()=>{
    const packet=cutoverPacket();
    packet.manifest.properties=500;
    packet.manifest.ownership=500;
    const owner=packet.ownership.split("\n")[1];
    packet.ownership+="\n"+Array.from({length:499},(_,i)=>owner.replace(",A1,",",B"+i+",").replace("V001","N"+i)).join("\n");
    const first=packet.properties.split("\n")[1];
    packet.properties+="\n"+Array.from({length:499},(_,i)=>first.replace("V001","N"+i).replace("Atlas","Atlas "+i)).join("\n");
    expect(planCutover(packet).villas).toHaveLength(500);
  });
  for(const key of Object.keys(cutoverHeaders) as (keyof typeof cutoverHeaders)[]){
    it("rejects foreign "+key+" before preparing writes",()=>{
      const packet=cutoverPacket();
      packet[key]=packet[key].replace(packet.manifest.organizationId,randomUUID());
      expect(()=>planCutover(packet)).toThrow(CutoverInputError);
    });
    it("rejects duplicate "+key+" identities despite an increased control count",()=>{
      const packet=cutoverPacket();
      packet[key]+="\n"+packet[key].split("\n")[1];
      if(key==="stock") packet.manifest.stockRows++;
      else if(key==="openings") packet.manifest.openingRows++;
      else packet.manifest[key]++;
      expect(()=>planCutover(packet)).toThrow(CutoverInputError);
    });
  }
  it.each([
    ["properties","has_pool","has_pool_2"],["properties","false","0"],["properties","Africa/Casablanca","Etc/Nowhere"],
    ["ownership","10000","9999"],["ownership","10000","10001"],["ownership","true","false"],["ownership","V001","UNKNOWN"],
    ["openings","V001","MISSING"],["openings","MAD","EUR"],["openings","984.94","984.940"],["openings","984.94","98494e-2"],
    ["stock","11,2","12,1"],["prices","BB,","aa,"],["prices","3.09","-1"],["prices",",0,2026",",2,2026"]
  ] as const)("rejects inconsistent %s field %s", (file,from,to)=>{
    const packet=cutoverPacket();
    packet[file]=packet[file].replace(from,to);
    expect(()=>planCutover(packet)).toThrow(CutoverInputError);
  });
  it("checks the original independent controls in addition to balanced debits and credits",()=>{
    const packet=cutoverPacket();packet.manifest.controls[0].debit="1000.06";
    expect(()=>planCutover(packet)).toThrow(CutoverInputError);
  });
});
