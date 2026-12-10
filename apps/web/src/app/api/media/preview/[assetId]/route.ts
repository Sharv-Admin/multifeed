import { fetchMutation } from "convex/nextjs";
import { ConvexError } from "convex/values";
import type { NextRequest } from "next/server";
import { api } from "@convex/_generated/api";
import { getHexclaveConvexServerToken } from "@/hexclave/server";

export const dynamic = "force-dynamic";

const headers = {
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "no-referrer",
  Vary: "Cookie",
};

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ assetId: string }> },
) {
  try {
    const token = await getHexclaveConvexServerToken(request);
    if (!token) return new Response(null, { status: 401, headers });

    const { assetId } = await params;
    const url = await fetchMutation(
      api.media.r2.issuePreviewUrl,
      { assetId, method: request.method === "HEAD" ? "HEAD" : "GET" },
      { token },
    );
    if (!url) return new Response(null, { status: 404, headers });

    // The backend signs only the stored key for a ready asset in this workspace.
    return new Response(null, {
      status: 307,
      headers: { ...headers, Location: url },
    });
  } catch (error) {
    const unauthenticated =
      error instanceof ConvexError && error.data?.code === "UNAUTHENTICATED";
    return new Response(null, { status: unauthenticated ? 401 : 503, headers });
  }
}

export const HEAD = GET;
