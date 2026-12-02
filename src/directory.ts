import { Buffer } from "node:buffer";
import { PROGRAM, MAGIC, MINT, readRecord } from "./listing/read-record.mjs";
import { bounded, endpoint } from "./policy.js";
import { MAINNET_GENESIS } from "./readiness.js";
import { normalizePrice } from "./selection.js";
import { isRecord } from "./types.js";
import type { Env, KoraConfig, Registration, Settings } from "./types.js";

// One shared scan every five minutes; cached discovery snapshot expires after
// fifteen minutes. Live availability, SOL/ATA funding and fee terms are checked
// directly against Solana RPC and stock Kora (no 48-hour block-anchor TTL).
export const DIRECTORY_INTERVAL_MS = 300_000;
export const DIRECTORY_MAX_AGE_MS = 900_000;
export function listingFresh(row: Registration, now = Date.now()) {
  const value = row.listing;
  return (
    !!value &&
    value.checkedAt <= now &&
    now - value.checkedAt < DIRECTORY_MAX_AGE_MS
  );
}
export function listingConfigMatches(row: Registration, config: KoraConfig) {
  const terms = row.listing?.terms;
  return (
    !!terms &&
    Array.isArray(config.fee_payers) &&
    config.fee_payers.includes(row.payer) &&
    JSON.stringify(normalizePrice(terms.price)) ===
      JSON.stringify(normalizePrice(config.validation_config?.price)) &&
    config.validation_config?.price_source === terms.oracle
  );
}
export async function chainRpc(
  env: Settings,
  method: string,
  params: unknown[] = [],
): Promise<unknown> {
  const response = await fetch(
    env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      redirect: "manual",
      signal: AbortSignal.timeout(8000),
    },
  );
  if (!response.ok) throw Error("directory-rpc-unavailable");
  const value: unknown = JSON.parse(await bounded(response, 8 * 1024 * 1024));
  if (
    !isRecord(value) ||
    value.jsonrpc !== "2.0" ||
    value.id !== 1 ||
    "error" in value ||
    !("result" in value)
  ) {
    const err = Error("directory-rpc-invalid") as Error & { rpcCode?: number };
    if (
      isRecord(value) &&
      isRecord(value.error) &&
      typeof value.error.code === "number"
    )
      err.rpcCode = value.error.code;
    throw err;
  }
  return value.result;
}
type Rpc = (method: string, params?: unknown[]) => Promise<unknown>;
export async function discover(
  env: Settings,
  rpc: Rpc = (m, p) => chainRpc(env, m, p),
  now = Date.now(),
) {
  if (
    env.NEIRO_MINT !== MINT ||
    (await rpc("getGenesisHash")) !== MAINNET_GENESIS
  )
    throw Error("directory-network-mismatch");
  const scan = await rpc("getProgramAccounts", [
    PROGRAM,
    {
      commitment: "finalized",
      encoding: "base64",
      withContext: true,
      filters: [
        { dataSize: 733 },
        {
          memcmp: {
            offset: 33,
            bytes: Buffer.from(MAGIC).toString("base64"),
            encoding: "base64",
          },
        },
      ],
    },
  ]);
  if (
    !isRecord(scan) ||
    !isRecord(scan.context) ||
    !Number.isSafeInteger(scan.context.slot) ||
    !Array.isArray(scan.value)
  )
    throw Error("directory-scan-invalid");
  const rows: Registration[] = [];
  let rejected = 0;
  // Authenticate signed v6/v5 listings offline (no getBlock or Clock calls).
  // No remote endpoint is contacted until its signed listing has been verified
  // and its SOL/ATA funding has been confirmed by readiness.ts.
  for (const candidate of scan.value) {
    try {
      if (
        !isRecord(candidate) ||
        typeof candidate.pubkey !== "string" ||
        !isRecord(candidate.account)
      )
        throw Error("record");
      const terms = readRecord(
        candidate.pubkey,
        candidate.account,
        MAINNET_GENESIS,
      );
      const url = endpoint(
        String(terms.url),
        (env.ROUTER_HOSTS || "").split(","),
      );
      // A changed endpoint or pricing/identity gets new measurements; unchanged
      // terms retain routing history across directory refreshes.
      const identity = JSON.stringify([
        candidate.pubkey,
        url,
        terms.operator,
        terms.payment,
        normalizePrice(terms.price),
        terms.oracle,
      ]);
      const digest = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(identity),
      );
      const id = Array.from(new Uint8Array(digest), (b) =>
        b.toString(16).padStart(2, "0"),
      )
        .join("")
        .slice(0, 32);
      rows.push({
        id,
        url,
        payer: String(terms.operator),
        paymentAddress: String(terms.payment),
        price: terms.price,
        createdAt: now,
        checkedAt: 0,
        status: "offline",
        healthy: false,
        listing: {
          record: candidate.pubkey,
          checkedAt: now,
          terms,
        },
      });
    } catch {
      rejected++;
    }
  }
  return { rows, scanned: scan.value.length, rejected };
}
export async function syncDirectory(env: Env) {
  const now = Date.now();
  const lease = await env.DB.prepare(
    "INSERT INTO regional_leases(id,n,reset) VALUES ('onchain-directory',1,?) ON CONFLICT(id) DO UPDATE SET reset=excluded.reset WHERE regional_leases.reset<=? RETURNING id",
  )
    .bind(now + DIRECTORY_INTERVAL_MS, now)
    .first();
  if (!lease) return;
  try {
    const result = await discover(env, undefined, now);
    const statements = result.rows.map((row) =>
      env.DB.prepare(
        `INSERT INTO operators(id,host,status,created_at,checked_at,last_attempt,data) VALUES (?,?,?,?,0,0,?)
      ON CONFLICT(id) DO UPDATE SET data=json_set(operators.data,'$.listing',json(?)) WHERE COALESCE(json_extract(operators.data,'$.listing.checkedAt'),0)<=?`,
      ).bind(
        row.id,
        new URL(row.url).hostname,
        row.status,
        now,
        JSON.stringify(row),
        JSON.stringify(row.listing),
        now,
      ),
    );
    // Upsert in bounded chunks before pruning retired rows, so large scans stay
    // within D1 batch limits and partial failures never delete live operators.
    const CHUNK = 100;
    const retire = env.DB.prepare(
      "DELETE FROM operators WHERE COALESCE(json_extract(data,'$.listing.checkedAt'),0)<?",
    ).bind(now);
    if (statements.length < CHUNK) {
      await env.DB.batch([...statements, retire]);
    } else {
      for (let i = 0; i < statements.length; i += CHUNK)
        await env.DB.batch(statements.slice(i, i + CHUNK));
      await retire.run();
    }
    console.log("directory_refresh", {
      scanned: result.scanned,
      accepted: result.rows.length,
      rejected: result.rejected,
    });
  } catch {
    console.error("directory_refresh_failed");
    // Back off to the next minute; existing evidence is never re-dated on errors.
    await env.DB.prepare(
      "UPDATE regional_leases SET reset=? WHERE id='onchain-directory'",
    )
      .bind(Date.now() + 60000)
      .run();
  }
}
