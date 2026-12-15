// node test-local/test_deposit_lives.mjs — depósito del día a un live de perpetuos (NLP_ADD_TO=techo-lento|bb7, Jose 2026-12-10)
import assert from "node:assert/strict";
process.env.PRIVATE_KEY ??= "0x" + "11".repeat(32);
const { LiveFund } = await import("../server/livefund.mjs");
const { NeutralLp2 } = await import("../server/neutrallp2.mjs");
const { tlWallet, todasWallet } = await import("../server/tlwallet.mjs");
const { deriveKey } = await import("../server/todaslive.mjs");
const { ethers } = await import("ethers");

const notes = []; const diag = async (m) => notes.push(m);
const store = { m: {}, async get(k) { return this.m[k]; }, async set(k, v) { this.m[k] = v; } };
const lf = Object.create(LiveFund.prototype);
Object.assign(lf, { diag, store, busy: false, x: { wallet: { address: "0x000000000000000000000000000000000000dEaD" } }, s: { runs: {} } });
assert.equal(lf.liveDest("techo-lento"), tlWallet().address);
assert.equal(lf.liveDest("bb7"), "0xb1a3a235DEeA70E67Df4827c3cE6B9B14a4fa076");
assert.equal(lf.liveDest("espejo"), null);
// entrar en todas (2026-12-14): el worker manda a la misma cartera de longs que calcula el bot live-todas
assert.equal(lf.liveDest("todas"), todasWallet("long").address);
assert.equal(todasWallet("long").address, new ethers.Wallet(deriveKey(process.env.PRIVATE_KEY, "todas-long")).address);
assert.equal(todasWallet("short").address, new ethers.Wallet(deriveKey(" " + process.env.PRIVATE_KEY + "\n", "todas-short")).address);
assert.equal(lf.checkDest({ tag: "todas-deposito", dest: todasWallet("long").address }), null);
assert.match(lf.checkDest({ tag: "todas-deposito", dest: todasWallet("short").address }), /no es la cartera de longs/);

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

// envío a medio camino (quema hecha): addCapital no pide fondeo ni empieza otro; la vuelta lo sigue con addToPeer
{
  const n2 = Object.create(NeutralLp2.prototype);
  let calls = [];
  Object.assign(n2, { diag, store, cfg: { compoundCooldownMin: 10, addOwedMaxUsd: 100, addUsd: 50 }, s: {}, save: async () => {}, note: async (m) => notes.push(m) });
  n2.cheap = { s: { cur: { who: "techo-lento", step: "atestacion" } }, deposit: async (who, dest, usd) => { calls.push([who, usd]); return { ok: false, why: "atestación de Circle pendiente" }; } };
  n2._lives = () => ({ liveDest: () => "0x27a63a4ec632789190a44829013bc5A25887C7A1" });
  assert.equal(n2.liveInFlight(), true);
  assert.equal(await n2.addCapital({}), false); assert.equal(calls.length, 0);
  assert.equal(await n2.addToPeer(n2.addTarget, 0, n2.cheap.s.cur.who), false); assert.deepEqual(calls[0], ["techo-lento", 0]);
  n2.cheap.s.cur.step = "parado"; assert.equal(n2.liveInFlight(), false);
  console.log("ok envío en curso");
}
