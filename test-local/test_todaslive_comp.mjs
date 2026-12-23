// Tijera compresión (TODAS_MODE=compresion) en ENSAYO contra un Hyperliquid falso: universo con pisos, señal por ancho de
// Bollinger comprimido, pierna = 6.9 % del capital virtual, tope de 4x, plazo de 96 h, y que nunca mande órdenes. Sin red.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
const dir = fs.mkdtempSync(`${os.tmpdir()}/tijc-`);
Object.assign(process.env, { DATA_DIR: dir, TODAS_LIVE: "0", TODAS_MODE: "compresion", ENSAYO_CAPITAL_USD: "250", VOL_PAUSE_MS: "0", MAX_OPS: "100" });
delete process.env.PRIVATE_KEY;
const M = await import("../server/todaslive.mjs");
const { Todas, indAt, hourlyOf, compUniverse, compLeg, fitsCap, lastUniHour, CFG } = M;
const H = 3600_000, Q = 900_000;

// ---- funciones puras
assert.equal(CFG.levMin, 3, "en compresión el piso de apalancamiento es 3x");
assert.equal(compLeg(250), 250 * 0.069); assert.equal(compLeg(150), 0, "bajo $11.90 no abre");
assert.ok(fitsCap(400, 17, 125) && !fitsCap(490, 17, 125));
assert.equal(lastUniHour(Date.UTC(2026, 11, 23, 2)), Date.UTC(2026, 11, 22, 14));
assert.equal(lastUniHour(Date.UTC(2026, 11, 23, 14)), Date.UTC(2026, 11, 23, 14));
// velas: 9 días de 15 min; "C" ondula fuerte y al final se aplana (compresión); "W" ondula siempre igual
let now = Date.UTC(2026, 11, 23, 3, 0, 30);
const start = Math.floor(now / H) * H - 9 * 24 * H;
const mk = (f) => { const out = []; for (let t = start; t < now; t += Q) { const k = (t - start) / Q; out.push({ t, c: f(k, t), v: 20000 }); } return out; };
const hc = Math.floor(now / H) * H;
const series = {
  COMP: mk((k, t) => 10 * (1 + (t >= hc - 12 * H ? 0.0005 : 0.03) * Math.sin(k / 3))),
  WAVE: mk((k) => 10 * (1 + 0.03 * Math.sin(k / 3))),
  THIN: mk((k, t) => 10 * (1 + (t >= hc - 12 * H ? 0.0005 : 0.03) * Math.sin(k / 3))), // comprimida pero con OI bajo
  LOW2: mk((k, t) => 10 * (1 + (t >= hc - 12 * H ? 0.0005 : 0.03) * Math.sin(k / 3))), // comprimida pero 2x
};
const iC = indAt(hourlyOf(series.COMP, hc), hc), iW = indAt(hourlyOf(series.WAVE, hc), hc);
assert.ok(iC.bbp <= 0.2 && iW.bbp > 0.2, `bbp COMP ${iC.bbp} WAVE ${iW.bbp}`);
assert.ok(iC.volDia > 1.5e6 && iW.sig >= 0.03);
assert.deepEqual(compUniverse([{ coin: "A", lev: 3, oi: 2e6, ind: { sig: 0.05, volDia: 2e6 } }, { coin: "B", lev: 3, oi: 5e5, ind: { sig: 0.09, volDia: 2e6 } }, { coin: "C", lev: 5, oi: 2e6, ind: { sig: 0.08, volDia: 2e6 } }]), ["C", "A"]);

// ---- bot en ensayo
const coins = Object.keys(series), px = { COMP: 10, WAVE: 10, THIN: 10, LOW2: 10 };
const lev = { COMP: 3, WAVE: 5, THIN: 5, LOW2: 2 }, oi = { COMP: 5e6, WAVE: 5e6, THIN: 1e5, LOW2: 5e6 };
const realNow = Date.now; Date.now = () => now;
const B = new Todas();
B.info = {
  meta: async () => ({ universe: coins.map((c) => ({ name: c, szDecimals: 2, maxLeverage: lev[c] })) }),
  metaAndAssetCtxs: async () => [{ universe: coins.map((c) => ({ name: c, maxLeverage: lev[c] })) }, coins.map((c) => ({ markPx: "10", openInterest: String(oi[c] / 10), dayNtlVlm: "5000000" }))],
  spotMeta: async () => ({ tokens: [{ name: "USDC", tokenId: "0x6d" }] }),
  userAbstraction: async () => "default",
  allMids: async () => Object.fromEntries(Object.entries(px).map(([c, p]) => [c, String(p)])),
  spotClearinghouseState: async () => ({ balances: [] }),
  clearinghouseState: async () => ({ marginSummary: { accountValue: "0", totalMarginUsed: "0" }, crossMaintenanceMarginUsed: "0", withdrawable: "0", assetPositions: [] }),
  candleSnapshot: async ({ coin, startTime }) => series[coin].filter((b) => b.t >= startTime).map((b) => ({ t: b.t, c: String(b.c), v: String(b.v) })),
  userNonFundingLedgerUpdates: async () => [],
};
const boom = async () => { throw new Error("el ensayo no debe mandar nada a Hyperliquid"); };
B.ex = { L: { order: boom, updateLeverage: boom, usdSend: boom, sendAsset: boom, usdClassTransfer: boom }, S: { order: boom, updateLeverage: boom, usdSend: boom, sendAsset: boom, usdClassTransfer: boom } };
const logs = []; const ol = console.log; console.log = (m) => { logs.push(m); if (process.env.DBG) ol(m); };

await B.tick();
assert.deepEqual(B.s.comp.universo, ["COMP", "WAVE"], "THIN (OI bajo) y LOW2 (2x) quedan fuera");
const open = () => B.s.lots.filter((l) => l.open);
assert.equal(open().length, 2, "una operación en COMP: long + short");
assert.ok(open().every((l) => l.coin === "COMP"));
const ntl = open()[0].sz * 10;
assert.ok(Math.abs(ntl - 250 * 0.069) < 0.11, `pierna ${ntl}`);
assert.ok(logs.some((m) => /TODAS SENAL COMP .*"entra":true/.test(m)) && logs.some((m) => /TODAS ENTRADA COMP .*"simulado":true/.test(m)));
// misma hora: no repite; hora siguiente con COMP ocupada: no abre otra
now += 60_000; await B.tick(); assert.equal(open().length, 2);
now += H; await B.tick(); assert.equal(open().length, 2, "una operación por moneda");
// long sube 5 % y baja: cierra por trailing en ganancia; el short sigue
px.COMP = 10.5; now += 60_000; await B.tick();
px.COMP = 10.15; now += 60_000; await B.tick();
assert.equal(open().length, 1); assert.equal(open()[0].w, "S");
assert.ok(logs.some((m) => /TODAS CIERRE COMP L trailing/.test(m)));
// a las 96 h de la entrada cierra el short por plazo y no reabre
now += 97 * H; await B.tick();
assert.equal(B.s.lots.filter((l) => l.open && l.coin === "COMP" && l.w === "S").length, 0);
assert.ok(logs.some((m) => /TODAS CIERRE COMP S plazo 96 h/.test(m)));
// tope de 4x: con el capital virtual lleno, una señal nueva queda "sin cupo"
B.s.lots.push({ op: "x", coin: "WAVE", w: "L", side: 1, sz: 49, entry: 10, peak: 10, t: now, tanda: "x", open: true, deadline: now + 96 * H });
B.s.lots.push({ op: "x", coin: "WAVE", w: "S", side: -1, sz: 49, entry: 10, peak: 10, t: now, tanda: "x", open: true, deadline: now + 96 * H });
B.s.comp.lastHour = 0; B.s.comp.universo = ["COMP"]; B.cand = ["COMP"]; B.s.comp.uniHour = lastUniHour(Math.floor(now / H) * H);
for (const c of ["COMP"]) series[c] = mk((k, t) => 10 * (1 + (t >= Math.floor(now / H) * H - 12 * H ? 0.0005 : 0.03) * Math.sin(k / 3)));
B.bars.clear(); px.COMP = 10; await B.tick();
assert.ok(logs.some((m) => /TODAS SENAL COMP .*"entra":false.*pasaría de 4x/.test(m)), "respeta el tope de 4x");
const s = B.state;
assert.equal(s.ensayo, true); assert.equal(s.metido_usd, 250); assert.ok(s.comisiones_simuladas_usd > 0);
console.log = ol; Date.now = realNow;
console.log("ok test_todaslive_comp", { entradas: s.entradas, senales: s.senales, sin_cupo: s.senales_sin_cupo, pnl: s.pnl_usd.toFixed(2) });
