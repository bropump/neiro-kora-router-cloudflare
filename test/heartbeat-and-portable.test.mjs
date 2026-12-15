import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import worker from "../src/worker.ts";
import { heartbeatMessage, probeBackoffMs } from "../src/heartbeat.ts";
import { keystring } from "../src/listing/read-record.mjs";
import { startStandaloneServer } from "../src/server.ts";
import { isPrivateIp } from "../src/upstream.ts";
import {
  database,
  fixture,
  insert,
  mint,
  cacheFixture,
  context,
} from "./helpers.mjs";

function makeKeypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  const rawPub = spki.subarray(spki.length - 32);
  return {
    pubkey: keystring(rawPub),
    signBytes: (msg) => sign(null, msg, privateKey),
  };
}

test("signed POST /heartbeat accepts v7 node key, rejects invalid sigs and stale timestamps", async (t) => {
  cacheFixture(t);
  const DB = database();
  t.after(() => DB.sql.close());
  const env = {
    DB,
    NEIRO_MINT: mint,
    REQUEST_LIMIT: { limit: async () => ({ success: true }) },
  };
  const wallet = makeKeypair();
  const node = makeKeypair();
  const now = Date.now();
  const row = await fixture(env, now);
  row.id = "v7-op-1";
  row.payer = wallet.pubkey;
  row.paymentAddress = wallet.pubkey;
  row.status = "offline";
  row.healthy = false;
  row.offlineSince = now - 7_200_000;
  row.listing = {
    record: "v7-rec",
    checkedAt: now,
    terms: { v: 7, node: node.pubkey, price: { type: "free" }, oracle: "Jupiter" },
  };
  insert(DB, row);

  // 1. Stale timestamp rejected
  const staleTs = now - 300_000;
  const staleSig = node.signBytes(heartbeatMessage(wallet.pubkey, node.pubkey, staleTs));
  let res = await worker.fetch(
    new Request("https://router.example/heartbeat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        payer: wallet.pubkey,
        nodeId: node.pubkey,
        ts: staleTs,
        sig: staleSig.toString("base64"),
      }),
    }),
    env,
    context(),
  );
  assert.equal(res.status, 400);

  // 2. Wrong signer rejected
  const wrongSig = wallet.signBytes(heartbeatMessage(wallet.pubkey, node.pubkey, now));
  res = await worker.fetch(
    new Request("https://router.example/heartbeat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        payer: wallet.pubkey,
        nodeId: node.pubkey,
        ts: now,
        sig: wrongSig.toString("base64"),
      }),
    }),
    env,
    context(),
  );
  assert.equal(res.status, 401);

  // 3. Valid v7 node signature accepted and persisted
  const goodSig = node.signBytes(heartbeatMessage(wallet.pubkey, node.pubkey, now));
  res = await worker.fetch(
    new Request("https://router.example/heartbeat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        payer: wallet.pubkey,
        nodeId: node.pubkey,
        ts: now,
        sig: goodSig.toString("base64"),
      }),
    }),
    env,
    context(),
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.id, "v7-op-1");

  const stored = JSON.parse(
    DB.sql.prepare("SELECT data FROM operators WHERE id=?").get("v7-op-1").data,
  );
  assert.ok(stored.lastHeartbeatAt >= now);
});

test("probeBackoffMs backs off abandoned offline listings up to 6h and resets on fresh heartbeat", () => {
  const now = 1_800_000_000_000;
  const base = 180_000;
  assert.equal(probeBackoffMs({ status: "active" }, base, now), base);
  assert.equal(
    probeBackoffMs({ status: "offline", offlineSince: now - 300_000 }, base, now),
    base,
  );
  assert.equal(
    probeBackoffMs({ status: "offline", offlineSince: now - 1_200_000 }, base, now),
    900_000,
  );
  assert.equal(
    probeBackoffMs({ status: "offline", offlineSince: now - 7_200_000 }, base, now),
    3_600_000,
  );
  assert.equal(
    probeBackoffMs({ status: "offline", offlineSince: now - 100_000_000 }, base, now),
    21_600_000,
  );
  // Fresh heartbeat immediately resets dormant backoff to normal interval
  assert.equal(
    probeBackoffMs(
      {
        status: "offline",
        offlineSince: now - 100_000_000,
        lastHeartbeatAt: now - 60_000,
      },
      base,
      now,
    ),
    base,
  );
});

test("in-isolate RAM cache serves repeat /select with zero D1 reads even without Cache API", async (t) => {
  // Simulate *.workers.dev where caches.default is absent/no-op
  const prevCaches = globalThis.caches;
  delete globalThis.caches;
  t.after(() => {
    if (prevCaches !== undefined) globalThis.caches = prevCaches;
  });

  const DB = database();
  t.after(() => DB.sql.close());
  const env = {
    DB,
    NEIRO_MINT: mint,
    REQUEST_LIMIT: { limit: async () => ({ success: true }) },
  };
  const row = await fixture(env);
  insert(DB, row);

  const req = () => new Request("https://router.workers.dev/select");
  let ctx = context();
  let res = await worker.fetch(req(), env, ctx);
  assert.equal(res.status, 200);
  const callsAfterWarm = DB.calls;

  ctx = context();
  res = await worker.fetch(req(), env, ctx);
  assert.equal(res.status, 200);
  assert.equal(DB.calls, callsAfterWarm, "second /select should use 0 D1 calls from RAM");
});

test("portable standalone VPS/Bunny server runs over HTTP with built-in SQLite", async (t) => {
  const { server, env, stop } = startStandaloneServer({
    port: 0,
    host: "127.0.0.1",
    dbPath: ":memory:",
    region: "LOCAL-VPS",
    skipInitialSync: true,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => stop());

  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  const health = await fetch(`${base}/healthz`);
  assert.equal(health.status, 200);
  const hjson = await health.json();
  assert.equal(hjson.ok, true);
  assert.equal(hjson.colo, "LOCAL-VPS");

  const ops = await fetch(`${base}/operators`);
  assert.equal(ops.status, 200);
  const ojson = await ops.json();
  assert.equal(ojson.measurementColo, "LOCAL-VPS");
  assert.ok(Array.isArray(ojson.operators));
  assert.ok(env.DB);
});

test("SSRF guard rejects loopback, RFC1918, metadata, CGNAT, and IPv6 private addresses", () => {
  for (const bad of [
    "127.0.0.1",
    "169.254.169.254",
    "10.0.0.1",
    "172.16.0.1",
    "172.31.255.254",
    "192.168.1.55",
    "100.64.0.1",
    "0.0.0.0",
    "::1",
    "::",
    "::ffff:127.0.0.1",
    "::ffff:169.254.169.254",
    "fe80::1",
    "fc00::1",
    "fd12::1",
    "224.0.0.1",
  ]) {
    assert.equal(isPrivateIp(bad), true, `expected ${bad} to be rejected`);
  }
  for (const good of ["1.1.1.1", "8.8.8.8", "185.199.108.153", "2606:4700:4700::1111"]) {
    assert.equal(isPrivateIp(good), false, `expected ${good} to be allowed`);
  }
});
