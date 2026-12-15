import {
  preferences,
  matchesPreferences,
  PreferenceError,
} from "./preferences.js";
import { checkQuoteRequest, checkQuotes } from "./quote-check.js";
import type {
  CachedRows,
  ConfigEvent,
  Env,
  Operator,
  ReadEnv,
  RpcEnvelope,
  RpcRequest,
  Settings,
  StoredOperator,
} from "./types.js";
import {
  submissionRequest,
  submissionSuccess,
  noteSubmission,
  SUBMISSION_MAX_AGE_MS,
} from "./submission.js";
import { bounded, json } from "./policy.js";
import { forward } from "./upstream.js";
import {
  syncDirectory,
  listingFresh,
  listingConfigMatches,
} from "./directory.js";
import { selectOperator, normalizePrice } from "./selection.js";
import {
  loadRegional,
  noteQuote,
  refreshRegional,
  localFailureUntil,
} from "./regional.js";
import { probeQuote, transactionPayer } from "./probe.js";
import {
  fundingExclusion,
  fundingScope,
  MIN_SOL_LAMPORTS,
  refreshFunding,
} from "./readiness.js";
import { publicOperators } from "./lifecycle.js";
import { hotDelete, hotGet, hotSet } from "./memcache.js";
import { handleHeartbeat } from "./heartbeat.js";

const STATIC_CACHE_TTL_MS: Record<string, number> = {
  getConfig: 60_000,
  getSupportedTokens: 60_000,
  getVersion: 60_000,
  getBlockhash: 2_000,
};

const ALLOWED_KORA_METHODS = new Set([
  "getConfig",
  "getPayerSigner",
  "getSupportedTokens",
  "getBlockhash",
  "estimateTransactionFee",
  "signTransaction",
  "signAndSendTransaction",
  "signTransactionIfPaid",
  "getVersion",
  "liveness",
]);
const DEFAULT_MAX_RPC_BODY_BYTES = 65536;
function positiveSetting(env: Settings, key: keyof Settings, fallback: number) {
  const n = Number(env[key] ?? fallback);
  if (!Number.isSafeInteger(n) || n < 1) throw Error("Invalid " + key);
  return n;
}
// Minute cron prunes abandoned state in bounded batches. Keep a 15-minute
// grace beyond active measurements and lease deadlines; never delete live leases.
export async function pruneRoutingState(env: Env, now = Date.now()) {
  const cutoff = now - 900000;
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE regional_stats SET submission_json=(SELECT json_group_array(json(value)) FROM json_each(regional_stats.submission_json) WHERE json_extract(value,'$.at')>?)
   WHERE rowid IN (SELECT rowid FROM regional_stats WHERE json_extract(submission_json,'$[0].at')<=? LIMIT 500)`,
    ).bind(now - SUBMISSION_MAX_AGE_MS, now - SUBMISSION_MAX_AGE_MS),
    env.DB.prepare(
      `DELETE FROM regional_stats WHERE rowid IN (SELECT rowid FROM regional_stats WHERE failed_until<=? AND (operator_id NOT IN (SELECT id FROM operators WHERE status!='archived') OR last_probe_at=0 AND MAX(COALESCE(json_extract(config_json,'$.at'),0),COALESCE(json_extract(quote_json,'$.at'),0),COALESCE(json_extract(sample_json,'$.at'),0))<? AND COALESCE(json_extract(submission_json,'$[#-1].at'),0)<=?) LIMIT 500)`,
    ).bind(now, cutoff, now - SUBMISSION_MAX_AGE_MS),
    env.DB.prepare(
      `DELETE FROM operator_observations WHERE rowid IN (SELECT rowid FROM operator_observations WHERE operator_id NOT IN (SELECT id FROM operators) OR MAX(COALESCE(json_extract(config_json,'$.at'),0),COALESCE(json_extract(sample_json,'$.at'),0))<? LIMIT 500)`,
    ).bind(cutoff),
    env.DB.prepare(
      "DELETE FROM regional_leases WHERE rowid IN (SELECT rowid FROM regional_leases WHERE reset<? LIMIT 500)",
    ).bind(cutoff),
  ]);
}
export async function recordConfig(
  env: Env,
  origin: string,
  row: Operator,
  event: ConfigEvent,
) {
  const current = await env.DB.prepare("SELECT data FROM operators WHERE id=?")
    .bind(row.id)
    .first<StoredOperator>();
  if (!current) return;
  row = JSON.parse(current.data) as Operator;
  const exclusion = event.ok
    ? fundingExclusion(row, await fundingScope(env)) ||
      (!listingFresh(row) ? "listing-expired-or-unchecked" : null) ||
      (!listingConfigMatches(row, event.config)
        ? "listing-config-mismatch"
        : null)
    : "kora-config-unavailable";
  const ready = event.ok && !exclusion;
  const status = ready ? "active" : "offline";
  // Atomic predicate prevents a concurrent identity/ownership rejection from
  // being overwritten by a configuration-only health success.
  await env.DB.prepare(
    `UPDATE operators SET status=?,checked_at=?,data=json_set(data,
 '$.status',?,'$.healthy',json(?),'$.checkedAt',?,'$.price',
 CASE WHEN ? THEN json(?) ELSE json_extract(data,'$.price') END,
 '$.enabledMethods',CASE WHEN ? THEN json(?) ELSE json_extract(data,'$.enabledMethods') END,
 '$.lastSuccessfulAt',CASE WHEN ? THEN ? ELSE json_extract(data,'$.lastSuccessfulAt') END,
 '$.offlineSince',CASE WHEN ? THEN NULL ELSE COALESCE(json_extract(data,'$.offlineSince'),?) END,
 '$.failureReason',?)
 WHERE id=? AND status IN ('active','offline') AND checked_at<=? AND COALESCE(json_extract(data,'$.listing.checkedAt'),0)=? AND COALESCE(json_extract(data,'$.funding.at'),0)=?`,
  )
    .bind(
      status,
      event.at,
      status,
      ready ? "true" : "false",
      event.at,
      event.ok ? 1 : 0,
      JSON.stringify(
        (event.ok ? event.config.validation_config?.price : null) ?? null,
      ),
      event.ok ? 1 : 0,
      JSON.stringify(event.ok ? event.config.enabled_methods : {}),
      ready ? 1 : 0,
      event.at,
      ready ? 1 : 0,
      event.at,
      exclusion,
      row.id,
      event.at,
      row.listing?.checkedAt || 0,
      row.funding?.at || 0,
    )
    .run();
  // Successful refreshes do not evict the local routing snapshot.
  if (!ready) {
    hotDelete(`pool:${origin}`, env.DB);
    await (globalThis as { caches?: CacheStorage }).caches?.default?.delete(
      new Request(origin + "/_pool-onchain-v1"),
    );
  }
}
const refresh = (rows: Operator[], env: Env, origin: string, region: string) =>
  refreshRegional(
    rows.filter(
      (row) =>
        listingFresh(row) &&
        ["active", "offline"].includes(row.status) &&
        row.funding?.ready === true &&
        row.funding.lamports >= MIN_SOL_LAMPORTS,
    ),
    env,
    origin,
    region,
    (row) => probeQuote(row, env.NEIRO_MINT),
    { onConfig: (row, event) => recordConfig(env, origin, row, event) },
  );
async function scheduledRefresh(env: Env) {
  await syncDirectory(env);
  await refreshFunding(env);
  await pruneRoutingState(env);
  const origin =
    "https://" + (env.ROUTER_HOSTS || "router.invalid").split(",")[0];
  const stored = await env.DB.prepare(
    "SELECT data FROM operators WHERE status IN ('active','offline')",
  ).all<StoredOperator>();
  await refresh(
    stored.results.map((x) => JSON.parse(x.data) as Operator),
    env,
    origin,
    "SCHEDULED",
  );
}
async function pool(env: ReadEnv, ctx: ExecutionContext, origin: string) {
  const memKey = `pool:${origin}`,
    key = new Request(origin + "/_pool-onchain-v1"),
    refreshKey = new Request(origin + "/_pool-onchain-refresh-v1"),
    cacheApi = (globalThis as { caches?: CacheStorage }).caches?.default;
  const fresh = (rows: Operator[]) => {
    const now = Date.now();
    return rows.map((row) => ({
      ...row,
      healthy:
        row.status === "active" &&
        row.healthy === true &&
        listingFresh(row, now) &&
        row.checkedAt <= now &&
        row.checkedAt > now - 300000,
    }));
  };
  const memHit = hotGet<CachedRows<Operator>>(memKey, env.DB);
  const previous = memHit
    ? memHit
    : await (async () => {
        const hit = await cacheApi?.match(key);
        return hit ? await hit.json<CachedRows<Operator>>() : null;
      })();
  const age = previous ? Date.now() - previous.at : Infinity;
  async function update() {
    const at = Date.now();
    const result = await env.DB.prepare(
      "SELECT data FROM operators WHERE status!='pending' AND json_extract(data,'$.payer') IS NOT NULL",
    ).all<StoredOperator>();
    const value: CachedRows<Operator> = {
      at,
      rows: result.results.map((r) => JSON.parse(r.data) as Operator),
    };
    hotSet(memKey, value, 15000, env.DB);
    await cacheApi?.put(
      key,
      Response.json(value, { headers: { "cache-control": "max-age=120" } }),
    );
    return value.rows;
  }
  // Do not serve a newly expired eligibility snapshot while fresher evidence
  // may already be in D1. Refresh once on the transition, not on every request
  // for an operator that was already offline when the snapshot was loaded.
  const usableAt = (row: Operator, at: number) =>
    row.status === "active" &&
    row.healthy === true &&
    listingFresh(row, at) &&
    row.checkedAt <= at &&
    at - row.checkedAt < 300000 &&
    !fundingExclusion(row, row.funding?.scope || "", at);
  if (
    previous &&
    age >= 0 &&
    age < 120000 &&
    previous.rows.some(
      (row) => usableAt(row, previous.at) && !usableAt(row, Date.now()),
    )
  )
    return fresh(await update());
  if (age >= 0 && age < 60000) {
    if (!memHit && previous)
      hotSet(memKey, previous, Math.min(15000, 60000 - age), env.DB);
    return fresh(previous!.rows);
  }
  if (age >= 60000 && age < 120000) {
    ctx.waitUntil(
      (async () => {
        const memRef = `pool-ref:${origin}`;
        if (
          hotGet<boolean>(memRef, env.DB) ||
          (await cacheApi?.match(refreshKey))
        )
          return;
        hotSet(memRef, true, 5000, env.DB);
        await cacheApi?.put(
          refreshKey,
          new Response("1", { headers: { "cache-control": "max-age=5" } }),
        );
        await update();
      })().catch(() => {}),
    );
    return fresh(previous!.rows);
  }
  return fresh(await update());
}
function regionalCandidates(rows: Operator[], region: string, scope: string) {
  const now = Date.now();
  return rows.map((row) => {
    const c = row.configStats,
      fresh =
        c?.region === region &&
        Number.isSafeInteger(c.at) &&
        c.at <= now &&
        now - c.at < 300000;
    return {
      ...row,
      healthy:
        row.healthy &&
        listingFresh(row, now) &&
        !fundingExclusion(row, scope, now) &&
        row.failedUntil! <= now &&
        !(fresh && c.failed),
      failureReason:
        row.status === "archived"
          ? "archived-after-prolonged-outage"
          : !listingFresh(row, now)
            ? "listing-expired-or-unchecked"
            : fundingExclusion(row, scope, now) ||
              (fresh && c.failed
                ? "local-config-check-failed"
                : row.failureReason),
      latencyMs:
        fresh &&
        typeof c.latencyMs === "number" &&
        Number.isFinite(c.latencyMs) &&
        c.latencyMs >= 0
          ? c.latencyMs
          : 1e9,
      price: row.price,
    };
  });
}
async function chooseAvailable(
  rows: Operator[],
  options: Parameters<typeof selectOperator>[1],
  origin: string,
  region: string,
  scope?: object | null,
) {
  for (let attempt = 0; attempt <= rows.length; attempt++) {
    const chosen = selectOperator(rows, options);
    if (
      (await localFailureUntil(origin, region, chosen.id, scope)) <= Date.now()
    )
      return chosen;
    rows.find((row) => row.id === chosen.id)!.healthy = false;
  }
  throw Error("Selected provider unavailable");
}
export default {
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(scheduledRefresh(env));
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // Routing snapshots tolerate bounded staleness. Admission and coordination
    // retain the primary binding; each request owns its read-only session.
    let readEnv: ReadEnv;
    const routingEnv = () =>
      (readEnv ??= { ...env, DB: env.DB.withSession("first-unconstrained") });
    if (request.method === "OPTIONS")
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET, POST, OPTIONS",
          "access-control-allow-headers": "content-type",
          "access-control-max-age": "86400",
        },
      });
    if (url.pathname === "/healthz")
      return json({
        ok: true,
        mode: "onchain-discovery",
        colo: request.cf?.colo || "unknown",
      });
    if (
      !(
        await env.REQUEST_LIMIT.limit({
          key: request.headers.get("cf-connecting-ip") || "unknown",
        })
      ).success
    )
      return json({ error: "Request limit reached" }, 429);
    if (url.pathname === "/heartbeat" && request.method === "POST") {
      try {
        const raw = await bounded(request, 2048);
        const hb = await handleHeartbeat(raw, env, url.origin);
        return json(hb.body, hb.status);
      } catch (err) {
        if (err instanceof Error && err.message === "Body limit")
          return json({ error: "Heartbeat body too large" }, 413);
        return json({ error: "Invalid heartbeat request" }, 400);
      }
    }
    if (url.pathname === "/select" && request.method === "GET") {
      try {
        const prefs = preferences(url.searchParams),
          region = request.cf?.colo || "unknown";
        const [base, scope] = await Promise.all([
          pool(routingEnv(), ctx, url.origin),
          fundingScope(env),
        ]);
        ctx.waitUntil(refresh(base, env, url.origin, region).catch(() => {}));
        const rows = regionalCandidates(
          await loadRegional(base, routingEnv(), url.origin, region, ctx),
          region,
          scope,
        );
        for (const row of rows)
          if (!matchesPreferences(row, prefs)) row.healthy = false;
        const chosen = await chooseAvailable(
          rows,
          {
            mode: url.searchParams.get("selection") || "fastest",
            payer: url.searchParams.get("provider") || undefined,
            operatorId: url.searchParams.get("operator") || undefined,
            priceGroup: url.searchParams.get("priceGroup") || undefined,
            region,
          },
          url.origin,
          region,
          routingEnv().DB,
        );
        const pinned = new URL("/rpc", url.origin);
        for (const key of ["selection", "priceGroup", "maxMarkupBps", "method"])
          if (url.searchParams.has(key))
            pinned.searchParams.set(key, url.searchParams.get(key)!);
        pinned.searchParams.set("provider", chosen.payer);
        pinned.searchParams.set("operator", chosen.id);
        const rpcUrl = pinned.href;
        if (prefs.maxFeeNeiroRaw !== undefined)
          pinned.searchParams.set("maxFeeNeiroRaw", prefs.maxFeeNeiroRaw);
        return json({
          provider: chosen.payer,
          operator: chosen.id,
          paymentAddress: chosen.paymentAddress,
          rpcUrl,
          quoteUrl: pinned.href,
          preferences: prefs,
          measurementColo: region,
          selectionBasis: chosen.selectionBasis,
          latencySource: chosen.latencyBasis || "pinned",
          advertisedPrice: normalizePrice(chosen.price),
          checkedAt: chosen.checkedAt,
          sampleQuote: chosen.sampleQuote
            ? {
                ...chosen.sampleQuote,
                stale: Date.now() - chosen.sampleQuote.at >= 660000,
              }
            : null,
          feeCapScope:
            prefs.maxFeeNeiroRaw === undefined
              ? null
              : "actual unsigned quote response only; client must verify final transaction",
        });
      } catch (error) {
        const badInput =
          error instanceof PreferenceError ||
          (error instanceof Error &&
            error.message === "Invalid selection options");
        return json(
          {
            error: badInput
              ? (error as Error).message
              : "No eligible operator matches the requested preferences",
          },
          badInput ? 400 : 503,
        );
      }
    }
    if (url.pathname === "/operators" && request.method === "GET") {
      try {
        const region = request.cf?.colo || "unknown";
        const [baseRows, scope] = await Promise.all([
          pool(routingEnv(), ctx, url.origin),
          fundingScope(env),
        ]);
        ctx.waitUntil(
          refresh(baseRows, env, url.origin, region).catch(() => {}),
        );
        const rows = regionalCandidates(
          await loadRegional(baseRows, routingEnv(), url.origin, region, ctx),
          region,
          scope,
        );
        return json({
          measurementColo: region,
          operators: publicOperators(
            rows,
            url.searchParams.get("includeInactive") === "true",
          ).map((r) => ({
            id: r.id,
            payer: r.payer,
            listing: r.listing,
            enabledMethods: r.enabledMethods,
            eligible: !!r.healthy,
            status: r.status,
            lastSuccessfulAt: r.lastSuccessfulAt ?? null,
            lastHeartbeatAt: r.lastHeartbeatAt ?? null,
            offlineSince: r.offlineSince ?? null,
            failureReason: r.healthy
              ? null
              : (r.failureReason ?? "health-stale-or-unavailable"),
            archivedAt: r.archivedAt ?? null,
            latencyMs: r.latencyMs === 1e9 ? null : r.latencyMs,
            price: normalizePrice(r.price),
            submissionStats: r.submissionStats,
            quoteEwmaMs:
              r.quoteStats?.region === region &&
              r.quoteStats.at <= Date.now() &&
              Date.now() - r.quoteStats.at < 300000
                ? r.quoteStats.ewmaMs
                : null,
            sampleEwmaMs:
              r.sampleStats?.region === region &&
              r.sampleStats.at <= Date.now() &&
              Date.now() - r.sampleStats.at < 300000
                ? r.sampleStats.ewmaMs
                : null,
            checkedAt: r.checkedAt,
            sampleQuote: r.sampleQuote
              ? {
                  ...r.sampleQuote,
                  stale: Date.now() - r.sampleQuote.at > 660000,
                }
              : null,
          })),
        });
      } catch {
        return json({ error: "Directory unavailable" }, 503);
      }
    }
    if (url.pathname !== "/rpc") return json({ error: "Not found" }, 404);
    if (request.method !== "POST") return json({ error: "POST required" }, 405);
    let id: unknown = null;
    let chosen: Operator | undefined;
    let region = request.cf?.colo || "unknown",
      isQuote = false;
    let submissionBody: RpcRequest | undefined;
    let forwardStarted: number | undefined;
    try {
      if (request.headers.has("x-neiro-router-hop"))
        return json({ error: "Routing loop" }, 400);
      let raw: string;
      try {
        raw = await bounded(
          request,
          positiveSetting(
            env,
            "MAX_RPC_BODY_BYTES",
            DEFAULT_MAX_RPC_BODY_BYTES,
          ),
        );
      } catch (err) {
        if (err instanceof Error && err.message === "Body limit")
          return json({ error: "Request body too large" }, 413);
        return json({ error: "Invalid request body" }, 400);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return json({ error: "Invalid JSON-RPC request" }, 400);
      }
      if (Array.isArray(parsed))
        return json(
          {
            jsonrpc: "2.0",
            id: null,
            error: {
              code: -32600,
              message: "JSON-RPC batches are not supported",
            },
          },
          400,
        );
      const body = parsed as RpcRequest;
      if (
        !body ||
        typeof body !== "object" ||
        body.jsonrpc !== "2.0" ||
        typeof body.method !== "string"
      )
        return json({ error: "Invalid JSON-RPC request" }, 400);
      id = body.id ?? null;
      if (!ALLOWED_KORA_METHODS.has(body.method))
        return json(
          {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32601,
              message: "Unsupported Kora method",
            },
          },
          400,
        );
      const calls = [body];
      const prefs = preferences(url.searchParams);
      checkQuoteRequest(body, prefs.maxFeeNeiroRaw, env.NEIRO_MINT);
      const [baseRows, scope] = await Promise.all([
        pool(routingEnv(), ctx, url.origin),
        fundingScope(env),
      ]);
      ctx.waitUntil(refresh(baseRows, env, url.origin, region).catch(() => {}));
      const rows = regionalCandidates(
        await loadRegional(baseRows, routingEnv(), url.origin, region, ctx),
        region,
        scope,
      );
      const queryPayer = url.searchParams.get("provider") || undefined,
        operatorId = url.searchParams.get("operator") || undefined;
      const pins: unknown[] = [queryPayer];
      let unknownTransaction = false;
      for (const call of calls) {
        const params = call.params;
        if (params && typeof params === "object" && !Array.isArray(params)) {
          if (params.signer_key !== undefined) pins.push(params.signer_key);
          for (const transaction of [
            params.transaction,
            ...(Array.isArray(params.transactions) ? params.transactions : []),
          ]) {
            if (typeof transaction !== "string") continue;
            const payer = transactionPayer(transaction);
            if (payer) pins.push(payer);
            else unknownTransaction = true;
          }
        }
      }
      const specified = pins.filter((value) => value !== undefined);
      if (new Set(specified).size > 1)
        return json(
          {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32602,
              message: "Conflicting provider or transaction payer",
            },
          },
          400,
        );
      if (unknownTransaction && !specified.length && !operatorId)
        return json(
          {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32602,
              message:
                "Specify provider or operator for an unrecognized transaction encoding; it will be forwarded unchanged",
            },
          },
          400,
        );
      // Enforce signing capability requirements for signing methods.
      const required = calls.flatMap((call) => {
        if (call.method === "signTransaction") return ["sign_transaction"];
        if (call.method === "signAndSendTransaction")
          return ["sign_and_send_transaction"];
        if (call.method === "signTransactionIfPaid")
          return ["sign_transaction_if_paid"];
        return [];
      });
      for (const row of rows)
        if (
          !matchesPreferences(row, prefs) ||
          required.some((method) => row.enabledMethods?.[method] !== true)
        )
          row.healthy = false;
      const mode = url.searchParams.get("selection") || "fastest",
        priceGroup = url.searchParams.get("priceGroup") || undefined;
      // Exclude locally observed failures before sending anything upstream.
      // Usually one cache read; explicit pins still fail instead of switching payer.
      chosen = await chooseAvailable(
        rows,
        { mode, payer: specified[0], operatorId, priceGroup, region },
        url.origin,
        region,
        routingEnv().DB,
      );
      isQuote = body.method === "estimateTransactionFee";
      submissionBody = submissionRequest(body) ? body : undefined;
      forwardStarted = Date.now();
      if (!chosen) throw Error("Selected provider unavailable");
      const emptyParams =
        body.params === undefined ||
        body.params === null ||
        (Array.isArray(body.params) && body.params.length === 0) ||
        (typeof body.params === "object" &&
          !Array.isArray(body.params) &&
          Object.keys(body.params).length === 0);
      const staticTtl =
        emptyParams && typeof body.method === "string"
          ? STATIC_CACHE_TTL_MS[body.method]
          : undefined;
      const staticKey = staticTtl
        ? `rpc-static:${chosen.id}:${body.method}`
        : null;
      if (staticKey) {
        const cachedResult = hotGet<unknown>(staticKey, routingEnv().DB);
        if (cachedResult !== undefined) {
          const routing = {
            provider: chosen.payer,
            providerId: chosen.id,
            upstreamMs: 0,
            colo: region,
            selection: chosen.selectionBasis || "pinned",
            advertisedPrice: normalizePrice(chosen.price),
            latencySource: "edge-cache",
            cache: "HIT",
          };
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id, result: cachedResult }),
            {
              status: 200,
              headers: {
                "content-type": "application/json",
                "access-control-allow-origin": "*",
                "access-control-expose-headers":
                  "x-neiro-routing, x-neiro-cache",
                "cache-control": "no-store",
                "x-neiro-cache": "HIT",
                "x-neiro-routing": JSON.stringify(routing),
              },
            },
          );
        }
      }
      const result = await forward(
        chosen.url,
        raw,
        positiveSetting(env, "UPSTREAM_TIMEOUT_MS", 30000),
        positiveSetting(env, "MAX_RPC_RESPONSE_BYTES", 1048576),
      );
      if (
        staticKey &&
        staticTtl &&
        result.status >= 200 &&
        result.status < 300 &&
        result.value &&
        typeof result.value === "object" &&
        "result" in result.value &&
        !("error" in result.value)
      ) {
        const resVal = (result.value as RpcEnvelope).result;
        const cacheable =
          body.method !== "getBlockhash" ||
          (!!resVal &&
            typeof resVal === "object" &&
            typeof (resVal as Record<string, unknown>).blockhash === "string");
        if (cacheable) {
          hotSet(staticKey, resVal, staticTtl, routingEnv().DB);
        }
      }
      if (result.status >= 200 && result.status < 300) {
        const failure = checkQuotes(
          body,
          result.value,
          chosen,
          prefs.maxFeeNeiroRaw,
        );
        if (failure) {
          if (failure.status === 502)
            ctx.waitUntil(
              noteQuote(chosen, env, url.origin, region, {
                ok: false,
                kind: "protocol",
              }).catch(() => {}),
            );
          return json(
            {
              jsonrpc: "2.0",
              id,
              error: { code: failure.code, message: failure.message },
            },
            failure.status,
          );
        }
      }
      const responseValue = result.value as RpcEnvelope | undefined;
      if (submissionBody)
        ctx.waitUntil(
          noteSubmission(chosen, env, url.origin, region, {
            ok:
              result.status >= 200 &&
              result.status < 300 &&
              submissionSuccess(submissionBody, result.value),
            ms: result.ms,
          }).catch(() => {}),
        );
      if (!isQuote && (result.status >= 500 || result.status === 429))
        ctx.waitUntil(
          noteQuote(chosen, env, url.origin, region, {
            ok: false,
            kind: "transport",
          }).catch(() => {}),
        );
      if (isQuote)
        ctx.waitUntil(
          noteQuote(chosen, env, url.origin, region, {
            ok:
              result.status >= 200 &&
              result.status < 300 &&
              !!responseValue?.result &&
              !responseValue.error,
            ms: result.ms,
            kind:
              result.status >= 500 || result.status === 429
                ? "transport"
                : responseValue?.error
                  ? "business"
                  : "traffic",
          }).catch(() => {}),
        );
      const q = chosen.sampleStats,
        routing = {
          provider: chosen.payer,
          providerId: chosen.id,
          upstreamMs: result.ms,
          colo: region,
          selection: chosen.selectionBasis || "pinned",
          advertisedPrice: normalizePrice(chosen.price),
          latencySource: chosen.latencyBasis || "cold-start",
          submissionStats: chosen.submissionStats ?? null,
          quoteEwmaMs:
            chosen.latencyBasis === "regional-sample-quote-ewma"
              ? q?.ewmaMs
              : null,
          configMs: chosen.latencyMs === 1e9 ? null : chosen.latencyMs,
          configEwmaMs: chosen.configStats?.ewmaMs ?? null,
        };
      // Raw upstream response preserves all numbers, errors and transaction bytes.
      return new Response(result.text || null, {
        status: result.status,
        headers: {
          "content-type": "application/json",
          "access-control-allow-origin": "*",
          "access-control-expose-headers": "x-neiro-routing",
          "cache-control": "no-store",
          "x-neiro-routing": JSON.stringify(routing),
        },
      });
    } catch (e) {
      if (e instanceof PreferenceError)
        return json(
          { jsonrpc: "2.0", id, error: { code: -32602, message: e.message } },
          400,
        );
      if (chosen && submissionBody && forwardStarted !== undefined)
        ctx.waitUntil(
          noteSubmission(chosen, env, url.origin, region, {
            ok: false,
            ms: Date.now() - forwardStarted,
          }).catch(() => {}),
        );
      if (chosen)
        ctx.waitUntil(
          noteQuote(chosen, env, url.origin, region, {
            ok: false,
            kind: "transport",
          }).catch(() => {}),
        );
      const selectionErrors = [
        "Incomparable advertised pricing; specify priceGroup",
        "Invalid selection options",
        "Selected payer is ambiguous; pin operator ID",
        "Incomparable sample quotes",
        "Incomparable regional sample quotes",
      ];
      return json(
        {
          jsonrpc: "2.0",
          id,
          error: {
            code: selectionErrors.includes((e as Error).message)
              ? -32602
              : -32001,
            message: selectionErrors.includes((e as Error).message)
              ? (e as Error).message
              : "Provider unavailable; requests are never automatically resubmitted",
          },
        },
        selectionErrors.includes((e as Error).message) ? 400 : 503,
      );
    }
  },
} satisfies ExportedHandler<Env>;
