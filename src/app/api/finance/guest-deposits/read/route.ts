import type {NextRequest} from "next/server";
import {compensationHttp} from "@/modules/finance/ui/compensation-http";
import {readGuestDepositWorkspace} from "@/modules/finance/application/guest-deposit-workspace-service";
import {refundLimitFormat,refundLimitHeader} from "@/modules/finance/domain/guest-deposit-workspace";
export async function POST(request:NextRequest){
  const includeRefundLimit=request.headers.get(refundLimitHeader)===refundLimitFormat;
  return compensationHttp(request,(actor,input,requestId)=>readGuestDepositWorkspace(actor,input,{requestId,includeRefundLimit}),{json:true,rejectQuery:true,feature:"F-FIN-30"});
}
