// Retiro de la arcadia para el depósito del día (Jose 2026-12-09: "Comienza a tomar los fondos de las otras dos estrategias", primero la arcadia).
import assert from "node:assert/strict";
import { withdrawPlan3, NeutralLp3 } from "../server/neutrallp3.mjs";
import { NeutralLp2 } from "../server/neutrallp2.mjs";

// 1) plan con los números del 9 dic 05:00: USDC de XLend $150.06, cbBTC $67.16, deuda WETH $137.02, LP $278.73 (WETH ≈ la mitad)
{
  const p = withdrawPlan3({ aU: 150.06, aBusd: 67.16, dWusd: 137.02, a0usd: 139.4 + 55.74 - 55.74 + 0, equity: 145.76 }, 50);
  assert.equal(p.ok, true); assert.equal(p.X, 50.05);
  assert.ok(Math.abs(p.frac - 50.05 / 150.06) < 1e-9);
  const h0 = (150.06 * 0.85 + 67.16 * 0.79) / 137.02;
  assert.ok(p.hx >= h0 - 0.01, `salud esperada ${p.hx} contra ${h0}`);
  // sin capital suficiente: fatal
  assert.equal(withdrawPlan3({ aU: 50, aBusd: 20, dWusd: 45, a0usd: 45, equity: 46 }, 50).fatal, true);
}
// 2) el retiro: desapalanca una vez, saca el USDC, baja lo depositado exactamente lo que llegó; si el paso 2 falla, no repite el 1
{
  const notes = [], a = new NeutralLp3({ executor: { mode: "live", wallet: { address: "0xme" } }, provider: null, store: { set: async () => {} }, diag: async (m) => notes.push(m) });
  a.s = { tokenId: "1", manager: "0xm", entry: { usd: 150 }, openedAt: Date.now() - 86400_000, deleverages: 0, events: [], runs: {} };
  const r = { inRange: true, h: { arc: 1.22, xlend: 1.32 }, aU: 150.06, aB: 140000n, dW: 94000000000000000n, am: { a0: 96e15, a1: 150000 }, pr: { eth: 1448 }, btc: 48000, equity: 145.76, lp: 278.7, pos: { liquidity: "1000000" }, debt: 440000n, net: { eth: 1, btc: 1 } };
  a.read = async () => r;
  let delev = 0, wallet = 13_110000n, failSweep = true; const sent = [];
  a.deleverage = async (rr, frac) => { delev++; a.s.deleverages++; return true; };
  a.send = async (step, tx) => { sent.push(step); if (/a la wallet/.test(step)) { if (failSweep) { failSweep = false; throw new Error("sin recibo"); } wallet += 50_050000n; } };
  a.c = () => ({ balanceOf: async (who) => (who === "0xme" ? wallet : 0n) });
  a.mgr = (fn, args) => ({ fn, args });
  const r1 = await a.withdrawToWallet(50, "depósito del día → beefy-op");
  assert.equal(r1.ok, false); assert.equal(delev, 1); assert.ok(a.s.wd.pending);
  const r2 = await a.withdrawToWallet(50, "depósito del día → beefy-op");
  assert.deepEqual(r2, { ok: true, usd: 50.05 }); assert.equal(delev, 1, "no desapalanca dos veces");
  assert.equal(a.s.entry.usd, 99.95); assert.equal(a.s.wd.n, 1); assert.equal(a.s.deleverages, 0);
  assert.match(notes.at(-1), /retiro 1 hecho: \$50\.05 a la wallet/);
}
// 3) la espejo toma de la arcadia una vez por depósito y luego manda a la beefy-op
{
  const notes = []; let w = 0;
  const e = new NeutralLp2({ executor: { mode: "live", wallet: { address: "0x1" } }, provider: null, store: null, diag: async () => {}, arcadia: () => ({ withdrawToWallet: async (u) => { w++; return { ok: true, usd: u }; } }) });
  e.s = {}; e.cfg.addTo = "beefy-op"; e.cfg.addFrom = "arcadia"; e.note = async (m) => notes.push(m); e.save = async () => {};
  assert.equal(await e.takeFrom("arcadia", 50, 123), true); assert.equal(e.s.addFromFor, 123); assert.equal(e.s.takenUsd, 50);
  assert.match(notes[0], /\$50\.00 tomados de la arcadia/);
  // fatal: sigue con la wallet
  const e2 = new NeutralLp2({ executor: {}, provider: null, store: null, diag: async () => {}, arcadia: () => ({ withdrawToWallet: async () => ({ ok: false, fatal: true, why: "sin capital" }) }) });
  e2.s = {}; e2.cfg.addTo = "beefy-op"; e2.note = async () => {}; e2.save = async () => {};
  assert.equal(await e2.takeFrom("arcadia", 50, 7), null); assert.equal(e2.s.addFromFor, 7);
  // espejo como origen: aún no programado → null
  assert.equal(await e2.takeFrom("espejo", 50, 8), null);
}
console.log("ok retiro arcadia");
// 4) beefy-op: separación del resultado (Jose 2026-12-09: "Cómo que sin dato. Arregla eso")
{
  const { openIlFrac, splitOp } = await import("../server/beefyhedge.mjs");
  assert.equal(openIlFrac(1, 0.9, 1 / 0.9), 0);
  assert.ok(openIlFrac(0.9, 0.9, 1 / 0.9) < -0.02 && openIlFrac(0.9, 0.9, 1 / 0.9) > -0.04);
  assert.ok(Math.abs(openIlFrac(1.03, 0.95, 1.05) - openIlFrac(1 / 1.03, 1 / 1.05, 1 / 0.95)) < 1e-9, "no depende de la moneda base");
  const x = splitOp({ ourSh: 10.2, tranches: [{ sh: 6, eth: 0.06, usdc: 10 }, { sh: 4, eth: 0.02, usdc: 30 }], vpsUsd: 14.5, px: 1445, lpUsd: 148, openFrac: -0.002, result: 1.86 });
  assert.ok(Math.abs(x.fees + x.il + x.rest - 1.86) < 1e-9); assert.ok(Math.abs(x.fixed + x.open - x.il) < 1e-9);
  assert.ok(Math.abs(x.fees - 0.2 * 14.5) < 1e-9);
}
console.log("ok separación beefy-op");

// 4) 2026-12-09 07:32: el ensayo del retiro no simulaba. Con el LP cargado a WETH (lectura de las 07:32: LP $284.23, cbBTC del LP
//    ≈ $75.16, deuda Arcadia $218.23, cbBTC en XLend $68.68), sacar frac × cbBTC de XLend dejaba la deuda de Arcadia arriba de lo
//    que presta el LP que queda. Ahora la deuda de Arcadia baja en la misma fracción y su salud no cambia.
{
  const { btcToWithdraw } = await import("../server/neutrallp3.mjs");
  const lp = 284.23, a1 = 75.16, debt = 218.23, aB = 68.68, cf = 0.833, frac = 50.05 / 150.06;
  const health = (lpUsd, d) => (lpUsd * cf) / d;
  const h0 = health(lp, debt);
  const old = debt - frac * (a1 + aB);
  assert.ok(health(lp * (1 - frac), old) < 1, "con el reparto anterior Arcadia no prestaba (por eso NO SIMULA)");
  const wB = btcToWithdraw(frac, { debt, a1, aB });
  const now = debt - frac * a1 - wB;
  assert.ok(Math.abs(now - debt * (1 - frac)) < 1e-9);
  assert.ok(Math.abs(health(lp * (1 - frac), now) - h0) < 1e-9, "la salud de Arcadia queda igual");
  // el neto de BTC no cambia: baja lo mismo de cbBTC (LP + XLend) que de deuda
  const net0 = a1 + aB - debt, net1 = a1 * (1 - frac) + (aB - wB) - now;
  assert.ok(Math.abs(net0 - net1) < 1e-9);
  // el plan lo usa y la salud de XLend sigue arriba de su piso
  const p = withdrawPlan3({ aU: 150.06, aBusd: aB, dWusd: 139.58, a0usd: lp - a1, a1usd: a1, debtUsd: debt, equity: 145.46 }, 50);
  assert.equal(p.ok, true); assert.ok(Math.abs(p.wBusd - wB) < 1e-9); assert.ok(p.hx > 1.06, `salud XLend ${p.hx}`);
  // si el cbBTC de XLend no alcanza, no aplica
  assert.equal(withdrawPlan3({ aU: 150.06, aBusd: 5, dWusd: 139.58, a0usd: lp - a1, a1usd: a1, debtUsd: debt, equity: 145.46 }, 50).ok, false);
  // LP cargado a cbBTC: saca menos cbBTC de XLend (nunca negativo)
  assert.equal(btcToWithdraw(0.3, { debt: 100, a1: 150, aB: 50 }), 0);
}
// 5) el desapalancamiento por salud sigue como antes (×1, ×0.8, ×0.5 de frac × cbBTC de XLend); el del retiro va primero con la fracción de la deuda
{
  const a = new NeutralLp3({ executor: { mode: "live", wallet: { address: "0xme" } }, provider: null, store: { set: async () => {} }, diag: async () => {} });
  a.s = { manager: "0xm" }; a.mgr = (fn, args) => ({ fn, args });
  const r = { pos: { liquidity: "1000000" }, debt: 448000n, aB: 141000n, am: { a1: 154000 } };
  const wr = a.deleverageTxs(r, 0.3, true).map((t) => t.tx.args[0].withdrawBtc);
  assert.equal(wr[0], BigInt(Math.floor(0.3 * (448000 - 154000))));
  assert.equal(wr[wr.length - 1], BigInt(Math.floor(141000 * 0.3)));
  const hs = a.deleverageTxs(r, 0.25, false).map((t) => t.tx.args[0].withdrawBtc);
  assert.deepEqual(hs, [1, 0.8, 0.5].map((k) => BigInt(Math.floor(141000 * 0.25 * k))));
}
console.log("retiro arcadia: proporcional a la deuda OK");
