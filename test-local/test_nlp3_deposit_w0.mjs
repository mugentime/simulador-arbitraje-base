// Depósito a la arcadia con el LP cargado a cbBTC (Jose 2026-12-14: "esto es inaceptable, arréglalo a como de lugar").
// Los ensayos del 13 y 14 dic daban "tamaño imposible (k 0.78, w0 0.000–0.066)": sizing3 exige w0 > 1 − k. depositPlan3 saca
// el cbBTC que falta del colateral de XLend (withdrawBtc) y nunca deja el depósito sin plan.
import assert from "node:assert/strict";
import fs from "node:fs";
import { ethers } from "ethers";
import { token0Share } from "../server/neutrallp.mjs";
import { NeutralLp3, sizing3, depositPlan3, NLP3 } from "../server/neutrallp3.mjs";
import { rangeTicks } from "../server/revertloan.mjs";

const near = (a, b, t = 1e-6) => assert.ok(Math.abs(a - b) <= t * Math.max(1, Math.abs(b)), `${a} ≉ ${b}`);
const ltU = NLP3.LT_USDC, ltB = NLP3.LT_BTC, k = 0.78, hx = 1.09, g = 1.18;
// estado real de la arcadia (log del 14 dic 19:20 MX): LP $164.20, deuda Arcadia $121.55 salud 1.257, XLend cbBTC $36.36
const st = { aBusd: 36.36, arcUsed: 121.55, arcLiq: 1.257 * 121.55, lp: 164.2 };

function checks(C, w0, z, s = st) {
  assert.ok(z.ok, z.why);
  if (z.usdcOnly) return;
  near(z.W, w0 * z.V); near(z.dD, (1 - w0) * z.V + z.E);
  // neto BTC del tramo = cbBTC del LP + cambio del colateral cbBTC − deuda Arcadia nueva = 0
  near((1 - w0) * z.V + z.E - z.dD, 0);
  assert.ok(z.E >= -0.9 * s.aBusd - 1e-9, `saca de XLend $${-z.E} > 90 % de $${s.aBusd}`);
  assert.ok(z.hxTranche >= hx - 1e-9, `XLend del tramo ${z.hxTranche}`);
  assert.ok(z.arcAfter >= Math.min(g, s.arcLiq / s.arcUsed) - 1e-6, `Arcadia después ${z.arcAfter}`);
}

// 1) los casos que fallaban: w0 0.066, 0.054, 0.045 → sizing3 tira, depositPlan3 da un LP nuevo sacando cbBTC de XLend
for (const w0 of [0.066, 0.054, 0.045]) {
  assert.throws(() => sizing3(50, w0, k, hx), /tamaño imposible/);
  const z = depositPlan3(50, w0, st, { k, hx, g });
  checks(50, w0, z);
  assert.equal(z.usdcOnly, false); assert.ok(z.E < 0, "debe sacar cbBTC de XLend"); assert.ok(z.V > 50, `V ${z.V}`);
}
// 2) w0 0.001 / 0.000 (precio en el borde del rango): el USDC entra igual a XLend, no se pierde el depósito
for (const w0 of [0.001, 0]) { const z = depositPlan3(50, w0, st, { k, hx, g }); checks(50, w0, z); assert.equal(z.usdcOnly, true); }
// 3) caso normal (w0 > 1 − k): idéntico a sizing3
for (const w0 of [0.3, 0.5, 0.7]) {
  const z = depositPlan3(50, w0, { ...st, aBusd: 1000 }, { k, hx, g }), s3 = sizing3(50, w0, k, hx);
  checks(50, w0, z, { ...st, aBusd: 1000 }); near(z.V, s3.V); near(z.E, s3.E); near(z.dD, s3.D);
}
// 4) poco cbBTC en XLend: saca a lo más el 90 % y el resto lo pone Arcadia solo hasta su piso (el tramo se achica)
{
  const s = { ...st, aBusd: 5 }, z = depositPlan3(50, 0.05, s, { k, hx, g }); checks(50, 0.05, z, s);
  assert.ok(z.E >= -4.5 - 1e-9 && z.E < 0); assert.ok(z.arcAfter >= g - 1e-6);
}
// 5) Arcadia ya baja: nunca la empeora por debajo de su salud actual
{
  const s = { ...st, arcLiq: 1.13 * 121.55 }, z = depositPlan3(50, 0.3, s, { k, hx, g }); checks(50, 0.3, z, s);
}
// 6) barrido: para cualquier w0 y cbBTC de XLend siempre hay plan y respeta las saludes
for (let i = 0; i <= 100; i++) for (const aB of [0, 3, 36.36, 200]) { const w0 = i / 100, s = { ...st, aBusd: aB }; checks(50, w0, depositPlan3(50, w0, s, { k, hx, g }), s); }

// 7) la transacción: con el precio cerca del borde de arriba (w0 chico) el rebuild lleva withdrawBtc y no supplyBtc
{
  const M3 = new ethers.Interface(JSON.parse(fs.readFileSync(new URL("../server/artifacts/NeutralLpManagerV3.json", import.meta.url))).abi);
  const eth = 1389, btc = 45557, px0 = eth / btc / 1e10, tick0 = Math.round(Math.log(px0) / Math.log(1.0001));
  const { lower, upper } = rangeTicks(tick0, 3, 10);
  const tick = upper - 25, px = 1.0001 ** tick, sqrtP = Math.sqrt(px);
  const w0 = token0Share(sqrtP, lower, upper);
  assert.ok(w0 > 0.01 && w0 < 0.2, `w0 ${w0}`);
  const a3 = new NeutralLp3({ executor: { mode: "live", wallet: { address: "0x000000000000000000000000000000000000dEaD" } }, provider: null, store: null, diag: async () => {}, peer: null });
  a3.s = { manager: "0x00000000000000000000000000000000000000a3", tokenId: "1" };
  const sat = (usd) => BigInt(Math.round(usd / btc * 1e8));
  const r = { pr: { eth, btc, px, sqrtP, tick }, pos: { tickLower: lower, tickUpper: upper }, btc, lp: 164.2, debt: sat(121.55), aB: sat(36.36), arcUsed: Number(sat(121.55)), arcLiq: Number(sat(121.55)) * 1.257 };
  const d = a3.depositArgs(r, 50);
  const tx = a3.mgr("rebuild", [d.args, d.flash]);
  const [args, flash] = M3.decodeFunctionData("rebuild", tx.data);
  assert.equal(args.usdcIn, 50000000n); assert.equal(args.supplyBtc, 0n); assert.ok(args.withdrawBtc > 0n);
  near(Number(args.withdrawBtc) / 1e8 * btc, -d.z.E, 1e-3); near(Number(args.borrowWeth) / 1e18 * eth, d.z.W, 1e-6);
  assert.ok(flash >= r.debt + BigInt(Math.floor((1 - w0) * d.z.V / btc * 1e8)), "flash corto");
  assert.match(d.text, /cbBTC de XLend −\$/);
  console.log("ok test_nlp3_deposit_w0", { w0: w0.toFixed(3), V: d.z.V.toFixed(2), E: d.z.E.toFixed(2), arcAfter: d.z.arcAfter.toFixed(3), hx: d.z.hxTranche.toFixed(3) });
}
