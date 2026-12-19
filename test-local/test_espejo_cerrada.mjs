// Espejo cerrada con NLP2_CLOSE: el depósito del día sigue saliendo a NLP_ADD_TO (Jose, 19 dic 2026) y el USDC queda apartado.
import assert from "node:assert/strict";
process.env.NLP2_ADD_USD = "50"; process.env.NLP_ADD_TO = "todas";
const { NeutralLp2 } = await import("../server/neutrallp2.mjs");
const notes = [];
const m = new NeutralLp2({ executor: { mode: "live", wallet: { address: "0x0000000000000000000000000000000000000001" } }, provider: null, store: null, diag: async (t) => notes.push(t) });
m.s = { runs: {}, tokenId: "6964044", closed: true, closeReturned: 860, events: [], addAt: Date.now() - 25 * 3600_000, addOwedUsd: 0, manager: "0x0000000000000000000000000000000000000002" };
Object.defineProperty(m, "canCompound", { get: () => true });
m.c = () => ({ balanceOf: async () => 860_000_000n });
const calls = [];
m.addCapital = async (r) => { calls.push(r); return true; };
m.save = async () => {};
assert.equal(m.closedDeposits, true);
assert.equal(m.reserveUsd(), 1e6, "cerrada con depósitos: aparta todo el USDC");
await m.depositWhileClosed();
assert.deepEqual(calls, [null], "le toca: depósito sin lectura de la espejo");
assert.ok(notes.some((n) => /cerrada · devolvió \$860.00 · depósito del día → todas/.test(n)), notes.join("\n"));
// aún no le toca
m.s.addAt = Date.now() - 2 * 3600_000; calls.length = 0; await m.depositWhileClosed(); assert.equal(calls.length, 0);
// destino = espejo: no hay a dónde mandarlo, solo avisa
m.cfg.addTo = "espejo"; m.s.addAt = 0; notes.length = 0; await m.depositWhileClosed();
assert.equal(calls.length, 0); assert.equal(m.reserveUsd(), 0); assert.ok(/NLP_ADD_TO=espejo/.test(notes[0]));
// abierta: reserva normal
m.cfg.addTo = "todas"; m.s.closed = false; assert.equal(m.reserveUsd(), 50);
console.log("ok test_espejo_cerrada");
