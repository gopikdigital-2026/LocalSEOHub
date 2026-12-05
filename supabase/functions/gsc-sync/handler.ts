import {
  type GscDeps, type GoogleSession, GSC_SITES_URL, GscFailure, corsHeaders, failure, failureResponse, json, openGoogleSession,
  resolveContext,
} from "../gscProperties.ts";

export type BeginResult = "STARTED" | "INVALID_INPUT" | "NOT_READY" | "ALREADY_RUNNING";
export type FinishResult =
  | "SUCCEEDED" | "NO_DATA" | "RECORDED_FAILURE" | "INVALID_INPUT" | "INVALID_PAYLOAD" | "NOT_FOUND" | "SUPERSEDED";

export type DailyRow = { date: string; clicks: number; impressions: number; ctr: number; position: number | null };
export type TopRow = {
  dimension: "query" | "page"; item: string; rank: number;
  clicks: number; impressions: number; ctr: number; position: number | null;
};
export type RunInfo = { siteUrl: string; status: string; errorCode: string | null };

export type SyncDeps = GscDeps & {
  beginRun(sourceId: string, rangeStart: string, rangeEnd: string): Promise<{ result: BeginResult; runId: string | null }>;
  runInfo(runId: string): Promise<RunInfo | null>;
  finishRun(
    runId: string, outcome: "succeeded" | "failed", errorCode: string | null, daily: DailyRow[], top: TopRow[],
  ): Promise<FinishResult>;
};

const RANGE_DAYS = 28;
// Search Console finalises a day about two days after it ends (Pacific time); stay one day clear of that.
const FINAL_DATA_LAG_DAYS = 3;
const TOP_LIMIT = 10;
const MAX_ITEM_LENGTH = 2048;
const DAY_MS = 86_400_000;

function pacificDate(now: number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" })
    .format(new Date(now));
}

function shiftDays(isoDate: string, days: number): string {
  return new Date(Date.parse(`${isoDate}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** Last 28 complete days whose data Google considers final. */
export function syncRange(now: number): { start: string; end: string } {
  const end = shiftDays(pacificDate(now), -FINAL_DATA_LAG_DAYS);
  return { start: shiftDays(end, -(RANGE_DAYS - 1)), end };
}

class InvalidGoogleResponse extends Error {}

type Metrics = { clicks: number; impressions: number; ctr: number; position: number | null };

function parseMetrics(row: Record<string, unknown>): Metrics {
  const { clicks, impressions, ctr, position } = row;
  if (!Number.isSafeInteger(clicks) || !Number.isSafeInteger(impressions)) throw new InvalidGoogleResponse();
  const c = clicks as number;
  const i = impressions as number;
  if (c < 0 || i < 0 || c > i) throw new InvalidGoogleResponse();
  if (typeof ctr !== "number" || !Number.isFinite(ctr) || ctr < 0 || ctr > 1) throw new InvalidGoogleResponse();
  if (i === 0) return { clicks: 0, impressions: 0, ctr: 0, position: null };
  if (typeof position !== "number" || !Number.isFinite(position) || position < 1) throw new InvalidGoogleResponse();
  // Google's own per-row aggregates are stored as returned; nothing is re-averaged here.
  return { clicks: c, impressions: i, ctr, position };
}

function parseRows(body: unknown): { key: unknown; row: Record<string, unknown> }[] {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new InvalidGoogleResponse();
  const rows = (body as { rows?: unknown }).rows;
  if (rows === undefined) return [];
  if (!Array.isArray(rows)) throw new InvalidGoogleResponse();
  return rows.map((r) => {
    if (!r || typeof r !== "object") throw new InvalidGoogleResponse();
    const keys = (r as { keys?: unknown }).keys;
    if (!Array.isArray(keys) || keys.length !== 1) throw new InvalidGoogleResponse();
    return { key: keys[0], row: r as Record<string, unknown> };
  });
}

export function parseDaily(body: unknown, range: { start: string; end: string }): DailyRow[] {
  const seen = new Set<string>();
  return parseRows(body).map(({ key, row }) => {
    if (typeof key !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(key) || key < range.start || key > range.end || seen.has(key)) {
      throw new InvalidGoogleResponse();
    }
    seen.add(key);
    return { date: key, ...parseMetrics(row) };
  }).sort((a, b) => (a.date < b.date ? -1 : 1));
}

export function parseTop(body: unknown, dimension: TopRow["dimension"]): TopRow[] {
  const seen = new Set<string>();
  const top: TopRow[] = [];
  // Google already orders rows by clicks; the rank is that order.
  for (const { key, row } of parseRows(body)) {
    if (typeof key !== "string") throw new InvalidGoogleResponse();
    const metrics = parseMetrics(row);
    if (!key || key.length > MAX_ITEM_LENGTH || seen.has(key) || top.length >= TOP_LIMIT) continue;
    seen.add(key);
    top.push({ dimension, item: key, rank: top.length + 1, ...metrics });
  }
  return top;
}

async function fetchSearchAnalytics(session: GoogleSession, siteUrl: string, range: { start: string; end: string }) {
  const url = `${GSC_SITES_URL}/${encodeURIComponent(siteUrl)}/searchAnalytics/query`;
  const query = (dimension: string, rowLimit: number) => session.call({
    url,
    method: "POST",
    body: { startDate: range.start, endDate: range.end, dimensions: [dimension], type: "web", dataState: "final", rowLimit },
  });
  const [daily, queries, pages] = await Promise.all([
    query("date", 1000), query("query", TOP_LIMIT), query("page", TOP_LIMIT),
  ]);
  try {
    return { daily: parseDaily(daily, range), top: [...parseTop(queries, "query"), ...parseTop(pages, "page")] };
  } catch (e) {
    if (e instanceof InvalidGoogleResponse) throw new GscFailure("INVALID_GOOGLE_RESPONSE", 502);
    throw e;
  }
}

async function supersededResponse(deps: SyncDeps, runId: string): Promise<Response> {
  const info = await deps.runInfo(runId);
  return info?.errorCode === "PROPERTY_CHANGED" ? failure("PROPERTY_CHANGED", 409) : failure("SYNC_SUPERSEDED", 409);
}

export function createHandler(deps: SyncDeps) {
  return async (req: Request): Promise<Response> => {
    if (req.method === "OPTIONS") return new Response(null, { status: 200, headers: corsHeaders });
    if (req.method !== "POST") return failure("METHOD_NOT_ALLOWED", 405);
    try {
      const { source } = await resolveContext(deps, req);
      if (!source.selectedSiteUrl) return failure("PROPERTY_REQUIRED", 409);

      const range = syncRange(deps.now?.() ?? Date.now());
      const begun = await deps.beginRun(source.id, range.start, range.end);
      if (begun.result === "ALREADY_RUNNING") return failure("SYNC_IN_PROGRESS", 409);
      if (begun.result === "NOT_READY") return failure("PROPERTY_REQUIRED", 409);
      if (begun.result !== "STARTED" || !begun.runId) return failure("INTERNAL_ERROR", 500);
      const runId = begun.runId;

      // The property is the one the database bound to this run, never the browser's or an earlier read.
      const run = await deps.runInfo(runId);
      if (!run) return failure("SYNC_SUPERSEDED", 409);

      let data: { daily: DailyRow[]; top: TopRow[] };
      try {
        const session = await openGoogleSession(deps, source.id);
        data = await fetchSearchAnalytics(session, run.siteUrl, range);
      } catch (e) {
        const code = e instanceof GscFailure ? e.code : "SYNC_FAILED";
        const closed = await deps.finishRun(runId, "failed", code, [], []);
        if (closed === "SUPERSEDED" || closed === "NOT_FOUND") return await supersededResponse(deps, runId);
        throw e;
      }

      const finished = await deps.finishRun(runId, "succeeded", null, data.daily, data.top);
      const property = { siteUrl: run.siteUrl };
      if (finished === "SUCCEEDED") {
        return json({
          status: "synced", outcome: "data", property, range,
          dailyRows: data.daily.length, topRows: data.top.length,
        });
      }
      if (finished === "NO_DATA") return json({ status: "synced", outcome: "no_data", property, range, dailyRows: 0, topRows: 0 });
      if (finished === "SUPERSEDED" || finished === "NOT_FOUND") return await supersededResponse(deps, runId);
      if (finished === "INVALID_PAYLOAD") return failureResponse("gsc-sync", new GscFailure("INVALID_GOOGLE_RESPONSE", 502));
      return failure("INTERNAL_ERROR", 500);
    } catch (e) {
      return failureResponse("gsc-sync", e);
    }
  };
}
