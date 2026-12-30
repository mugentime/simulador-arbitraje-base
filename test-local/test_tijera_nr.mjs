// node test-local/test_tijera_nr.mjs — live "nunca reabrir" de Tijera (Jose 2026-12-29: "Partir Tijera en dos"; doc 142):
// REABRIR=0, envío único ENVIAR_* desde Tijera y depósito del día con NLP_ADD_TO=tijera-nr.
import assert from "node:assert/strict";
process.env.PRIVATE_KEY ??= "0x" + "11".repeat(32);
process.env.REABRIR = "0";
const { CFG, envioPlan, deriveKey, ledgerMov } = await import("../server/todaslive.mjs");
const { nrWallet, todasWallet, agotWallet } = await import("../server/tlwallet.mjs");
const { LiveFund } = await import("../server/livefund.mjs");
const { NeutralLp2 } = await import("../server/neutrallp2.mjs");
const { ethers } = await import("ethers");

assert.equal(CFG.reopen, false);
// misma derivación que el bot con WALLET_LABEL=tijera-nr
assert.equal(nrWallet("long").address, new ethers.Wallet(deriveKey(process.env.PRIVATE_KEY, "tijera-nr-long")).address);
assert.equal(nrWallet("short").address, new ethers.Wallet(deriveKey(process.env.PRIVATE_KEY, "tijera-nr-short")).address);
assert.notEqual(nrWallet("long").address, todasWallet("long").address);
assert.notEqual(nrWallet("long").address, agotWallet().address);

// envioPlan: mitad y mitad dentro del tope de margen
let p = envioPlan({ eq: 572, maint: 120, free: 300 }, { eq: 573, maint: 110, free: 300 }, 400, 3);
assert.deepEqual([p.L, p.S, p.total], [200, 200, 400]);
// una cartera corta: la otra cubre lo que pueda
p = envioPlan({ eq: 572, maint: 166, free: 190 }, { eq: 573, maint: 110, free: 300 }, 400, 3);
assert.equal(p.L, 74); assert.equal(p.S, 243); assert.equal(p.total, 317);
assert.ok(572 - p.L >= 3 * 166 - 1e-9 && 573 - p.S >= 3 * 110 - 1e-9);
// sin margen que sobre: nada
p = envioPlan({ eq: 400, maint: 140, free: 50 }, { eq: 400, maint: 140, free: 50 }, 400, 3);
assert.equal(p.total, 0);
// el margen libre también limita
p = envioPlan({ eq: 1000, maint: 10, free: 51 }, { eq: 1000, maint: 10, free: 1000 }, 400, 3);
assert.equal(p.L, 50); assert.equal(p.S, 350);

// ledger: el envío de Tijera es retiro para Tijera y depósito para la nunca reabrir
const TL = todasWallet("long").address, TS = todasWallet("short").address, NL = nrWallet("long").address, NS = nrWallet("short").address;
const u = { time: 1, hash: "0x1", delta: { type: "send", user: TL, destination: NL, token: "USDC", amount: "200", fee: "0" } };
assert.equal(ledgerMov(u, TL, TS).usd, -200);
assert.equal(ledgerMov(u, NL, NS).usd, 200);

// depósito del día a tijera-nr
const notes = []; const diag = async (m) => notes.push(m);
const store = { m: {}, async get(k) { return this.m[k]; }, async set(k, v) { this.m[k] = v; } };
const lf = Object.create(LiveFund.prototype);
Object.assign(lf, { diag, store, busy: false, x: { wallet: { address: "0x000000000000000000000000000000000000dEaD" } }, s: { runs: {} } });
assert.equal(lf.liveDest("tijera-nr"), NL);
assert.equal(lf.checkDest({ tag: "tijera-nr-deposito", dest: NL }), null);
assert.match(lf.checkDest({ tag: "tijera-nr-deposito", dest: TL }), /no es la cartera de longs derivada de Tijera nunca reabrir/);
const n = Object.create(NeutralLp2.prototype);
Object.assign(n, { diag, store, cfg: { compoundCooldownMin: 10, addOwedMaxUsd: 100 }, s: {}, save: async () => {}, note: async (m) => notes.push(m) });
let cheap = null;
n.cheap = { deposit: async (who, dest, usd) => { cheap = { who, dest, usd }; return { ok: true, usd }; } };
n._lives = () => lf;
assert.equal(await n.addToPeer(50, 60, "tijera-nr"), true);
assert.deepEqual(cheap, { who: "tijera-nr", dest: NL, usd: 50 });
assert.match(notes.at(-1), /depósito del día → tijera-nr: \$50\.00 \(NLP_ADD_TO=tijera-nr\)/);
console.log("ok test_tijera_nr");
