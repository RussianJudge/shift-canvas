import { timingSafeEqual } from "node:crypto";
import { deliverMobilePush, pushConfigured } from "@/lib/mobile-push";

export async function POST(request: Request) {
  if (!pushConfigured()) return new Response(null, { status: 503 });
  const expected = Buffer.from("Bearer " + process.env.SCHWIFTY_PUSH_SECRET);
  const provided = Buffer.from(request.headers.get("authorization") ?? "");
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    return new Response(null, { status: 401 });
  }
  try {
    return Response.json(await deliverMobilePush());
  } catch {
    console.error("Unable to process the mobile push queue.");
    return new Response(null, { status: 503 });
  }
}
