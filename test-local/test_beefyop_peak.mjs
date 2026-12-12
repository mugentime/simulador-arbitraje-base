// Jose (12 dic): el AVISO "capital 14.5 % debajo de su máximo" era falso: el máximo incluía los $50 de TECHO LENTO que pasaron
// por la cuenta de Hyperliquid del bot (la misma del corto). Ahora: el dinero de un depósito a un live ya acreditado se resta del
// capital; mientras no se sabe si ya llegó, no se mueve el máximo ni se avisa; y el máximo es del RESULTADO, no del capital.
import assert from "node:assert/strict";
import { BeefyHedge, liveTransit, drawdown } from "../server/beefyhedge.mjs";

assert.deepEqual(liveTransit(null), { usd: 0, unsure: false });
assert.deepEqual(liveTransit({ cur: { step: "atestacion", usd: 50 } }), { usd: 0, unsure: false });
assert.deepEqual(liveTransit({ cur: { step: "credito", usd: 50, b2Tx: "0x1" } }), { usd: 0, unsure: true });
assert.deepEqual(liveTransit({ cur: { step: "enviar", usd: 50, b2Tx: "0x1" } }), { usd: 50, unsure: false });
assert.deepEqual(liveTransit({ cur: { step: "parado", stopAt: "envío a la cuenta del live (Hyperliquid)", usd: 50, b2Tx: "0x1" } }), { usd: 50, unsure: false });
assert.deepEqual(liveTransit({ cur: { step: "parado", stopAt: "crédito en Hyperliquid", usd: 50, b2Tx: "0x1" } }), { usd: 0, unsure: true });
// un depósito sube el capital pero no el resultado: no hay caída falsa
assert.equal(drawdown(3.3, 3.22, 290).pct.toFixed(3), (0.08 / 290 * 100).toFixed(3));
assert.equal(drawdown(undefined, 3.22, 290).peak, 3.22);
assert.ok(drawdown(3.22, -6, 290).pct > 3);

// el ciclo: con $50 de TECHO LENTO en la cuenta HL del bot no hay AVISO y la línea no los cuenta
const notes = [], diags = []; let ld = null;
const b = new BeefyHedge({ executor: { mode: "live" }, provider: null, store: { set: async () => {}, get: async (k) => (k === "livedep" ? ld : null) }, diag: async (m) => diags.push(m) });
const at = Date.now() - 7 * 86400_000;
b.s = { runs: {}, events: [], rebal: 22, rebalUsd: 0, rebalFeeUsd: 0.17, bridgeFeeUsd: 0.29, opened: { at, deposited: 147.94, capital0: 142.32 }, adds: [{ t: at + 86400_000, usd: 150 }], peak: 345.5, base: { opUsdc: 0, opWeth: 0, hl: 0 } };
b.cfg = { rebalPct: 10, minOrderUsd: 10.5, lineMin: 30 }; b.lastLine = 0; b.note = async (m) => notes.push(m);
let hlAcct = 73.4;
b.hl = { state: async () => ({ account: hlAcct, size: -0.0828, usage: 0.32, liqPx: 2279, funding: 0.09 }), mark: async () => ({ px: 1438, funding: 0 }), szDec: () => 4 };
b.read = BeefyHedge.prototype.read; b.run = null;
// read() real necesita la cadena; se reemplaza la parte de la cadena con un capital fijo de LP + cuenta HL − tránsito
b.read = async function () { const h = await this.hl.state(); const tr = liveTransit(await this.store.get("livedep")); const hlOwn = h.account - tr.usd; return { px: 1438, lpEth: 0.0857, lp: 222.1, lpUsdc: 91, loose: 0, h, inRange: true, hlOwn, transit: tr, capital: 222.1 + hlOwn }; };
await b.monitor();                       // capital 295.5 → resultado +3.18; máximo viejo de capital (345.5) ya no cuenta
assert.equal(notes.filter((m) => /AVISO/.test(m)).length, 0);
assert.ok(Math.abs(b.s.peakRes - 3.18) < 0.01);
hlAcct += 50; ld = { cur: { step: "credito", usd: 50, b2Tx: "0x1" } }; b.lastLine = 0; diags.length = 0;
await b.monitor();                       // acreditándose: ni línea ni máximo nuevo
assert.equal(diags.length, 0); assert.ok(Math.abs(b.s.peakRes - 3.18) < 0.01);
ld.cur.step = "enviar"; b.lastLine = 0;
await b.monitor();                       // acreditado: se resta, el capital sigue en ≈ 295.5
assert.ok(diags.some((m) => /capital \$295\.50/.test(m)), diags.join("\n"));
assert.ok(Math.abs(b.s.peakRes - 3.18) < 0.01);
hlAcct -= 50; ld = { cur: null }; b.s.warnAt = 0;
await b.monitor();
assert.equal(notes.filter((m) => /AVISO/.test(m)).length, 0);
// una caída real del resultado sí avisa
hlAcct -= 15; b.s.warnAt = 0; await b.monitor();
assert.ok(notes.some((m) => /AVISO · resultado .* debajo de su máximo/.test(m)), notes.join("\n"));
console.log("test_beefyop_peak OK");
