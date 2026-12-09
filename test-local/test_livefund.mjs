// node test-local/test_livefund.mjs — fondeo de los live (livefund.mjs) y retiro parcial de la espejo (withdrawPlan2)
import assert from "node:assert/strict";
import { parseFundLives, splitArcadia, checkQuote } from "../server/livefund.mjs";
import { withdrawPlan2 } from "../server/neutrallp2.mjs";

const TL = "0x27a63a4ec632789190a44829013bc5A25887C7A1", BB7 = "0xb1a3a235DEeA70E67Df4827c3cE6B9B14a4fa076";
const L = parseFundLives(`arcadia:120:${TL}@tl-1209, espejo:50:${BB7.toLowerCase()}@bb7-1209`);
assert.equal(L.length, 2); assert.equal(L[0].src, "arcadia"); assert.equal(L[0].usd, 120); assert.equal(L[1].dest, BB7); assert.equal(L[1].tag, "bb7-1209");
assert.throws(() => parseFundLives(`beefy:10:${TL}@x`)); assert.throws(() => parseFundLives(`espejo:10:0x12@x`)); assert.throws(() => parseFundLives(`espejo:10:${TL}`));
assert.throws(() => parseFundLives(`espejo:10:${TL}@a,arcadia:5:${TL}@a`));

// arcadia: alcanza / no alcanza (lo que falta sale de la espejo) / casi vacía
assert.deepEqual(splitArcadia(120, 145.86), [{ src: "arcadia", usd: 120 }]);
const sp = splitArcadia(120, 140); assert.equal(sp[0].src, "arcadia"); assert.equal(sp[1].src, "espejo"); assert.ok(Math.abs(sp[0].usd + sp[1].usd - 120) < 1e-9); assert.ok(140 - sp[0].usd - 0.05 >= 25);
assert.deepEqual(splitArcadia(120, 28), [{ src: "espejo", usd: 120 }]);

// cotización de Relay: destinatario exacto y comisión ≤ 3 %
const q = (rcp, inUsd, outUsd, chainId = 8453) => ({ steps: [{ id: "approve", kind: "transaction", items: [{ data: { to: "0x0000000000000000000000000000000000000001", data: "0x095ea7b3", chainId } }] }, { id: "deposit", kind: "transaction", items: [{ data: { to: "0x0000000000000000000000000000000000000002", data: "0x1234", chainId } }] }], details: { recipient: rcp, currencyIn: { amountUsd: inUsd }, currencyOut: { amountUsd: outUsd } } });
assert.equal(checkQuote(q(BB7.toLowerCase(), 50, 49.2), { dest: BB7, maxFeePct: 3 }).ok, true);
assert.match(checkQuote(q(TL, 50, 49.2), { dest: BB7, maxFeePct: 3 }).why, /otro destinatario/);
assert.match(checkQuote(q(undefined, 50, 49.2), { dest: BB7, maxFeePct: 3 }).why, /no dice el destinatario/);
assert.match(checkQuote(q(BB7, 50, 48), { dest: BB7, maxFeePct: 3 }).why, /comisión/);
assert.match(checkQuote(q(BB7, 50, 49.5, 10), { dest: BB7, maxFeePct: 3 }).why, /fuera de Base/);

// retiro de la espejo con los números del 9 dic (capital $1241.75, Revert $1390.89, XLend colateral $2719.58 deuda $2137.99)
const lt = 0.85, st = { equity: 1241.75, rDebt: 1390.89, xColl: 2719.58, xDebt: 2137.99, lt };
const p = withdrawPlan2(st, 50);
assert.ok(p.ok); assert.equal(p.X, 50.05);
assert.ok(p.hx >= p.hxBefore - 1e-9, `XLend no baja: ${p.hx} vs ${p.hxBefore}`);
assert.ok(p.frac > 0.035 && p.frac < 0.04, `frac ${p.frac}`);
// el colateral que sale (flash × 1.002 + X) no supera la fracción proporcional
assert.ok(p.flash * 1.002 + p.X <= st.xColl * p.frac + 1e-9);
assert.equal(withdrawPlan2({ ...st, equity: 120 }, 50).ok, false);
assert.equal(withdrawPlan2({ ...st, xColl: 1400 }, 50).ok, false);
console.log("ok test_livefund", { frac: +p.frac.toFixed(4), hx: +p.hx.toFixed(4), hxBefore: +p.hxBefore.toFixed(4) });

// arcadia con compra de cbBTC (9 dic 16:25 UTC, antes del retiro: no podía dar $120 porque su cbBTC de XLend no alcanzaba)
import { withdrawPlan3, withdrawPlan3Trim } from "../server/neutrallp3.mjs";
const arc = { aU: 150.06, aBusd: 70.18, dWusd: 143.52, a0usd: 194.55, a1usd: 97.17, debtUsd: 223.02, equity: 145.86 };
// $120 no cabe ni comprando cbBTC: el USDC de XLend ($150) paga el retiro y también la compra
assert.equal(withdrawPlan3(arc, 120).ok, false); assert.equal(withdrawPlan3Trim(arc, 120).ok, false);
// $90: sin compra no cabe (el cbBTC de XLend no alcanza); con compra sí
assert.equal(withdrawPlan3(arc, 90).ok, false);
const t = withdrawPlan3Trim(arc, 90);
assert.ok(t.ok, JSON.stringify(t)); assert.ok(t.trimUsd > 0 && t.usdcIn > t.trimUsd, JSON.stringify(t));
// con la compra hecha, el retiro normal cabe y deja ≥ $25
const after = { ...arc, aU: arc.aU - t.usdcIn, debtUsd: arc.debtUsd - t.trimUsd, equity: arc.equity - t.swapCostUsd };
assert.ok(withdrawPlan3(after, 90).ok); assert.ok(after.equity - 90.05 >= 25);
assert.ok(t.hx > 1.06, `salud XLend ${t.hx}`);
// si ya alcanza, no compra nada
assert.equal(withdrawPlan3Trim(arc, 50).trimUsd, 0);
const max = (fn) => { let lo = 0, hi = 121; for (let i = 0; i < 40; i++) { const m = (lo + hi) / 2; if (fn(arc, m).ok) lo = m; else hi = m; } return lo; };
console.log("ok arcadia con compra de cbBTC", { maxSin: +max(withdrawPlan3).toFixed(2), maxCon: +max(withdrawPlan3Trim).toFixed(2), trimUsd: t.trimUsd, usdcIn: t.usdcIn, costo: t.swapCostUsd, frac: +t.frac.toFixed(3), hx: +t.hx.toFixed(3) });

// rebalanceo + apalancamiento de la arcadia (estado 9 dic 17:47 UTC): LP $151.52 (WETH ~76 %), XLend coll·lt $68.44 deuda $42.02,
// Arcadia deuda $116.31 salud 1.205, neto ETH +$72.97 BTC −$77.68
import { releverPlan3 } from "../server/neutrallp3.mjs";
const rs = { lp: 151.52, w0: 0.759, xCollLt: 68.44, xDebt: 42.02, arcUsed: 118.31, arcLiq: 118.31 * 1.205, netEth: 72.97, netBtc: -77.68 };
const rp = releverPlan3(rs, { rho: 0.4, hx: 1.09, g: 1.25 });
assert.ok(rp.ok, JSON.stringify(rp));
assert.ok(Math.abs(rp.hxAfter - 1.09) < 1e-6 && Math.abs(rp.arcAfter - 1.25) < 1e-6, JSON.stringify(rp));
assert.ok(rp.dV > 0 && rp.netEthAfter < rs.netEth && rp.netBtcAfter > rs.netBtc);
// la suma de los netos no cambia (el cambio solo pasa ETH a BTC)
assert.ok(Math.abs(rp.netEthAfter + rp.netBtcAfter - (rs.netEth + rs.netBtc)) < 1e-9);
// rebalancear todo no deja espacio para apalancar con estas saludes
assert.equal(releverPlan3(rs, { rho: 1, hx: 1.09, g: 1.25 }).ok, false);
console.log("ok rebalanceo + apalancamiento", Object.fromEntries(Object.entries(rp).map(([k, v]) => [k, typeof v === "number" ? +v.toFixed(3) : v])));
