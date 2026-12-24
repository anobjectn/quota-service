#!/usr/bin/env bun
// Small local HTTP server. Binds to localhost by default; pass --host to
// listen on another interface (e.g. the tailnet) once that's wired up.
// Runs foreground with a poll loop while alive (on-demand + foreground mode
// per Plan B's current operational stance — no launchd load yet).

import { ENABLED_PROVIDERS, requireEnabledProvider, RETENTION_MS } from "./config";
import {
  getLifecycleMarkers,
  openDb,
  pruneHistory,
  resolveDbPath,
  saveLifecycleMarker,
  setManualEntry,
  setPlanAssignment,
} from "./db";
import { collectAll, collectForRead } from "./collect";
import { normalizeAnthropicWebImport } from "./anthropic-web-import";
import { buildResetsReport, buildUsageReport, readAnthropicWebCredits } from "./present";
import { estimateCost, isValidTaskProfile, recommendModel } from "./estimation";
import { dirname, join } from "node:path";
import { collectRunHistory } from "./run-history";
import { buildServiceStatus } from "./status";
import { buildHistoryResponse, HistoryRequestError } from "./history";
import { authorizeRestart, buildSuccessorCommand, handleRefreshRequest, restartStrategy, selfOrigins } from "./restart";
import { parseAllowedHosts, rejectRequest } from "./request-guard";
import type { QuotaLifecycleMarker } from "./types";

function parseArgs(argv: string[]): { host: string; port: number; pollMs: number } {
  let host = "127.0.0.1";
  let port = Number(process.env.QUOTA_PORT ?? 8787);
  let pollMs = Number(process.env.QUOTA_POLL_MS ?? 5 * 60_000);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--host" && argv[i + 1]) {
      host = argv[i + 1]!;
      i++;
    } else if (argv[i] === "--port" && argv[i + 1]) {
      port = Number(argv[i + 1]);
      i++;
    } else if (argv[i] === "--poll-ms" && argv[i + 1]) {
      pollMs = Number(argv[i + 1]);
      i++;
    }
  }
  return { host, port, pollMs };
}

const { host, port, pollMs } = parseArgs(process.argv.slice(2));
const db = openDb();

// Self-rescheduling setTimeout rather than a bare interval/while+sleep loop:
// each cycle only schedules the *next* cycle once this one has settled (via
// the finally below), so a hang anywhere inside can't pile up overlapping
// runs, and a watchdog timeout guarantees the schedule keeps moving even if
// collectAll() itself never resolves (the observed Jul 13 wedge — a fetch()
// with no deadline stalled after the Mac woke from sleep, and the old
// `while (true) { await collectAll(db); await Bun.sleep(pollMs) }` loop
// blocked on that await forever, so no further snapshots were ever written
// even though the process itself stayed up under launchd/KeepAlive).
const POLL_WATCHDOG_MS = 30_000;

let pollTimer: ReturnType<typeof setTimeout> | null = null;

async function runPollCycle(): Promise<void> {
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      collectAll(db),
      new Promise<never>((_, reject) => {
        watchdog = setTimeout(() => reject(new Error("collectAll watchdog timeout")), POLL_WATCHDOG_MS);
      }),
    ]);
    // Retention pruning runs on the poll cycle (not on every /usage read) and
    // is best-effort: a prune failure must only log and never stop the
    // schedule or affect the collection above.
    try {
      pruneHistory(db, RETENTION_MS);
    } catch (err) {
      console.error("[quota-service] retention prune error:", err instanceof Error ? err.message : err);
    }
  } catch (err) {
    // Catch-all: one bad cycle (network hiccup, watchdog trip, anything)
    // must never stop the schedule.
    console.error("[quota-service] collection error:", err instanceof Error ? err.message : err);
  } finally {
    clearTimeout(watchdog);
    pollTimer = setTimeout(() => void runPollCycle(), pollMs);
  }
}

// Kick off an immediate collection so /usage has data right away, then poll.
void runPollCycle();

const allowedHosts = [host, ...parseAllowedHosts(process.env.QUOTA_ALLOWED_HOSTS)];

const PUBLIC_DIR = join(import.meta.dir, "..", "public");

function taskProfileParam(url: URL): string | undefined {
  return url.searchParams.get("taskProfile") ?? url.searchParams.get("profile") ?? undefined;
}

async function serveStatic(pathname: string): Promise<Response> {
  const rel = pathname === "/" || pathname === "" ? "/index.html" : pathname;
  const filePath = join(PUBLIC_DIR, rel);
  if (!filePath.startsWith(PUBLIC_DIR)) return new Response("forbidden", { status: 403 });
  const file = Bun.file(filePath);
  if (await file.exists()) return new Response(file);
  return new Response("not found", { status: 404 });
}

const server = Bun.serve({
  hostname: host,
  port,
  // Exceed the 12 s per-provider collector ceiling so Bun's 10 s default idle
  // timeout does not close a healthy slow /usage or /refresh connection early.
  idleTimeout: 30,
  async fetch(req): Promise<Response> {
    const refusal = rejectRequest(req, allowedHosts);
    if (refusal) return Response.json({ ok: false, error: refusal }, { status: 403 });
    const url = new URL(req.url);
    if (url.pathname === "/usage") {
      // Collect-on-query: collectAll() only actually re-hits the network for
      // providers whose data has aged past their poll floor (or whose last-good
      // window crossed resetsAt); otherwise this is a cached-row read. Codex
      // reset credits refresh in the background here so a slow credits endpoint
      // never delays /usage. A slow provider finishes in the background too.
      await collectForRead(db, { awaitResetCredits: false });
      return Response.json(buildUsageReport(db));
    }
    if (url.pathname === "/resets") {
      await collectForRead(db, { awaitResetCredits: true });
      return Response.json(buildResetsReport(db));
    }
    if (url.pathname === "/refresh" && req.method === "POST") {
      return handleRefreshRequest({
        req,
        peerAddress: server.requestIP(req)?.address ?? null,
        selfOrigins: selfOrigins(host, port),
        collect: () => collectAll(db, { force: true, awaitResetCredits: true }),
        buildUsage: () => buildUsageReport(db),
        buildResets: () => buildResetsReport(db),
        buildStatus: () => buildServiceStatus({
          pollMs,
          enabledProviders: ENABLED_PROVIDERS,
          uptimeMs: process.uptime() * 1000,
          db,
          listen: { host, port },
        }),
      });
    }
    if (url.pathname === "/runs") {
      return Response.json(await collectRunHistory(url.searchParams.get("refresh") === "1"));
    }
    if (url.pathname === "/status") {
      return Response.json(buildServiceStatus({
        pollMs,
        enabledProviders: ENABLED_PROVIDERS,
        uptimeMs: process.uptime() * 1000,
        db,
        listen: { host, port },
      }));
    }
    if (url.pathname === "/history") {
      try {
        return Response.json(buildHistoryResponse(db, url.searchParams, ENABLED_PROVIDERS));
      } catch (err) {
        const status = err instanceof HistoryRequestError ? err.status : 500;
        return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status });
      }
    }
    if (url.pathname === "/markers" && req.method === "GET") {
      const from = Number(url.searchParams.get("from"));
      const to = Number(url.searchParams.get("to"));
      if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to < from) {
        return Response.json({ ok: false, error: "from and to must be epoch-millisecond integers" }, { status: 400 });
      }
      return Response.json({ markers: getLifecycleMarkers(db, from, to) });
    }
    if (url.pathname === "/estimate") {
      const raw = taskProfileParam(url);
      const profile = isValidTaskProfile(raw) ? raw : "feature";
      return Response.json(estimateCost(profile));
    }
    if (url.pathname === "/recommend") {
      await collectAll(db).catch(() => undefined);
      const raw = taskProfileParam(url);
      const profile = isValidTaskProfile(raw) ? raw : "feature";
      const usage = buildUsageReport(db);
      return Response.json(recommendModel(profile, usage));
    }
    if (url.pathname === "/manual" && req.method === "POST") {
      try {
        const body = (await req.json()) as {
          provider?: string;
          field?: string;
          value?: string;
          note?: string | null;
          effectiveFrom?: number;
        };
        if (!body.provider || !body.field || body.value === undefined) {
          return Response.json({ ok: false, error: "provider, field, value are required" }, { status: 400 });
        }
        const provider = requireEnabledProvider(body.provider);
        if (body.effectiveFrom !== undefined && body.field !== "plan_tier") {
          return Response.json({ ok: false, error: "effectiveFrom is valid only for plan_tier" }, { status: 400 });
        }
        if (body.field === "plan_tier") {
          if (provider === "codex") {
            return Response.json({ ok: false, error: "Codex plan tier is provider-reported" }, { status: 400 });
          }
          const effectiveFrom = body.effectiveFrom ?? Date.now();
          if (!Number.isSafeInteger(effectiveFrom) || effectiveFrom < 0) {
            return Response.json({ ok: false, error: "effectiveFrom must be epoch milliseconds" }, { status: 400 });
          }
          setPlanAssignment(db, {
            provider,
            planId: String(body.value),
            planLabel: body.note?.trim() || String(body.value),
            effectiveFrom,
          });
          return Response.json({ ok: true, effectiveFrom });
        }
        setManualEntry(db, {
          provider,
          field: body.field,
          value: String(body.value),
          note: body.note ?? null,
        });
        return Response.json({ ok: true });
      } catch (err) {
        return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 400 });
      }
    }
    if (url.pathname === "/markers" && req.method === "POST") {
      try {
        requireEnabledProvider("anthropic");
        const body = (await req.json()) as Partial<QuotaLifecycleMarker>;
        const events = new Set(["session_start", "session_resume", "turn_stop", "session_end"]);
        if (
          body.provider !== "anthropic" || body.source !== "claude_hook" ||
          typeof body.sessionId !== "string" || !body.sessionId.trim() || body.sessionId.length > 200 ||
          typeof body.event !== "string" || !events.has(body.event) ||
          !Number.isSafeInteger(body.occurredAt) || body.occurredAt! < 0
        ) {
          return Response.json({ ok: false, error: "invalid lifecycle marker" }, { status: 400 });
        }
        saveLifecycleMarker(db, body as QuotaLifecycleMarker);
        return Response.json({ ok: true });
      } catch (err) {
        return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 400 });
      }
    }
    if (url.pathname === "/anthropic-web-import" && req.method === "POST") {
      try {
        requireEnabledProvider("anthropic");
        const body = (await req.json()) as Record<string, unknown>;
        const snapshot = normalizeAnthropicWebImport(body);
        setManualEntry(db, {
          provider: "anthropic",
          field: "claude_web_credit_snapshot",
          value: JSON.stringify(snapshot),
          note: "User-imported from Claude Settings → Usage; web-session endpoints are not accessible to Claude Code OAuth",
        });
        return Response.json({ ok: true, snapshot, anthropicWebCredits: readAnthropicWebCredits(db) });
      } catch (err) {
        return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 400 });
      }
    }
    if (url.pathname === "/restart" && req.method === "POST") {
      const decision = authorizeRestart({
        peerAddress: server.requestIP(req)?.address ?? null,
        confirmHeader: req.headers.get("x-quota-restart"),
        origin: req.headers.get("origin"),
        selfOrigins: selfOrigins(host, port),
      });
      if (!decision.ok) {
        return Response.json({ ok: false, error: decision.error }, { status: decision.status });
      }
      const strategy = restartStrategy();
      // The reply has to leave before the process does, so the handoff runs on
      // a timer: stop accepting new connections, hand the port to a successor
      // this process no longer owns, and exit so the successor can bind it.
      setTimeout(() => {
        console.log(`[quota-service] restart requested (${strategy}); pid ${process.pid} exiting`);
        try {
          server.stop(false);
          if (strategy === "respawn") {
            Bun.spawn(buildSuccessorCommand({
              execPath: process.execPath,
              argv: process.argv.slice(1),
              logDir: dirname(resolveDbPath()),
            }), { cwd: process.cwd(), stdio: ["ignore", "ignore", "ignore"] }).unref();
          }
        } catch (err) {
          console.error("[quota-service] restart spawn failed:", err instanceof Error ? err.message : err);
        }
        process.exit(0);
      }, 150);
      return Response.json({ ok: true, strategy, pid: process.pid, port });
    }
    if (req.method === "GET") {
      return serveStatic(url.pathname);
    }
    return new Response("not found", { status: 404 });
  },
});

console.log(`quota-service listening on http://${server.hostname}:${server.port}`);
console.log(`  polling every ${Math.round(pollMs / 1000)}s (respects per-provider poll floors)`);
console.log(`  routes: GET /usage  GET /runs  GET /resets  GET /status  GET /history  GET/POST /markers  GET /estimate  GET /recommend  POST /refresh  POST /manual  POST /anthropic-web-import  POST /restart`);
console.log(`  dashboard: http://${server.hostname}:${server.port}/`);
if (host === "127.0.0.1" || host === "localhost") {
  console.log(`  bound to localhost only; pass --host <tailnet-ip> to expose on the tailnet`);
}
