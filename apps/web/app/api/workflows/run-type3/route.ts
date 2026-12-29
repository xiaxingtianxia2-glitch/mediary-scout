import { connection, NextResponse, type NextRequest } from "next/server";
import { workerApiGuard } from "../../../../lib/worker-api-guard";
import { runScheduledType3 } from "../../../../lib/workflow-runtime";

export async function POST(request: NextRequest) {
  await connection();
  const denied = workerApiGuard(request);
  if (denied) return denied;

  const force = new URL(request.url).searchParams.get("force") === "1";
  if (!force) return NextResponse.json({ skipped: "manual_only", outcomes: [] });
  const result = await runScheduledType3({ force: true });
  return NextResponse.json(result);
}

// Legacy cron probes are inert unless the caller explicitly requests a manual run.
export async function GET(request: NextRequest) {
  return POST(request);
}
