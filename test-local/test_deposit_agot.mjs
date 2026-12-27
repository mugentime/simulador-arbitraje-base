// node test-local/test_deposit_agot.mjs — depósito del día a Agotamiento (NLP_ADD_TO=agotamiento, Jose 2026-12-27:
// "esperemos a que pasen 4 reportes y despues si que pueda recibir el deposito")
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
process.env.PRIVATE_KEY ??= "0x" + "11".repeat(32);
const { LiveFund } = await import("../server/livefund.mjs");
const { NeutralLp2 } = await import("../server/neutrallp2.mjs");
const { agotWallet, todasWallet, tlWallet } = await import("../server/tlwallet.mjs");
const { ethers } = await import("ethers");

// misma derivación que services/agotamiento.py: keccak256(llave ‖ "agotamiento")
const k = ethers.keccak256(ethers.concat([ethers.getBytes(process.env.PRIVATE_KEY), ethers.toUtf8Bytes("agotamiento")]));
assert.equal(agotWallet().address, new ethers.Wallet(k).address);
assert.equal(agotWallet(" " + process.env.PRIVATE_KEY.slice(2) + "\n").address, agotWallet().address); // sin 0x y con espacios
assert.notEqual(agotWallet().address, todasWallet("long").address);
assert.notEqual(agotWallet().address, tlWallet().address);
try { // si está eth_account, compara con la cuenta que calcula el bot en Python
  const py = execFileSync("python3", ["-I", "-c", "import sys;from eth_account import Account;from eth_utils import keccak;kb=bytes.fromhex(sys.argv[1][2:]);print(Account.from_key(keccak(kb+b'agotamiento')).address)", process.env.PRIVATE_KEY], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  assert.equal(py, agotWallet().address); console.log("python: igual");
} catch (e) { if (e.code === "ERR_ASSERTION") throw e; console.log("python: eth_account no disponible, se omite"); }

const notes = []; const diag = async (m) => notes.push(m);
const store = { m: {}, async get(k) { return this.m[k]; }, async set(k, v) { this.m[k] = v; } };
const lf = Object.create(LiveFund.prototype);
Object.assign(lf, { diag, store, busy: false, x: { wallet: { address: "0x000000000000000000000000000000000000dEaD" } }, s: { runs: {} } });
assert.equal(lf.liveDest("agotamiento"), agotWallet().address);
assert.equal(lf.checkDest({ tag: "agot-deposito", dest: agotWallet().address }), null);
assert.match(lf.checkDest({ tag: "agot-deposito", dest: todasWallet("long").address }), /no es la cuenta derivada del live de Agotamiento/);
let called = null;
lf.relay = async (usd, dest, tag) => { called = { usd, dest, tag }; return { out: usd * 0.99, hashes: ["0xab"] }; };
const r = await lf.depositToLive("agotamiento", 50);
assert.equal(r.ok, true); assert.equal(called.dest, agotWallet().address); assert.match(called.tag, /agotamiento/);

// NeutralLp2: "agotamiento" es un live (ruta barata con su cuenta derivada)
const n = Object.create(NeutralLp2.prototype);
Object.assign(n, { diag, store, cfg: { compoundCooldownMin: 10, addOwedMaxUsd: 100 }, s: {}, save: async () => {}, note: async (m) => notes.push(m) });
let cheap = null;
n.cheap = { deposit: async (who, dest, usd) => { cheap = { who, dest, usd }; return { ok: true, usd }; } };
n._lives = () => lf;
assert.equal(await n.addToPeer(50, 60, "agotamiento"), true);
assert.deepEqual(cheap, { who: "agotamiento", dest: agotWallet().address, usd: 50 });
assert.equal(n.s.routedUsdL_agotamiento, 50);
assert.match(notes.at(-1), /depósito del día → agotamiento: \$50\.00 \(NLP_ADD_TO=agotamiento\)/);
console.log("ok test_deposit_agot");
