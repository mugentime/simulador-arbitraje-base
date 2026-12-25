// LIVE Tijera: orden de la tanda y recarga (Jose 25 dic, doc 136). La tanda del 25 dic abrió 7 s antes de que vencieran las 27
// operaciones de 96 h y la cartera de cortos tenía $4 libres: entraron 22 de 27. Hyperliquid falso con IOC estricto. Sin red.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
const dir = fs.mkdtempSync(`${os.tmpdir()}/todas-`);
Object.assign(process.env, { PRIVATE_KEY: "0x" + "22".repeat(32), DATA_DIR: dir, TODAS_LIVE: "1", VOL_PAUSE_MS: "0", MIN_LEG_USD: "12", RETRIES: "3", EQUALIZE_MIN_USD: "1" });
const { Todas, tandaPer, marginPlan } = await import("../server/todaslive.mjs");

const coins = Array.from({ length: 90 }, (_, i) => `C${i}`);
let now = Date.UTC(2026, 11, 15, 14, 0, 5);
const realNow = Date.now; Date.now = () => now;
const px = Object.fromEntries(coins.map((c) => [c, 10]));
let fail = () => false, dropOnScan = false;
const ledger = [{ t: now - 60_000, h: "0xa", usd: 1000 }];
const bal = { L: 1000, S: 0 }, pos = { L: {}, S: {} }, sends = [];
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
  userNonFundingLedgerUpdates: async ({ user }) => (who(user) === "L" ? ledger.map((x) => ({ time: x.t, hash: x.h, delta: { type: "send", user: "0x00000000000000000000000000000000000000cc", destination: B.addr.L.toLowerCase(), token: "USDC", amount: String(x.usd), fee: "0" } })) : []),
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


// funciones puras
{
  const t0 = tandaPer(500, 0, 0, { lev: 5, topup: true, maxFrac: 0.5 });
  assert.equal(t0.per, 625); // al arrancar: 1/4 de 500 × 5, igual que el paper
  const t3 = tandaPer(700, 2000, 3, { lev: 5, topup: true, maxFrac: 0.5 });
  assert.equal(t3.per, 3500 - 2000); // con 3 activas viejas y chicas, la nueva completa equity × LEV
  assert.equal(tandaPer(650, 1500, 3, { lev: 5, topup: true, maxFrac: 0.5 }).per, 1625); // pero nunca más de la mitad
  assert.equal(tandaPer(650, 3 * 500, 3, { lev: 5, topup: false }).per, 812.5); // sin recarga, la regla de siempre
  assert.equal(tandaPer(500, 3000, 3, { lev: 5, topup: true, maxFrac: 0.5 }).per, 312.5); // si ya hay de más: 1/8
  assert.equal(tandaPer(1000, 0, 3, { lev: 5, topup: true, maxFrac: 0.5 }).per, 2500); // tope: la mitad de equity × LEV
  assert.deepEqual(marginPlan({ free: 293.04 }, { free: 4.07 }, 120), { from: "L", to: "S", usd: 116.93 });
  assert.equal(marginPlan({ free: 200 }, { free: 150 }, 120), null);
  assert.deepEqual(marginPlan({ free: 10 }, { free: 125 }, 120), { from: "S", to: "L", usd: 5 }); // la otra solo da lo que le sobra
}
// arranque: tanda 1 (14:00:05) con 1/4
await B.tick(); now += 60_000; await B.tick();
assert.equal(B.s.tandas.length, 1);
const leg1 = B.s.tandas[0].legUsd; assert.ok(Math.abs(leg1 - 500 * 5 / 4 / 27) < 1e-6, `pierna 1 ${leg1}`);
// días 2 y 3 a las 14:00:00 exactas; entra un depósito de $300 antes del día 3
const day = (d) => Date.UTC(2026, 11, 15 + d, 14, 0, 0);
now = day(1); await B.tick();
assert.equal(B.s.tandas.length, 2);
bal.L += 300; ledger.push({ t: now + 3600_000, h: "0xb", usd: 300 }); now += 2 * 3600_000; B.s.ledgerAt = 0; await B.tick(); now += 3600_000; await B.tick();
now = day(2); await B.tick();
assert.equal(B.s.tandas.length, 3);
const t3 = B.s.tandas[2];
assert.ok(t3.legUsd > leg1 * 1.2, `la tanda 3 recarga el dinero nuevo (${t3.legUsd} contra ${leg1})`);
assert.ok(has(/TODAS TANDA .*"recarga":true/));
// los cortos van en contra (+20 %): la cartera de cortos se queda sin margen libre, como el 25 dic
for (const c of coins) px[c] *= 1.2;
now = day(3); await B.tick();
assert.equal(B.s.tandas.length, 4);
// día 4: a las 14:00:00 la tanda 1 vence a las 14:00:05 → se cierra ANTES de abrir; y el margen se reparte para que entren todas
for (const w of ["L", "S"]) { bal[w] += upnl(w) * 0; }
const before = logs.length;
now = day(4); await B.tick();
const nuevos = logs.slice(before);
const iOrden = nuevos.findIndex((m) => /TANDA ORDEN: cerré/.test(m)), iTanda = nuevos.findIndex((m) => /TODAS TANDA \{/.test(m));
assert.ok(iOrden >= 0 && iOrden < iTanda, "cierra lo que vence antes de abrir la tanda nueva");
const t5 = B.s.tandas.at(-1);
assert.equal(t5.entered, t5.coins.length, `entran todas las monedas (${t5.entered} de ${t5.coins.length})`);
assert.ok(!nuevos.some((m) => /OMITE .*sin margen libre/.test(m)), "ninguna moneda omitida por margen");
for (const c of t5.coins) assert.equal(pos.S[c].szi < 0, true);
Date.now = realNow;
console.log = ol;
console.log("ok test_todaslive_tanda", { tandas: B.s.tandas.length, piernas: B.s.tandas.map((t) => Math.round(t.legUsd * 100) / 100), entraron: t5.entered, transferencias: sends.length });
