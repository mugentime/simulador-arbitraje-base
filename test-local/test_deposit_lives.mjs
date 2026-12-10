// node test-local/test_deposit_lives.mjs — depósito del día a un live de perpetuos (NLP_ADD_TO=techo-lento|bb7, Jose 2026-12-10)
import assert from "node:assert/strict";
process.env.PRIVATE_KEY ??= "0x" + "11".repeat(32);
const { LiveFund } = await import("../server/livefund.mjs");
const { NeutralLp2 } = await import("../server/neutrallp2.mjs");
const { tlWallet } = await import("../server/tlwallet.mjs");

const notes = []; const diag = async (m) => notes.push(m);
const store = { m: {}, async get(k) { return this.m[k]; }, async set(k, v) { this.m[k] = v; } };
const lf = Object.create(LiveFund.prototype);
Object.assign(lf, { diag, store, busy: false, x: { wallet: { address: "0x000000000000000000000000000000000000dEaD" } }, s: { runs: {} } });
assert.equal(lf.liveDest("techo-lento"), tlWallet().address);
assert.equal(lf.liveDest("bb7"), "0xb1a3a235DEeA70E67Df4827c3cE6B9B14a4fa076");
assert.equal(lf.liveDest("espejo"), null);

// éxito: llama al puente con el destinatario correcto
let called = null;
lf.relay = async (usd, dest, tag) => { called = { usd, dest, tag }; return { out: usd * 0.99, hashes: ["0xab"] }; };
let r = await lf.depositToLive("bb7", 50);
assert.equal(r.ok, true); assert.equal(called.dest, "0xb1a3a235DEeA70E67Df4827c3cE6B9B14a4fa076"); assert.equal(lf.busy, false);
assert.equal(lf.s.deposits.length, 1);
// falla antes de enviar: se puede reintentar
lf.relay = async () => { throw new Error("Relay 500"); };
r = await lf.depositToLive("techo-lento", 50); assert.equal(r.ok, false); assert.equal(r.sent, false); assert.equal(r.fatal, false);
// falla después de enviar: no se repite
lf.relay = async () => { const e = new Error("deposit sin recibo"); e.sentMoney = true; throw e; };
r = await lf.depositToLive("techo-lento", 50); assert.equal(r.sent, true); assert.equal(r.fatal, true);
assert.equal((await lf.depositToLive("nada", 50)).fatal, true);

// NeutralLp2.addToPeer con un live
const n = Object.create(NeutralLp2.prototype);
Object.assign(n, { diag, store, cfg: { compoundCooldownMin: 10, addOwedMaxUsd: 100 }, s: {}, save: async () => {}, note: async (m) => notes.push(m) });
n._lives = () => ({ depositToLive: async (who, usd) => ({ ok: true, usd, out: usd * 0.99 }) });
assert.equal(await n.addToPeer(50, 60, "techo-lento"), true);
assert.ok(n.s.addAt > 0); assert.equal(n.s["routedUsdL_techo-lento"], 50);
assert.match(notes.at(-1), /depósito del día → techo-lento: \$50\.00/);
n.s = {}; n._lives = () => ({ depositToLive: async () => ({ ok: false, why: "x sin recibo", sent: true, fatal: true }) });
assert.equal(await n.addToPeer(50, 60, "bb7"), true); assert.match(notes.at(-1), /ALERTA.*NO se repite/);
n.s = {}; n._lives = () => ({ depositToLive: async () => ({ ok: false, why: "Relay 500" }) });
assert.equal(await n.addToPeer(50, 60, "bb7"), false);
n.s = {}; n._lives = null;
assert.equal(await n.addToPeer(50, 60, "bb7"), null); // sin fondeo activo: entra a la espejo con aviso
console.log("ok test_deposit_lives");
