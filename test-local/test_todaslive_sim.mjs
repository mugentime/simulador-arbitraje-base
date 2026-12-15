// LIVE "entrar en todas": recorrido completo contra un Hyperliquid falso (reparto inicial, tanda de 13, trailing, reapertura,
// plazo, emparejar, descuadre). Sin red.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
const dir = fs.mkdtempSync(`${os.tmpdir()}/todas-`);
Object.assign(process.env, { PRIVATE_KEY: "0x" + "22".repeat(32), DATA_DIR: dir, TODAS_LIVE: "1", VOL_PAUSE_MS: "0", MIN_LEG_USD: "12" });
const { Todas } = await import("../server/todaslive.mjs");

const coins = Array.from({ length: 90 }, (_, i) => `C${i}`);
let now = Date.UTC(2026, 11, 15, 3, 0);
const realNow = Date.now; Date.now = () => now;
const px = Object.fromEntries(coins.map((c) => [c, 10]));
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
  candleSnapshot: async ({ coin }) => { const i = Number(coin.slice(1)); return Array.from({ length: 169 }, (_, k) => ({ T: now - (170 - k) * 3600_000, c: String(10 * (1 + (i / 3000) * (k % 2 ? 1 : -1))) })); },
  userNonFundingLedgerUpdates: async ({ user }) => (who(user) === "L" ? [{ time: now - 60_000, hash: "0xbb7", delta: { type: "send", user: "0x00000000000000000000000000000000000000cc", destination: B.addr.L.toLowerCase(), token: "USDC", amount: "250", fee: "0" } }] : []),
};
const mkEx = (w) => ({
  updateLeverage: async () => ({}),
  usdSend: async ({ destination, amount }) => { const to = who(destination); bal[w] -= Number(amount); bal[to] += Number(amount); sends.push({ w, to, amount: Number(amount) }); },
  sendAsset: async () => { throw new Error("no debería usarse"); },
  usdClassTransfer: async () => ({}),
  order: async ({ orders: [o] }) => {
    const c = coins[o.a], sz = Number(o.s), side = o.b ? 1 : -1, p = pos[w][c] ?? { szi: 0, entry: 0 };
    if (o.r) { const red = Math.min(sz, Math.abs(p.szi)); bal[w] += -side * red * (px[c] - p.entry); p.szi += side * red; if (Math.abs(p.szi) < 1e-9) p.szi = 0; }
    else { const n = p.szi + side * sz; p.entry = (p.entry * Math.abs(p.szi) + px[c] * sz) / Math.abs(n); p.szi = n; }
    pos[w][c] = p;
    return { response: { data: { statuses: [{ filled: { totalSz: String(sz), avgPx: String(px[c]) } }] } } };
  },
});
B.ex = { L: mkEx("L"), S: mkEx("S") };
const logs = []; const ol = console.log; console.log = (m) => { logs.push(m); if (process.env.DBG) ol(m); };

// 1) llega el dinero a L: primero se reparte (125 a S), sin tanda todavía
await B.tick();
assert.deepEqual(sends, [{ w: "L", to: "S", amount: 125 }]); assert.equal(B.s.tandas.length, 0);
assert.ok(logs.some((m) => /TODAS DEPOSITO \+\$250\.00 a L/.test(m)));
// 2) ya repartido: tanda de arranque con 13 monedas (las más volátiles: C89…C77), long en L y short en S
now += 60_000; await B.tick();
assert.equal(B.s.tandas.length, 1); assert.equal(B.s.tandas[0].coins.length, 13); assert.equal(B.s.tandas[0].coins[0], "C89");
assert.equal(B.s.lots.filter((l) => l.open).length, 26);
assert.ok(Math.abs(pos.L.C89.szi * 10 - 156.25 / 13) < 0.1 && pos.S.C89.szi < 0);
for (const c of B.s.tandas[0].coins) assert.equal(pos.S[c].szi, -pos.L[c].szi, `${c}: short y long del mismo tamaño`);
// 3) C89 sube 6 % y baja: el long cierra por trailing en ganancia; el short sigue
px.C89 = 10.6; now += 60_000; await B.tick();
px.C89 = 10.25; now += 60_000; await B.tick();
assert.equal(pos.L.C89.szi, 0); assert.ok(pos.S.C89.szi < 0);
assert.ok(logs.some((m) => /TODAS CIERRE C89 L trailing/.test(m)));
// 4) C89 cae: el short cierra con ganancia → operación cerrada → emparejar → reabre en la siguiente vela de 15 min
px.C89 = 9.5; now += 60_000; await B.tick();
px.C89 = 9.9; now += 60_000; await B.tick();
assert.equal(pos.S.C89.szi, 0);
assert.ok(logs.some((m) => /TODAS OPERACION C89 cerrada/.test(m)));
now = Math.ceil(now / 900_000) * 900_000 + 1000; await B.tick();
assert.ok(pos.L.C89.szi > 0 && pos.S.C89.szi < 0, "debe reabrir");
assert.ok(logs.some((m) => /TODAS ENTRADA C89 .*"why":"reabre"/.test(m)));
// 5) descuadre: alguien cerró C80 del short fuera del bot → los lotes se ajustan
pos.S.C80.szi = 0; now += 60_000; await B.tick();
assert.ok(logs.some((m) => /TODAS DESCUADRE C80 S/.test(m)));
assert.equal(B.s.lots.filter((l) => l.open && l.coin === "C80" && l.w === "S").length, 0);
// 6) tanda diaria a las 14:00 UTC (mismas monedas: se suman como lotes aparte)
now = Date.UTC(2026, 11, 15, 14, 0, 30); await B.tick();
assert.equal(B.s.tandas.length, 2);
assert.ok(B.s.lots.filter((l) => l.open && l.coin === "C88").length >= 4);
// 7) plazo de 96 h de la primera tanda: sus lotes se cierran a mercado; los de la segunda siguen
now = B.s.tandas[0].deadline + 1000; await B.tick();
assert.equal(B.s.lots.filter((l) => l.open && l.tanda === B.s.tandas[0].id).length, 0);
assert.ok(B.s.lots.filter((l) => l.open && l.tanda === B.s.tandas[1].id).length > 0);
// 8) resumen: metido $250 (las transferencias internas no cuentan)
assert.equal(B.state.metido_usd, 250); assert.ok(B.state.transferencias >= 1);
// 9) el estado sobrevive un reinicio
const B2 = new Todas(); assert.equal(B2.s.tandas.length, B.s.tandas.length); assert.equal(B2.s.lots.length, B.s.lots.length);
console.log = ol; Date.now = realNow;
console.log("ok test_todaslive_sim", { tandas: B.s.tandas.length, transferencias: B.state.transferencias, equity: B.state.equity_total.toFixed(2), pnl: B.state.pnl_usd.toFixed(2) });
