import { Buffer } from "node:buffer";
import { verifyAttestation } from "./listing/read-record.mjs";
import { hotDelete, hotGet, hotSet } from "./memcache.js";
import { isRecord } from "./types.js";
import type { Env, Operator, Registration, StoredOperator } from "./types.js";

/** Signed push heartbeat window: prevents replay while tolerating minor clock skew. */
export const HEARTBEAT_SKEW_MS = 120_000;
/** Heartbeat stays fresh for 10 minutes (operators ping every ~5 minutes). */
export const HEARTBEAT_FRESH_MS = 600_000;
/** Minimum interval between D1 writes per operator for heartbeats. */
export const HEARTBEAT_WRITE_THROTTLE_MS = 60_000;
/** Suggested operator ping interval returned in heartbeat responses. */
export const HEARTBEAT_INTERVAL_MS = 300_000;

export function heartbeatMessage(
  payer: string,
  nodeId: string,
  ts: number,
): Buffer {
  return Buffer.from(`npn-heartbeat-v1:${payer}:${nodeId}:${ts}`, "utf8");
}

/**
 * Exponential probe backoff for offline/abandoned on-chain listings.
 *
 * Active operators and operators with a fresh signed heartbeat are checked at
 * the normal interval. Dead listings without heartbeats back off aggressively
 * (3m -> 15m -> 1h -> 6h) so thousands of abandoned records cost ~0 probes.
 */
export function probeBackoffMs(
  row: Pick<Registration, "status" | "offlineSince" | "lastHeartbeatAt">,
  baseIntervalMs: number,
  now = Date.now(),
): number {
  if (row.status === "active") return baseIntervalMs;
  if (
    typeof row.lastHeartbeatAt === "number" &&
    row.lastHeartbeatAt <= now &&
    now - row.lastHeartbeatAt < HEARTBEAT_FRESH_MS
  ) {
    return baseIntervalMs;
  }
  const offlineSince =
    typeof row.offlineSince === "number" && row.offlineSince > 0
      ? row.offlineSince
      : 0;
  if (!offlineSince || now <= offlineSince) return baseIntervalMs;
  const offlineFor = now - offlineSince;
  if (offlineFor < 600_000) return baseIntervalMs; // < 10 min: normal (3m)
  if (offlineFor < 3_600_000) return Math.max(baseIntervalMs, 900_000); // < 1h: 15m
  if (offlineFor < 86_400_000) return Math.max(baseIntervalMs, 3_600_000); // < 24h: 1h
  return Math.max(baseIntervalMs, 21_600_000); // >= 24h dormant: 6h
}

export interface HeartbeatResult {
  status: number;
  body: Record<string, unknown>;
}

export async function handleHeartbeat(
  rawBody: string,
  env: Env,
  origin: string,
  now = Date.now(),
): Promise<HeartbeatResult> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return { status: 400, body: { error: "Invalid JSON heartbeat" } };
  }
  if (!isRecord(parsed)) {
    return { status: 400, body: { error: "Invalid heartbeat payload" } };
  }
  const payer = typeof parsed.payer === "string" ? parsed.payer.trim() : "";
  const nodeId = typeof parsed.nodeId === "string" ? parsed.nodeId.trim() : "";
  const ts = parsed.ts;
  const sigB64 = typeof parsed.sig === "string" ? parsed.sig.trim() : "";
  if (
    payer.length < 32 ||
    payer.length > 44 ||
    (nodeId && (nodeId.length < 32 || nodeId.length > 44)) ||
    typeof ts !== "number" ||
    !Number.isSafeInteger(ts) ||
    !sigB64
  ) {
    return {
      status: 400,
      body: { error: "Missing or malformed heartbeat fields" },
    };
  }
  if (Math.abs(now - ts) > HEARTBEAT_SKEW_MS) {
    return {
      status: 400,
      body: { error: "Heartbeat timestamp outside allowed window" },
    };
  }
  let sigBytes: Buffer;
  try {
    sigBytes = Buffer.from(sigB64, "base64");
  } catch {
    return { status: 400, body: { error: "Invalid signature encoding" } };
  }
  if (sigBytes.length !== 64) {
    return { status: 400, body: { error: "Invalid Ed25519 signature length" } };
  }

  // Look up matching listed operator(s) in D1 by payer (and nodeId for v7).
  const stored = await env.DB.prepare(
    "SELECT data FROM operators WHERE status IN ('active','offline') AND json_extract(data,'$.payer')=?",
  )
    .bind(payer)
    .all<StoredOperator>();
  const rows = (stored.results || [])
    .map((r) => {
      try {
        return JSON.parse(r.data) as Operator;
      } catch {
        return null;
      }
    })
    .filter((r): r is Operator => r !== null);
  const target = nodeId
    ? rows.find((r) => r.listing?.terms?.node === nodeId)
    : rows[0];
  if (!target) {
    return {
      status: 404,
      body: { error: "Operator listing not found on-chain yet" },
    };
  }

  // Verify signature using v7 node key (when provided) or operator payer key.
  const signerKey =
    nodeId && target.listing?.terms?.node === nodeId ? nodeId : target.payer;
  const msg = heartbeatMessage(payer, nodeId, ts);
  let valid = false;
  try {
    valid = verifyAttestation(signerKey, msg, sigBytes);
  } catch {
    valid = false;
  }
  if (!valid) {
    return { status: 401, body: { error: "Invalid heartbeat signature" } };
  }

  const throttleKey = `hb:${target.id}`;
  const throttled = !!hotGet<number>(throttleKey, env.DB);
  if (!throttled) {
    await env.DB.prepare(
      `UPDATE operators SET data=json_set(data,'$.lastHeartbeatAt',?) WHERE id=?`,
    )
      .bind(now, target.id)
      .run();
    hotSet(throttleKey, now, HEARTBEAT_WRITE_THROTTLE_MS, env.DB);
    if (target.status === "offline") {
      hotDelete(`pool:${origin}`, env.DB);
      await (globalThis as { caches?: CacheStorage }).caches?.default?.delete(
        new Request(origin + "/_pool-onchain-v1"),
      );
    }
  }

  return {
    status: 200,
    body: {
      ok: true,
      id: target.id,
      status: target.status,
      recordedAt: now,
      nextHeartbeatMs: HEARTBEAT_INTERVAL_MS,
    },
  };
}
