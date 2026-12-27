import { NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
    return NextResponse.json(
        {
            status: "ok",
            capabilities: { localIngest: true },
            env: { nodeEnv: process.env.NODE_ENV },
            timestamp: new Date().toISOString(),
        },
        { headers: { "Cache-Control": "no-store" } }
    );
}
