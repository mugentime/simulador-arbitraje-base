// LIVE "entrar en todas": fallas de ejecución (20 dic 2026, doc 122): precios viejos tras el escaneo, corto que no entra,
// largo suelto que no se puede cerrar y piernas huérfanas. Hyperliquid falso con IOC estricto. Sin red.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
const dir = fs.mkdtempSync(`${os.tmpdir()}/todas-`);
Object.assign(process.env, { PRIVATE_KEY: "0x" + "22".repeat(32), DATA_DIR: dir, TODAS_LIVE: "1", VOL_PAUSE_MS: "0", MIN_LEG_USD: "12", RETRIES: "3" });
const { Todas } = await import("../server/todaslive.mjs");

const coins = Array.from({ length: 90 }, (_, i) => `C${i}`);
let now = Date.UTC(2026, 11, 15, 3, 0);
const realNow = Date.now; Date.now = () => now;
const px = Object.fromEntries(coins.map((c) => [c, 10]));
let fail = () => false, dropOnScan = false;
const bal = { L: 250, S: 0 }, pos = { L: {}, S: {} }, sends = [];
const B = new Todas();
const who = (u) => (u === B.addr.L ? "L" : "S");
const upnl = (w) => Object.entries(pos[w]).reduce((a, [c, p]) => a + p.szi * (px[c] - p.entry), 0);
const margin = (w) => Object.entries(pos[w]).reduce((a, [c, p]) => a + Math.abs(p.szi) * px[c] / 5, 0);
B.info = {
  meta: async () => ({ universe: coins.map((c) => ({ name: c, szDecimals: 2, maxLeverage: 5 })) }),
  spotMeta: async () => ({ tokens: [{ name: "USDC", tokenId: "0x6d" }] }),
  userAbstraction: async () => "default",
  allMids: async () => Object.fromEntries(Object.entries(px).map(([c, p]) => [c, String(p)])),
  spotClearinghouseState: async () => ({ balances: [] }),
  clearinghouseState: async ({ user }) => { const w = who(user), eq = bal[w] + upnl(w), used = margin(w); return { marginSummary: { accountValue: String(eq), totalMarginUsed: String(used) }, crossMaintenanceMarginUsed: String(used / 2), withdrawable: String(Math.max(0, eq - used)), assetPositions: Object.entries(pos[w]).filter(([, p]) => p.szi !== 0).map(([c, p]) => ({ position: { coin: c, szi: String(p.szi), entryPx: String(p.entry), unrealizedPnl: String(p.szi * (px[c] - p.entry)) } })) }; },
  candleSnapshot: async ({ coin }) => { if (coin === "C89" && dropOnScan) for (let j = 77; j <= 89; j++) px[`C${j}`] *= 0.98; const i = Number(coin.slice(1)); return Array.from({ length: 169 }, (_, k) => ({ T: now - (170 - k) * 3600_000, c: String(10 * (1 + (i / 3000) * (k % 2 ? 1 : -1))) })); },
  userNonFundingLedgerUpdates: async ({ user }) => (who(user) === "L" ? [{ time: now - 60_000, hash: "0xbb7", delta: { type: "send", user: "0x00000000000000000000000000000000000000cc", destination: B.addr.L.toLowerCase(), token: "USDC", amount: "250", fee: "0" } }] : []),
};
const mkEx = (w) => ({
  updateLeverage: async () => ({}),
  usdSend: async ({ destination, amount }) => { const to = who(destination); bal[w] -= Number(amount); bal[to] += Number(amount); sends.push({ w, to, amount: Number(amount) }); },
  sendAsset: async () => { throw new Error("no debería usarse"); },
  usdClassTransfer: async () => ({}),
  order: async ({ orders: [o] }) => {
    const c = coins[o.a], sz = Number(o.s), side = o.b ? 1 : -1, p = pos[w][c] ?? { szi: 0, entry: 0 };
    if (fail(w, c, o)) return { response: { data: { statuses: [{ error: "Order could not immediately match against any resting orders. asset=" + o.a }] } } };
    if (o.b ? Number(o.p) < px[c] : Number(o.p) > px[c]) return { response: { data: { statuses: [{ error: "Order could not immediately match against any resting orders. asset=" + o.a }] } } };
    if (o.r) { const red = Math.min(sz, Math.abs(p.szi)); bal[w] += -side * red * (px[c] - p.entry); p.szi += side * red; if (Math.abs(p.szi) < 1e-9) p.szi = 0; }
    else { const n = p.szi + side * sz; p.entry = (p.entry * Math.abs(p.szi) + px[c] * sz) / Math.abs(n); p.szi = n; }
    pos[w][c] = p;
    return { response: { data: { statuses: [{ filled: { totalSz: String(sz), avgPx: String(px[c]) } }] } } };
  },
});
B.ex = { L: mkEx("L"), S: mkEx("S") };
const logs = []; const ol = console.log; console.log = (m) => { logs.push(m); if (process.env.DBG) ol(m); };
const has = (re) => logs.some((m) => re.test(m));

// reparto inicial
await B.tick(); assert.equal(B.s.tandas.length, 0);
// A) el mercado cae 2 % mientras el bot escanea la volatilidad (como el 20 dic): con precios frescos entran las 13 parejas
dropOnScan = true; now += 60_000; await B.tick(); dropOnScan = false;
assert.equal(B.s.tandas.length, 1);
assert.equal(B.s.lots.filter((l) => l.open).length, 26, "entran las 13 parejas pese a la caída");
assert.ok(!has(/short no entró/), "ningún corto falla");
for (const c of B.s.tandas[0].coins) assert.equal(pos.S[c].szi, -pos.L[c].szi);
// B) el corto falla una vez y entra al reintento con precio fresco
let n = 0; fail = (w, c, o) => w === "S" && c === "C89" && !o.r && n++ === 0;
B.s.ops = {}; for (const l of B.s.lots) if (l.coin === "C89") l.open = false; pos.L.C89.szi = 0; pos.S.C89.szi = 0;
const t0 = B.s.tandas[0]; await B.openOp("C89", t0, 12, await B.info.allMids(), "prueba");
assert.ok(has(/TODAS REINTENTO entrada C89 S: entró al intento 2/));
assert.ok(pos.S.C89.szi < 0 && pos.L.C89.szi > 0);
// C) el corto nunca entra y el largo no se puede cerrar: queda como lote del bot (TODAS SUELTO), no huérfano
fail = (w, c) => c === "C76"; // C76 no está en la tanda
const okOp = await B.openOp("C76", t0, 12, await B.info.allMids(), "prueba");
assert.equal(okOp, false);
assert.equal(pos.L.C76, undefined, "el largo tampoco entró");
fail = (w, c, o) => c === "C75" && (w === "S" || o.r);
await B.openOp("C75", t0, 12, await B.info.allMids(), "prueba");
assert.ok(has(/TODAS SUELTO C75 L/));
const su = B.s.lots.find((l) => l.coin === "C75" && l.open);
assert.ok(su && su.suelto && su.w === "L" && Math.abs(su.sz - pos.L.C75.szi) < 1e-9);
fail = () => false;
now += 60_000; await B.tick();
assert.ok(!has(/TODAS HUERFANA C75/), "el largo suelto tiene dueño: no es huérfano");
// D) pierna huérfana (como el WLD del 20 dic): Hyperliquid tiene un largo sin lote → se avisa y se cierra
pos.L.C5 = { szi: 3, entry: 10 }; now += 60_000; await B.tick();
assert.ok(has(/TODAS HUERFANA C5 L .*"sz":3/));
assert.ok(has(/TODAS HUERFANA CERRADA C5 L/));
assert.equal(pos.L.C5.szi, 0);
// E) huérfana parcial: lote de 1.2 y posición de 2.0 → se cierra solo el 0.8 de más (si vale ≥ $10)
const lotC88 = B.s.lots.find((l) => l.coin === "C88" && l.w === "L" && l.open);
pos.L.C88.szi += 1.5; now += 60_000; await B.tick();
assert.ok(has(/TODAS HUERFANA CERRADA C88 L .*"sz":1\.5/));
assert.ok(Math.abs(pos.L.C88.szi - lotC88.sz) < 1e-9, "queda exactamente lo de los lotes");
// F) resumen trae las huérfanas
B.s.lastSummary = 0; now += 60_000; await B.tick();
assert.ok(has(/TODAS RESUMEN .*"huerfanas_cerradas":2/));
Date.now = realNow;
console.log = ol; console.log("ok test_todaslive_fallas");
