// Depósito del día a la beefy-op (Jose 2026-12-08: "es hora de empezar a depositar a beefy-op"): lp-neutral2 lo enruta con
// NLP_ADD_TO=beefy-op; la beefy-op manda el USDC de Base por Relay (vault + margen), espera, entra al CLM/vault y reajusta el corto.
import assert from "node:assert/strict";
import { NeutralLp2 } from "../server/neutrallp2.mjs";
import { BeefyHedge, capitalBase } from "../server/beefyhedge.mjs";

// 1) ruteo desde la espejo
{
  const notes = [], e = new NeutralLp2({ executor: { mode: "live", wallet: { address: "0x1" } }, provider: null, store: null, diag: async () => {}, beefy: () => ({ depositFromWallet: async (u) => ({ ok: true, usd: u }) }) });
  e.s = { addOwedUsd: 0 }; e.cfg.addOwedMaxUsd = 50; e.note = async (m) => notes.push(m); e.save = async () => {};
  assert.equal(await e.addToPeer(50, 63.11, "beefy-op"), true);
  assert.equal(e.s.routedOp, 1); assert.equal(e.s.routedUsdOp, 50); assert.ok(e.s.addAt > 0);
  assert.match(notes[0], /^depósito del día → beefy-op: \$50\.00 \(NLP_ADD_TO=beefy-op\)/);
  // sin posición: fatal → entra a la espejo
  const e2 = new NeutralLp2({ executor: {}, provider: null, store: null, diag: async () => {}, beefy: () => ({ depositFromWallet: async () => ({ ok: false, why: "la beefy-op no tiene posición abierta", fatal: true }) }) });
  e2.s = {}; e2.note = async () => {}; e2.save = async () => {};
  assert.equal(await e2.addToPeer(50, 60, "beefy-op"), null);
}
// 2) la beefy-op: reparto, espera de fondos, vault, corto y cuenta
{
  const notes = [], relays = [];
  const b = new BeefyHedge({ executor: { mode: "live" }, provider: null, store: { set: async () => {} }, diag: async (m) => notes.push(m) });
  process.env.PRIVATE_KEY = "0x" + "11".repeat(32);
  const at = Date.now() - 3.5 * 86400_000;
  b.s = { runs: {}, events: [], rebal: 11, rebalUsd: 0, rebalFeeUsd: 0.1, bridgeFeeUsd: 0.12, opened: { at, deposited: 147.94, lpUsd: 112.94, hlUsd: 35, capital0: 142.32 }, last: { capital: 143.13 }, peak: 143.2 };
  b.run = { vault: "0xv", clm: "0xc", usdcIs0: true, dex: "slip", clmShares: "5", mooShares: "5", txs: [{ step: "x" }] };
  b.wallet = { address: "0x2" };
  let opBal = 10_000n, hlAcct = 35, lpEth = 0.044, short = -0.0429;
  b.bal = async () => opBal;
  b.hl = { state: async () => ({ account: hlAcct, size: short }), mark: async () => ({ px: 1444 }), szDec: () => 4, ioc: async (c, isBuy, sz) => { short += isBuy ? sz : -sz; return { sz, px: 1444 }; } };
  b.relay = async (leg, usd) => { relays.push([leg, usd]); return usd - 0.05; };
  b.read = async () => ({ lpEth, lp: lpEth * 1444 * 2, lpUsdc: lpEth * 1444, h: { size: short }, px: 1444, capital: 143.13 + (opBal > 10_000n ? 0 : 0) });
  const r = await b.depositFromWallet(50);
  assert.deepEqual(r, { ok: true, usd: 50 });
  // reparto como en la apertura: 35 / 147.94 = 23.66 % al margen
  assert.deepEqual(relays, [["op", 38.17], ["hl", 11.83]]);
  assert.equal(b.s.adds.length, 1); assert.equal(b.s.add.step, "esperar");
  assert.equal(capitalBase(142.32, at, b.s.adds).base, 192.32);
  // otro depósito mientras sigue en curso: se pospone
  assert.match((await b.depositFromWallet(50)).why, /sigue en curso/);
  // sin fondos: espera
  await assert.rejects(b.addStep(), (e) => e.wait && /esperando fondos/.test(e.message));
  // llegan los fondos → vault (enterClm con run propio, sin tocar el de la apertura) → corto
  opBal += 38_100000n; hlAcct += 11.8;
  const a = b.s.add;
  // esperar → vault: el run del depósito copia las direcciones del vault/CLM y no los datos de la entrada de la apertura;
  // enterClm (en la cadena) no corre aquí y falla, pero el run de la apertura queda intacto y el paso se reintenta
  await assert.rejects(b.addStep());
  assert.equal(a.step, "vault"); assert.equal(a.opGot, 38.1); assert.equal(a.run.vault, "0xv"); assert.equal(a.run.clmShares, undefined);
  assert.equal(b.run.clmShares, "5"); assert.equal(b.inAdd, false);
  // corto: el LP creció → vende ETH; queda hecho con la nota que lee el reporte
  a.step = "corto"; lpEth = 0.0565;
  await b.addStep();
  assert.equal(a.done, true); assert.ok(Math.abs(short + 0.0565) < 1e-9);
  assert.ok(notes.some((m) => /lp-beefy-op: depósito 1 hecho: \$50\.00 · antes: capital \$143\.13 · después: capital/.test(m) && /depositado en total \$192\.32/.test(m)));
  assert.equal(b.s.rebal, 12);
  console.log("test_beefyop_deposit OK");
}
