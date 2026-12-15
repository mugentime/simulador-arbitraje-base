// Depósito del día dirigido a la arcadia (Jose 2026-11-30: "haz que pueda hacerlo"): NLP_ADD_TO=arcadia manda el depósito a
// lp-neutral3 (rebuild con usdcIn sobre el mismo NFT, mismas proporciones que la apertura); la espejo lleva el calendario,
// el fondeo y lo que queda debiendo. Si la arcadia no puede recibir, espera (pospuesto) o, sin posición, entra a la espejo.
import assert from "node:assert/strict";
import fs from "node:fs";
import { ethers } from "ethers";
import { NeutralLp, token0Share } from "../server/neutrallp.mjs";
import { NeutralLp2 } from "../server/neutrallp2.mjs";
import { NeutralLp3, sizing3, depositPlan3 } from "../server/neutrallp3.mjs";
import { rangeTicks } from "../server/revertloan.mjs";
const near = (a, b, t = 1e-6) => assert.ok(Math.abs(a - b) <= t * Math.max(1, Math.abs(b)), `${a} ≉ ${b}`);
const eth = 1634, btc = 58870, px = eth / btc / 1e10, sqrtP = Math.sqrt(px), tick = Math.round(Math.log(px) / Math.log(1.0001));
const { lower, upper } = rangeTicks(tick, 1.5, 10);
const me = "0x000000000000000000000000000000000000dEaD", mgr2 = "0x00000000000000000000000000000000000000a2", mgr3 = "0x00000000000000000000000000000000000000a3";
const M3 = new ethers.Interface(JSON.parse(fs.readFileSync(new URL("../server/artifacts/NeutralLpManagerV3.json", import.meta.url))).abi);
const rc = { hash: "0xdep", logs: [] };
const pr = { eth, btc, px, sqrtP, tick }, pos = { tickLower: lower, tickUpper: upper, liquidity: 1n };
const debtSat = BigInt(Math.round(99.85 / btc * 1e8));

function world(wallet, { s3 = {}, r3 = {}, addTo = "arcadia", simFails = false } = {}) {
  const bal = { [me]: wallet }, sent = [], notes = [];
  const c = () => ({ balanceOf: async (w) => BigInt(Math.round((bal[w] ?? 0) * 1e6)), allowance: async () => 0n });
  const o = new NeutralLp({ executor: { mode: "live", wallet: { address: me } }, provider: null, store: null, diag: async () => {} });
  o.s = { runs: {}, tokenId: "111", events: [] };
  o.depositFromWallet = async () => { throw new Error("la original no debe recibir"); };
  const a3 = new NeutralLp3({ executor: { mode: "live", wallet: { address: me } }, provider: null, store: null, diag: async () => {}, peer: null });
  a3.s = { runs: {}, tokenId: "333", events: [], actions: 0, recenters: 1, transfers: 0, deleverages: 0, manager: mgr3, account: "0x00000000000000000000000000000000000000ac", openedAt: Date.now() - 2 * 86400_000, entry: { usd: 50 }, ...s3 };
  a3.note = async (m) => { notes.push(`a: ${m}`); }; a3.save = async () => {}; a3.c = c;
  a3.send = async (step, tx) => { if (simFails && tx.to === mgr3) throw new Error("execution reverted"); sent.push({ who: "a", step, tx }); if (tx.to === mgr3) { const [ar] = M3.decodeFunctionData("rebuild", tx.data); bal[me] -= Number(ar.usdcIn) / 1e6; } return rc; };
  const rA = { pr, pos, btc, lp: 128.82, debt: debtSat, feesUsd: 0.23, equity: 50.3, inRange: true, h: { arc: 1.188, arcOpen: 1.052, xlend: 1.092 }, net: { eth: -8, btc: 8 }, arcUsed: Number(debtSat), arcLiq: Number(debtSat) * 1.188, aB: BigInt(Math.round(30 / btc * 1e8)), ...r3 };
  a3.read = async () => rA;
  const e = new NeutralLp2({ executor: { mode: "live", wallet: { address: me } }, provider: null, store: null, diag: async () => {}, peer: o, arcadia: () => a3 });
  e.s = { runs: {}, tokenId: "222", events: [], actions: 0, recenters: 0, transfers: 0, deleverages: 0, manager: mgr2, canCompound: true, managerVer: "nlm-v2.2", openedAt: Date.now() - 4 * 86400_000, entry: { usd: 963.96 }, base: { equity: 963.96, feesTotal: 0 }, addAt: Date.now() - 25 * 3600_000, addOwedUsd: 0 };
  Object.assign(e.cfg, { a: 0.78, r: 0.725, revertFloor: 1.045, xlendFloor: 1.06, slipBps: 80, compoundCooldownMin: 10, addUsd: 50, addEveryH: 24, addMinUsd: 20, addWaitH: 4, addOwedMaxUsd: 50, addTo });
  e.note = async (m) => { notes.push(`e: ${m}`); }; e.save = async () => {}; e.sim = async () => 1n; e.c = c;
  e.send = async (step, tx) => { sent.push({ who: "e", step, tx }); return rc; };
  e.read = async () => ({ lpValue: 1700, h: { revert: 1.06, xlend: 1.1 }, equity: 981, net: { eth: 0, btc: 0 } });
  const rE = { rColl: 0.775 * 1697, rDebt: 1238.4, rValue: 1697, lpValue: 1697, feesUsd: 3.0, equity: 981, inRange: true, xColl: 2219.6, xDebt: 1697, lt: 0.85, h: { revert: 1.061, xlend: 1.113 }, pr, pos };
  return { o, a3, e, bal, sent, notes, rA, rE };
}

// 1) depósito del día → arcadia: $50 de la wallet, mismas proporciones que la apertura, nada entra a la espejo ni a la original
{
  const w = world(120);
  assert.equal(await w.e.addCapital(w.rE), true);
  assert.deepEqual(w.sent.map((x) => x.who), ["a", "a"]); assert.match(w.sent[0].step, /approve USDC → NeutralLpManagerV3$/);
  const [args, flash] = M3.decodeFunctionData("rebuild", w.sent[1].tx.data);
  const z = sizing3(50, token0Share(sqrtP, lower, upper), w.a3.cfg.k, w.a3.cfg.xlendTarget);
  assert.equal(args.usdcIn, 50000000n); assert.equal(args.newRange, false); assert.equal(args.close, false); assert.equal(args.repayFirst, false);
  near(Number(args.borrowWeth) / 1e18 * eth, z.W, 1e-6); near(Number(args.supplyBtc) / 1e8 * btc, z.E, 1e-4);
  // el flash cubre la deuda actual de Arcadia más toda la deuda nueva (cbBTC del LP nuevo + el que va a XLend)
  assert.ok(flash >= debtSat + BigInt(Math.floor(z.D / btc * 1e8)), "flash corto");
  near(w.bal[me], 70, 1e-6);
  // la arcadia sube lo depositado: el depósito no es ganancia
  assert.equal(w.a3.s.deposits, 1); near(w.a3.s.depositedUsd, 50); assert.equal(w.a3.s.entry.usd, 100); assert.equal(w.a3.busy, false);
  // la espejo solo lleva el calendario
  assert.ok(w.e.s.addAt > Date.now() - 5000); assert.equal(w.e.s.addOwedUsd, 0); assert.equal(w.e.s.routed3, 1); near(w.e.s.routedUsd3, 50); assert.ok(!w.e.s.routed); assert.ok(!w.e.s.deposits); assert.equal(w.e.s.entry.usd, 963.96);
  assert.ok(w.notes.some((m) => /^a: depósito 1 hecho: \$50\.00 · depositado en total \$100/.test(m)), w.notes.join("\n"));
  assert.ok(w.notes.some((m) => /^e: depósito del día → arcadia: \$50\.00 \(NLP_ADD_TO=arcadia\) · enviados a la arcadia en total \$50\.00 en 1$/.test(m)), w.notes.join("\n"));
}
// 2) arcadia fuera de rango o con una salud bajo su disparador: pospuesto, el USDC sigue en la wallet y nada se envía
for (const r3 of [{ inRange: false }, { h: { arc: 1.10, arcOpen: 1.0, xlend: 1.09 } }, { h: { arc: 1.19, arcOpen: 1.05, xlend: 1.04 } }]) {
  const w = world(120, { r3 });
  assert.equal(await w.e.addCapital(w.rE), false);
  assert.equal(w.sent.length, 0); near(w.bal[me], 120); assert.equal(w.a3.s.entry.usd, 50); assert.ok(!w.e.s.routed3);
  assert.ok(w.notes.some((m) => /^e: depósito del día → arcadia pospuesto/.test(m)), w.notes.join("\n"));
}
// 3) la transacción no simula: pospuesto, sin cambios en lo depositado
{
  const w = world(120, { simFails: true });
  assert.equal(await w.e.addCapital(w.rE), false);
  near(w.bal[me], 120); assert.equal(w.a3.s.entry.usd, 50); assert.ok(!w.a3.s.deposits);
  assert.ok(w.notes.some((m) => /^a: depósito falló/.test(m))); assert.ok(w.notes.some((m) => /pospuesto .* no simuló o falló/.test(m)));
}
// 4) arcadia sin posición: el depósito entra a la espejo, con aviso
{
  const w = world(120, { s3: { tokenId: null } });
  await w.e.addCapital(w.rE);
  assert.ok(w.notes.some((m) => /le tocaba a la arcadia, pero la arcadia no tiene posición abierta · entra a la espejo/.test(m)), w.notes.join("\n"));
  assert.ok(w.sent.every((x) => x.who === "e")); assert.ok(w.sent.length > 0);
}
// 5) wallet corta (el fondeo ya esperó): entra con lo que hay y el resto queda debiendo
{
  const w = world(40);
  w.e.s.addDueSeen = Date.now() - 5 * 3600_000; w.e.s.addDueAt = w.e.s.addAt + 24 * 3600_000; w.e.fund = { step: async () => ({ pending: true }) };
  assert.equal(await w.e.addCapital(w.rE), true);
  assert.equal(w.a3.s.entry.usd, 90); assert.equal(w.e.s.addOwedUsd, 10);
}
console.log("ok test_nlp_deposit_arcadia");
// 6) ensayo (solo lectura): eth_call con state override; avisa si simula, si no simula (y qué parte falla) o si el RPC ignora el override
{
  const w = world(0); const calls = [], big = ethers.zeroPadValue(ethers.toBeHex(100000000n), 32);
  w.a3._p = { send: async (m, [tx, , ov]) => { calls.push({ m, tx, ov }); return tx.to === mgr3 ? "0x" : big; } };
  assert.equal(await w.a3.rehearseDeposit(w.rA, 50), true);
  assert.equal(calls.length, 3); assert.ok(calls.every((c) => c.m === "eth_call")); assert.equal(calls[2].tx.to, mgr3); assert.equal(calls[2].tx.from, me);
  assert.equal(Object.keys(Object.values(calls[2].ov)[0].stateDiff).length, 2); assert.equal(w.sent.length, 0);
  assert.ok(w.notes.some((m) => /ensayo del depósito de \$50: SIMULA BIEN/.test(m)));
  let n = 0;
  w.a3._p = { send: async (m, [tx]) => { if (tx.to === mgr3 && n++ !== 1) { const e = new Error("execution reverted"); e.data = M3.encodeErrorResult("InsufficientToRepayFlash", [1n, 2n]); throw e; } return tx.to === mgr3 ? "0x" : big; } };
  assert.equal(await w.a3.rehearseDeposit(w.rA, 50), false);
  const note = w.notes.find((m) => /NO SIMULA/.test(m)); assert.match(note, /InsufficientToRepayFlash\(1, 2\)/); assert.match(note, /re-armar el mismo NFT sin capital: simula \| solo el USDC a XLend: NO/);
  w.a3._p = { send: async () => ethers.zeroPadValue("0x00", 32) };
  assert.equal(await w.a3.rehearseDeposit(w.rA, 50), null); assert.ok(w.notes.some((m) => /no disponible/.test(m)));
}
console.log("ok test_nlp_deposit_arcadia (con ensayo)");
