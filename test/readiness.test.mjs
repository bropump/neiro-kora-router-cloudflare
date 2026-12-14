import assert from "node:assert/strict";
import test from "node:test";
import {
  checkFunding,
  decodeFunding,
  fundingExclusion,
  fundingScope,
  associatedAddress,
  refreshFunding,
  MAINNET_GENESIS,
  FUNDING_MAX_AGE_MS,
} from "../src/readiness.ts";
import { probeQuote } from "../src/probe.ts";
import { configCheck } from "../src/policy.ts";
import { accounts, database, fixture, insert, mint, payer, config } from "./helpers.mjs";

test("funded plain SOL payer and an initialized zero-token ATA qualify", async () => {
  const env = { NEIRO_MINT: mint },
    row = await fixture(env),
    [sol, ata] = accounts();
  const f = decodeFunding(
    sol,
    ata,
    row,
    mint,
    await associatedAddress(payer, mint),
    1488440,
    100,
    await fundingScope(env),
  );
  assert.equal(f.ready, true);
  assert.equal(fundingExclusion({ ...row, funding: f }, f.scope), null);
  for (const [changed, reason] of [
    [null, "neiro-ata-missing"],
    [{ ...ata, lamports: 1 }, "neiro-ata-not-rent-exempt"],
    [{ ...ata, owner: payer }, "neiro-ata-program"],
  ])
    assert.equal(
      decodeFunding(sol, changed, row, mint, f.ata, 1488440, 100, f.scope)
        .reason,
      reason,
    );
  for (const state of [0, 2]) {
    const bytes = Buffer.from(ata.data[0], "base64");
    bytes[108] = state;
    assert.equal(
      decodeFunding(
        sol,
        { ...ata, data: [bytes.toString("base64"), "base64"] },
        row,
        mint,
        f.ata,
        1488440,
        100,
        f.scope,
      ).ready,
      false,
    );
  }
  // Malformed SPL Token Account layout (invalid COption or native flag) is rejected
  for (const mutate of [
    (b) => b.writeUInt32LE(2, 72), // invalid delegate COption tag
    (b) => b.writeUInt32LE(1, 109), // is_native set on NEIRO ATA
    (b) => b.writeUInt32LE(2, 129), // invalid close_authority COption tag
    (b) => { b[76] = 1; }, // non-zero delegate pubkey when delegate COption=0
  ]) {
    const bytes = Buffer.from(ata.data[0], "base64");
    mutate(bytes);
    assert.equal(
      decodeFunding(
        sol,
        { ...ata, data: [bytes.toString("base64"), "base64"] },
        row,
        mint,
        f.ata,
        1488440,
        100,
        f.scope,
      ).reason,
      "neiro-ata-invalid-layout",
    );
  }
});
test("funding evidence expires, binds RPC scope and respects sampled SOL fee", async () => {
  const env = { NEIRO_MINT: mint },
    row = await fixture(env),
    f = row.funding;
  assert.equal(
    fundingExclusion({ ...row, funding: { ...f, lamports: 9_999_999 } }, f.scope),
    "insufficient-sol",
  );
  assert.equal(
    fundingExclusion(
      { ...row, sampleQuote: { ok: true, at: f.at, feeInLamports: 60_000_000 } },
      f.scope,
    ),
    "insufficient-sol",
  );
  assert.equal(
    fundingExclusion(row, f.scope, f.at + FUNDING_MAX_AGE_MS),
    "funding-stale-or-unchecked",
  );
  assert.equal(
    fundingExclusion(
      row,
      await fundingScope({
        ...env,
        SOLANA_RPC_URL: "https://other.example.com",
      }),
    ),
    "funding-stale-or-unchecked",
  );
});
test("one invalid legacy identity is isolated from a healthy funding batch", async (t) => {
  const env = { NEIRO_MINT: mint },
    row = await fixture(env);
  const calls = [];
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    const q = JSON.parse(options.body);
    calls.push(q.method);
    let result;
    if (q.method === "getGenesisHash") result = MAINNET_GENESIS;
    else if (q.method === "getMinimumBalanceForRentExemption") result = 1488440;
    else if (q.method === "getMultipleAccounts") {
      assert.equal(q.params[0].length, 2);
      result = { context: { slot: 101 }, value: accounts() };
    } else assert.fail(q.method);
    return Response.json({ jsonrpc: "2.0", id: 1, result });
  });
  const states = await checkFunding(env, [{ ...row, payer: "invalid" }, row]);
  assert.equal(states[0].reason, "invalid-operator-address");
  assert.equal(states[1].ready, true);
  assert.equal(calls.length, 3);
});
test("either signing method is sufficient; neither is rejected", () => {
 const identity={signer_address:payer,payment_address:payer};
 for(const method of ["sign_transaction","sign_and_send_transaction"]){
 const c=structuredClone(config);c.enabled_methods[method]=false;
 assert.equal(configCheck(c,identity,mint).payer,payer);
 }
 const c=structuredClone(config);c.enabled_methods.sign_transaction=false;c.enabled_methods.sign_and_send_transaction=false;
 assert.throws(()=>configCheck(c,identity,mint),/signing unavailable/);
});

test("transient RPC outage preserves existing valid funding evidence in D1", async (t) => {
  const DB = database(),
    now = Date.now(),
    env = { DB, NEIRO_MINT: mint };
  t.after(() => DB.sql.close());
  const row = await fixture(env, now - 60000);
  insert(DB, row);
  t.mock.method(globalThis, "fetch", async () => {
    throw Error("transient RPC timeout");
  });
  await refreshFunding(env, now);
  const stored = JSON.parse(
    DB.sql.prepare("SELECT data FROM operators WHERE id=?").get(row.id).data,
  );
  assert.equal(stored.funding.ready, true);
  assert.equal(stored.funding.reason, null);
  assert.equal(stored.funding.at, now - 60000);
  assert.equal(fundingExclusion(stored, await fundingScope(env), now), null);
});

test("unfunded offline Sybil spam cannot starve active operators during funding refresh", async (t) => {
  const DB = database(),
    now = Date.now(),
    env = { DB, NEIRO_MINT: mint };
  t.after(() => DB.sql.close());
  const active = await fixture(env, now - 90000);
  active.id = "zzz-active-operator";
  insert(DB, active);
  for (let i = 0; i < 80; i++) {
    const spam = await fixture(env, now - 1000);
    spam.id = "aaa-spam-" + String(i).padStart(3, "0");
    spam.status = "offline";
    spam.healthy = false;
    spam.funding = i < 40 ? undefined : { ...spam.funding, at: now - 1000, lamports: 500000, ready: true };
    insert(DB, spam);
  }
  const checkedPayers = [];
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    const q = JSON.parse(options.body);
    let result;
    if (q.method === "getGenesisHash") result = MAINNET_GENESIS;
    else if (q.method === "getMinimumBalanceForRentExemption") result = 1488440;
    else if (q.method === "getMultipleAccounts") {
      checkedPayers.push(...q.params[0].filter((_, idx) => idx % 2 === 0));
      result = {
        context: { slot: 105 },
        value: q.params[0].flatMap((_, idx) => (idx % 2 === 0 ? accounts() : [])),
      };
    } else assert.fail(q.method);
    return Response.json({ jsonrpc: "2.0", id: 1, result });
  });
  await refreshFunding(env, now);
  const updated = JSON.parse(
    DB.sql.prepare("SELECT data FROM operators WHERE id=?").get(active.id).data,
  );
  assert.equal(updated.funding.at, now);
  assert.equal(updated.funding.ready, true);
  // Lane 1 (1 active) + Lane 2 (up to 25 unchecked offline candidates; funded-offline rows backed off).
  assert.equal(checkedPayers.length, 26);
});

test("active operator depleted below 0.01 SOL (10_000_000 lamports) is atomically demoted to offline", async (t) => {
  const DB = database(),
    now = Date.now(),
    env = { DB, NEIRO_MINT: mint };
  t.after(() => DB.sql.close());
  const row = await fixture(env, now - 60000);
  insert(DB, row);
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    const q = JSON.parse(options.body);
    let result;
    if (q.method === "getGenesisHash") result = MAINNET_GENESIS;
    else if (q.method === "getMinimumBalanceForRentExemption") result = 1488440;
    else if (q.method === "getMultipleAccounts") {
      result = { context: { slot: 105 }, value: accounts(5_000_000) };
    } else assert.fail(q.method);
    return Response.json({ jsonrpc: "2.0", id: 1, result });
  });
  await refreshFunding(env, now);
  const stored = DB.sql
    .prepare("SELECT status, data FROM operators WHERE id=?")
    .get(row.id);
  const parsed = JSON.parse(stored.data);
  assert.equal(stored.status, "offline");
  assert.equal(parsed.status, "offline");
  assert.equal(parsed.healthy, false);
  assert.equal(parsed.failureReason, "insufficient-sol");
  assert.equal(parsed.offlineSince, now);
});

test("dedicated Lane 2 allows newly discovered candidates even when 50 operators are active", async (t) => {
  const DB = database(),
    now = Date.now(),
    env = { DB, NEIRO_MINT: mint };
  t.after(() => DB.sql.close());
  for (let i = 0; i < 50; i++) {
    const a = await fixture(env, now - 90000);
    a.id = "active-" + String(i).padStart(2, "0");
    insert(DB, a);
  }
  const newcomer = await fixture(env, now);
  newcomer.id = "newcomer-offline";
  newcomer.status = "offline";
  newcomer.healthy = false;
  newcomer.funding = undefined;
  insert(DB, newcomer);
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    const q = JSON.parse(options.body);
    let result;
    if (q.method === "getGenesisHash") result = MAINNET_GENESIS;
    else if (q.method === "getMinimumBalanceForRentExemption") result = 1488440;
    else if (q.method === "getMultipleAccounts") {
      result = {
        context: { slot: 105 },
        value: q.params[0].flatMap((_, idx) => (idx % 2 === 0 ? accounts() : [])),
      };
    } else assert.fail(q.method);
    return Response.json({ jsonrpc: "2.0", id: 1, result });
  });
  await refreshFunding(env, now);
  const updated = JSON.parse(
    DB.sql.prepare("SELECT data FROM operators WHERE id=?").get(newcomer.id).data,
  );
  assert.equal(updated.funding.ready, true);
  assert.equal(updated.funding.lamports, 50_000_000);
});

test("probeQuote accepts omitted fee_in_token for verified zero-cost free operators while sending fee_token", async (t) => {
  const env = { NEIRO_MINT: mint },
    row = await fixture(env);
  row.price = { type: "free" };
  let sentParams;
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    const q = JSON.parse(options.body);
    if (q.method === "getBlockhash")
      return Response.json({ jsonrpc: "2.0", id: 1, result: { blockhash: payer } });
    if (q.method === "estimateTransactionFee") {
      sentParams = q.params;
      return Response.json({
        jsonrpc: "2.0",
        id: 1,
        result: { signer_pubkey: payer, payment_address: payer, fee_in_lamports: 0 },
      });
    }
    assert.fail(q.method);
  });
  const res = await probeQuote(row, mint);
  assert.equal(res.ok, true);
  assert.equal(res.feeInToken, 0);
  assert.equal(res.feeInLamports, 0);
  assert.equal(sentParams.fee_token, mint);
});
