/**
 * Portable standalone HTTP server for Bunny Magic Containers, Docker, Railway,
 * Fly.io, or any Linux/macOS VPS.
 *
 * Uses Node.js 22+ built-in `node:sqlite` (WAL mode) + `node:http` and runs
 * the exact same router code (`worker.fetch` + `worker.scheduled`) as
 * Cloudflare Workers with zero external database dependencies.
 */
import http from "node:http";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import worker from "./worker.js";
import type { Env } from "./types.js";

const DEFAULT_MINT = "CTg3ZgYx79zrE1MteDVkmkcGniiFrK1hJ6yiabropump";

export function openSqliteD1(dbPath: string): {
  db: D1Database;
  close: () => void;
} {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const sql = new DatabaseSync(dbPath);
  sql.exec("PRAGMA journal_mode = WAL;");
  sql.exec("PRAGMA synchronous = NORMAL;");
  sql.exec("PRAGMA busy_timeout = 5000;");
  const schemaPath = join(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "schema.sql",
  );
  const schema = readFileSync(schemaPath, "utf8");
  sql.exec(schema);

  const db = {
    withSession() {
      return this;
    },
    prepare(query: string) {
      const stmt = sql.prepare(query);
      let bound: unknown[] = [];
      const self = {
        bind(...args: unknown[]) {
          bound = args;
          return self;
        },
        async run() {
          const r = stmt.run(...(bound as never[]));
          return {
            success: true,
            meta: { changes: Number(r.changes ?? 0) },
          };
        },
        async first<T = Record<string, unknown>>() {
          return (stmt.get(...(bound as never[])) as T | undefined) ?? null;
        },
        async all<T = Record<string, unknown>>() {
          return {
            success: true,
            results: stmt.all(...(bound as never[])) as T[],
          };
        },
      };
      return self;
    },
    async batch(statements: Array<{ run: () => Promise<unknown> }>) {
      sql.exec("BEGIN");
      try {
        const out = [];
        for (const s of statements) out.push(await s.run());
        sql.exec("COMMIT");
        return out;
      } catch (err) {
        sql.exec("ROLLBACK");
        throw err;
      }
    },
  } as unknown as D1Database;

  return { db, close: () => sql.close() };
}

function createMemoryRateLimiter(limit: number, windowMs: number): RateLimit {
  const buckets = new Map<string, { count: number; resetAt: number }>();
  return {
    async limit({ key }: { key: string }) {
      const now = Date.now();
      if (buckets.size > 10_000) buckets.clear();
      const cur = buckets.get(key);
      if (!cur || now >= cur.resetAt) {
        buckets.set(key, { count: 1, resetAt: now + windowMs });
        return { success: true };
      }
      if (cur.count >= limit) return { success: false };
      cur.count += 1;
      return { success: true };
    },
  };
}

export interface StandaloneOptions {
  port?: number;
  host?: string;
  dbPath?: string;
  region?: string;
  solanaRpcUrl?: string;
  neiroMint?: string;
  routerHosts?: string;
  refreshIntervalMs?: number;
  skipInitialSync?: boolean;
}

export function startStandaloneServer(opts: StandaloneOptions = {}) {
  const port = opts.port ?? Number(process.env.PORT || 8787);
  const host = opts.host ?? (process.env.HOST || "0.0.0.0");
  const dbPath =
    opts.dbPath ?? (process.env.ROUTER_DB_PATH || "./data/router.db");
  const region = opts.region ?? (process.env.ROUTER_REGION || "VPS");
  const refreshIntervalMs = opts.refreshIntervalMs ?? 60_000;

  const { db, close } = openSqliteD1(dbPath);
  const env: Env = {
    DB: db,
    REQUEST_LIMIT: createMemoryRateLimiter(120, 10_000),
    NEIRO_MINT: opts.neiroMint || process.env.NEIRO_MINT || DEFAULT_MINT,
    SOLANA_RPC_URL:
      opts.solanaRpcUrl ||
      process.env.SOLANA_RPC_URL ||
      "https://api.mainnet-beta.solana.com",
    ROUTER_HOSTS:
      opts.routerHosts || process.env.ROUTER_HOSTS || `127.0.0.1:${port}`,
    CONFIG_CHECK_CONCURRENCY: process.env.CONFIG_CHECK_CONCURRENCY || "2",
    REGIONAL_CONFIG_BATCH_SIZE: process.env.REGIONAL_CONFIG_BATCH_SIZE || "12",
    REGIONAL_PROBE_INTERVAL_MS:
      process.env.REGIONAL_PROBE_INTERVAL_MS || "180000",
    MAX_RPC_BODY_BYTES: process.env.MAX_RPC_BODY_BYTES || "65536",
    MAX_RPC_RESPONSE_BYTES: process.env.MAX_RPC_RESPONSE_BYTES || "1048576",
    UPSTREAM_TIMEOUT_MS: process.env.UPSTREAM_TIMEOUT_MS || "30000",
  };

  const makeCtx = (): ExecutionContext =>
    ({
      waitUntil(promise: Promise<unknown>) {
        promise.catch(() => {});
      },
      passThroughOnException() {},
    }) as unknown as ExecutionContext;

  const runSync = () => {
    const controller = {
      scheduledTime: Date.now(),
      cron: "* * * * *",
      noRetry() {},
    } as ScheduledController;
    worker.scheduled(controller, env, makeCtx()).catch(() => {});
  };

  let timer: NodeJS.Timeout | undefined;
  if (!opts.skipInitialSync) {
    runSync();
    timer = setInterval(runSync, refreshIntervalMs);
    timer.unref();
  }

  const server = http.createServer(async (req, res) => {
    try {
      const origin = `http://${req.headers.host || `${host}:${port}`}`;
      const url = new URL(req.url || "/", origin);
      const chunks: Buffer[] = [];
      let total = 0;
      const maxRead = 131_072;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > maxRead) {
          res.writeHead(413, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Request body too large" }));
          return;
        }
        chunks.push(buf);
      }
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (Array.isArray(v)) headers.set(k, v.join(", "));
        else if (v !== undefined) headers.set(k, v);
      }
      // Prevent client header spoofing from bypassing the rate limiter on direct VPS deployments.
      // Only trust `cf-connecting-ip` when explicitly deployed behind a trusted proxy (`TRUST_PROXY=true`).
      const trustProxy = process.env.TRUST_PROXY === "true";
      if (!trustProxy || !headers.get("cf-connecting-ip")?.trim()) {
        headers.set(
          "cf-connecting-ip",
          req.socket.remoteAddress || "127.0.0.1",
        );
      }
      const method = req.method || "GET";
      const init: RequestInit = { method, headers };
      if (method !== "GET" && method !== "HEAD" && chunks.length > 0) {
        init.body = Buffer.concat(chunks);
      }
      const webReq = new Request(url, init) as Request & {
        cf?: { colo?: string };
      };
      webReq.cf = { colo: region };

      const webRes = await worker.fetch(
        webReq as unknown as Parameters<typeof worker.fetch>[0],
        env,
        makeCtx(),
      );
      const outHeaders: Record<string, string> = {};
      webRes.headers.forEach((v, k) => {
        outHeaders[k] = v;
      });
      res.writeHead(webRes.status, outHeaders);
      const bodyBuf = Buffer.from(await webRes.arrayBuffer());
      res.end(bodyBuf);
    } catch {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Internal router error" }));
    }
  });

  const stop = async () => {
    if (timer) clearInterval(timer);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    close();
  };

  return { server, env, runSync, stop };
}

const isMain =
  typeof process !== "undefined" &&
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/^.*\//, ""));

if (isMain) {
  const port = Number(process.env.PORT || 8787);
  const host = process.env.HOST || "0.0.0.0";
  const { server, stop } = startStandaloneServer({ port, host });
  server.listen(port, host, () => {
    console.log(`neiro-kora-router listening on http://${host}:${port}`);
  });
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      stop().finally(() => process.exit(0));
    });
  }
}
