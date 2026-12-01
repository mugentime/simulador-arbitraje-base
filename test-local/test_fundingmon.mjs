// Monitor de funding (solo lectura): cuentas del par fijo, la rotativa, la unión del historial y la tabla del momento.
import assert from "node:assert/strict";
import { notionalShare, legCost, fixedHold, trailingAvg, rotating, mergeRates, snapshot, eligible, FundingMon, FUND } from "../server/fundingmon.mjs";
const near = (a, b, t = 1e-9) => assert.ok(Math.abs(a - b) <= t, `${a} ≉ ${b}`);
const H = 3600_000, T0 = Date.parse("2026-11-01T00:00:00Z");
const flat = (r, n, t0 = T0) => Array.from({ length: n }, (_, i) => ({ t: t0 + (i + 1) * H, r }));

// 1) nocional y costos
near(notionalShare(1), 0.5); near(notionalShare(3), 0.75);
near(legCost({ perpFee: 0.00045, spotFee: 0.0007, lev: 1 }), 0.000575);

// 2) par fijo: 48 h a 0.00125 %/h (10.95 % anual), 1x → bruto 0.03 % del capital; costo 0.115 %; neto negativo
const f = fixedHold(flat(0.0000125, 48), { from: T0, to: T0 + 48 * H, perpFee: 0.00045, spotFee: 0.0007, lev: 1 });
assert.equal(f.hours, 48); near(f.gross, 48 * 0.0000125 * 0.5); near(f.cost, 0.00115); near(f.net, f.gross - f.cost); near(f.perDay, f.net / 2);
// funding negativo: el corto paga
assert.ok(fixedHold(flat(-0.00002, 24), { from: T0, to: T0 + 24 * H, perpFee: 0, spotFee: 0 }).gross < 0);
// solo cuenta las horas dentro de la ventana
assert.equal(fixedHold(flat(0.00001, 100), { from: T0 + 10 * H, to: T0 + 20 * H, perpFee: 0, spotFee: 0 }).hours, 10);

// 3) promedio móvil
near(trailingAvg(flat(0.00002, 48), T0 + 48 * H, 24), 0.00002);
assert.equal(trailingAvg(flat(0.00002, 5), T0 + 5 * H, 24), null);

// 4) rotativa: A paga poco y B mucho → entra a B y no se mueve; cobra desde la hora en que entra
const o = { from: T0 + 24 * H, to: T0 + 96 * H, perpFee: 0.00045, spotFee: 0.0007, lev: 1, horizonH: 72 };
const r1 = rotating({ A: flat(0.00001, 96), B: flat(0.0001, 96) }, o);
assert.equal(r1.last, "B"); assert.equal(r1.switches, 1);
near(r1.cost, 2 * 0.00115 * 0.5); near(r1.gross, r1.hoursIn * 0.0001 * 0.5); assert.ok(r1.hoursIn >= 71 && r1.hoursIn <= 73);
// funding base (0.00125 %/h): 72 h no pagan abrir y cerrar → se queda en efectivo, resultado 0
const r2 = rotating({ A: flat(0.0000125, 96) }, o);
assert.equal(r2.last, null); near(r2.net, 0); assert.equal(r2.switches, 0);
// el par se voltea a negativo → sale a efectivo y deja de pagar
const flip = [...flat(0.0001, 48), ...flat(-0.0001, 48, T0 + 48 * H)];
const r3 = rotating({ A: flip }, o);
assert.equal(r3.last, null); assert.ok(r3.path.some((p) => p.out === "A")); assert.ok(r3.hoursIn < 72);
// ventaja chica no justifica cambiar: B apenas mejor que A
const r4 = rotating({ A: [...flat(0.0001, 48), ...flat(0.0001, 48, T0 + 48 * H)], B: [...flat(0.00005, 48), ...flat(0.00011, 48, T0 + 48 * H)] }, o);
assert.equal(r4.switches, 1); assert.equal(r4.last, "A");
// no mira el futuro: la decisión de la hora h usa datos hasta h−1
const spike = flat(0, 96).map((x, i) => (i === 50 ? { ...x, r: 0.05 } : x));
const r5 = rotating({ A: spike }, o);
assert.ok(r5.gross < 0.05 * 0.5, "no puede haber cobrado el pico que aún no conocía");

// 5) unión del historial: sin duplicados, ordenado, recortado
const m = mergeRates([{ t: T0 + H, r: 1 }], [{ time: T0 + H, fundingRate: "2" }, { time: T0 + 2 * H, fundingRate: "3" }], T0 + 3 * H);
assert.deepEqual(m.map((x) => x.r), [2, 3]);
assert.equal(mergeRates(flat(1, 10), [], T0 + 40 * 86400_000).length, 0);

// 6) tabla del momento y filtro de cubribles
const perp = [{ universe: [{ name: "BTC" }, { name: "HYPE" }, { name: "DOGE" }, { name: "OLD", isDelisted: true }] },
  [{ funding: "0.0000125", openInterest: "1000", markPx: "60000", dayNtlVlm: "1e9" }, { funding: "0.00005", openInterest: "1e6", markPx: "30", dayNtlVlm: "2e8" }, { funding: "0.0001", openInterest: "1e8", markPx: "0.2", dayNtlVlm: "5e7" }, { funding: "0", openInterest: "0", markPx: "1", dayNtlVlm: "0" }]];
const spot = [{ tokens: [{ name: "USDC", index: 0 }, { name: "UBTC", index: 1 }, { name: "HYPE", index: 2 }], universe: [{ name: "@1", tokens: [1, 0] }, { name: "@2", tokens: [2, 0] }] },
  [{ coin: "@1", dayNtlVlm: "5e7" }, { coin: "@2", dayNtlVlm: "1e8" }]];
const snap = snapshot(perp, spot);
assert.equal(snap.length, 3);
assert.equal(snap.find((x) => x.coin === "BTC").spot, "UBTC"); assert.equal(snap.find((x) => x.coin === "DOGE").spot, null);
near(snap.find((x) => x.coin === "BTC").oi, 6e7, 1);
assert.deepEqual(eligible(snap).map((x) => x.coin).sort(), ["BTC", "HYPE"]);

// 7) de punta a punta con una API falsa: no lanza, guarda el historial y escribe las tres líneas
const now = FUND.ARCADIA_START + 70 * H;
const logs = []; const mem = {};
const hist = (coin, start) => { const r = coin === "HYPE" ? 0.00008 : 0.0000125; const out = []; for (let t = Math.ceil(start / H) * H; t <= now && out.length < 500; t += H) out.push({ coin, fundingRate: String(r), premium: "0", time: t }); return out; };
const fetchFn = async (_u, { body }) => { const b = JSON.parse(body); const j = b.type === "metaAndAssetCtxs" ? perp : b.type === "spotMetaAndAssetCtxs" ? spot : b.type === "userFees" ? { userCrossRate: "0.00045", userSpotCrossRate: "0.0007" } : hist(b.coin, b.startTime); return { ok: true, json: async () => j }; };
const realSetTimeout = globalThis.setTimeout; globalThis.setTimeout = (fn) => realSetTimeout(fn, 0);
const fm = await new FundingMon({ store: { get: async (k) => mem[k], set: async (k, v) => { mem[k] = v; } }, diag: async (s) => logs.push(s), fetchFn, now: () => now }).init();
await fm.tick();
globalThis.setTimeout = realSetTimeout;
assert.equal(logs.length, 3, logs.join("\n"));
assert.ok(logs[0].includes("HYPE") && logs[0].includes("solo lectura") && logs[0].includes("(API)"));
assert.ok(logs[1].includes("inicio de la arcadia") && logs[1].includes("rotativa"));
assert.ok(mem.fundingmon.rates.HYPE.length > 700 && mem.fundingmon.rates.HYPE.length <= 32 * 24 + 1, String(mem.fundingmon.rates.HYPE.length));
// HYPE a 0.008 %/h, 1x: bruto 0.096 %/día del capital; en 70 h el costo (0.115 %) deja ≈ +0.057 %/día
const fx = fixedHold(mem.fundingmon.rates.HYPE, { from: FUND.ARCADIA_START, to: now, perpFee: 0.00045, spotFee: 0.0007 });
near(fx.grossPerDay, 0.00096, 2e-5); near(fx.perDay, 0.00096 - 0.00115 / (70 / 24), 2e-5);
// segunda pasada: solo pide lo nuevo (nada) y no duplica
const n1 = mem.fundingmon.rates.HYPE.length; globalThis.setTimeout = (fn) => realSetTimeout(fn, 0); await fm.tick(); globalThis.setTimeout = realSetTimeout;
assert.equal(mem.fundingmon.rates.HYPE.length, n1);
console.log(logs.slice(0, 3).join("\n"));
console.log("ok test_fundingmon");
