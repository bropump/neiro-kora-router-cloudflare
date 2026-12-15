import type { RpcEnvelope } from "./types.js";
import { bounded } from "./policy.js";

/**
 * Defense-in-depth SSRF guard for standalone Node.js VPS / Bunny deployments.
 * Cloudflare Workers already enforces `global_fetch_strictly_public` at the
 * socket layer; on Node.js we resolve DNS and reject any private, loopback,
 * link-local (cloud metadata), CGNAT, or multicast IP before calling fetch().
 */
export function isPrivateIp(ip: string): boolean {
  const lower = ip.toLowerCase().trim();
  if (lower.startsWith("::ffff:")) return isPrivateIp(lower.slice(7));
  if (lower.includes(":")) {
    return (
      lower === "::" ||
      lower === "::1" ||
      lower.startsWith("fc") ||
      lower.startsWith("fd") ||
      lower.startsWith("fe8") ||
      lower.startsWith("fe9") ||
      lower.startsWith("fea") ||
      lower.startsWith("feb") ||
      lower.startsWith("ff")
    );
  }
  const parts = lower.split(".").map(Number);
  if (
    parts.length !== 4 ||
    parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
  )
    return true;
  const [a, b] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

let nodeDnsLookup:
  | ((host: string, opts: { all: true }) => Promise<Array<{ address: string }>>)
  | null
  | undefined;

export async function assertPublicUpstream(url: string): Promise<void> {
  // Skip on Cloudflare Workers (where `global_fetch_strictly_public` enforces this natively)
  // and in unit tests where `fetch` is mocked.
  if (
    typeof process === "undefined" ||
    !process.versions?.node ||
    process.env.NPN_TEST_SKIP_DNS === "1" ||
    process.env.NODE_TEST_CONTEXT
  ) {
    return;
  }
  const u = new URL(url);
  if (u.protocol !== "https:") throw Error("HTTPS upstream required");
  if (nodeDnsLookup === undefined) {
    try {
      const dns = await import("node:dns/promises");
      nodeDnsLookup = dns.lookup;
    } catch {
      nodeDnsLookup = null;
    }
  }
  if (!nodeDnsLookup) return;
  const records = await nodeDnsLookup(u.hostname, { all: true });
  if (!records.length || records.some((r) => isPrivateIp(r.address))) {
    throw Error("Upstream resolved to non-public IP");
  }
}

// Cloudflare global fetch only: no VPC bindings, credentials, cookies or caller headers.
// Private networking must never be bound to this deployment. Redirects are forbidden.
export async function upstream<T = Record<string, unknown>>(
  url: string,
  method: string,
  params: unknown = {},
  timeout = 8000,
) {
  await assertPublicUpstream(url);
  const start = Date.now();
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-neiro-router-hop": "1" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    redirect: "manual",
    signal: AbortSignal.timeout(timeout),
  });
  if (!response.ok) throw Error("Kora unavailable");
  const value = JSON.parse(await bounded(response)) as RpcEnvelope<T>;
  if (
    value.jsonrpc !== "2.0" ||
    value.id !== 1 ||
    (!("result" in value) && !value.error)
  )
    throw Error("Invalid Kora response");
  return { value, ms: Date.now() - start };
}
// Customer JSON is forwarded exactly as received, including transaction strings,
// IDs and parameters. The router does not add signer_key or rewrite transactions.
export async function forward(
  url: string,
  raw: string,
  timeout = 30000,
  maxResponseBytes = 1048576,
) {
  await assertPublicUpstream(url);
  const start = Date.now();
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-neiro-router-hop": "1" },
    body: raw,
    redirect: "manual",
    signal: AbortSignal.timeout(timeout),
  });
  if (response.status >= 300 && response.status < 400)
    throw Error("Upstream redirect rejected");
  const text = response.body ? await bounded(response, maxResponseBytes) : "";
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {}
  return { value, text, status: response.status, ms: Date.now() - start };
}
