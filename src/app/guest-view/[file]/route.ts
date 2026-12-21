import { code } from "@/modules/guest-hub/ui/guest-view-code.generated.json";
import { file } from "@/modules/guest-hub/ui/guest-view-file.generated.json";

export const dynamic = "force-static";
export const dynamicParams = false;

export function generateStaticParams() {
  return [{ file }];
}

// This asset contains only the public response reader. It never sees request data.
export async function GET(_request: Request, { params }: { params: Promise<{ file: string }> }) {
  if ((await params).file !== file) return new Response(null, { status: 404 });
  return new Response(code, { headers: {
    "Content-Type": "text/javascript; charset=utf-8",
    "Cache-Control": "public, max-age=31536000, immutable",
    "X-Content-Type-Options": "nosniff"
  } });
}
