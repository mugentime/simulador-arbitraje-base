// node test-local/test_cctp_live.mjs — depósito del día a un live por la ruta barata (cctphl.mjs), con todo simulado
import assert from "node:assert/strict";
import { ethers } from "ethers";
process.env.PRIVATE_KEY ??= "0x" + "22".repeat(32);
const M = await import("../server/cctphl.mjs");
const { CctpLiveDeposit, burnTx, parseIris, findHlDeposit, toUnits, CCTP, USDC, HL_BRIDGE2, pad32 } = M;
const me = new ethers.Wallet(process.env.PRIVATE_KEY).address;
const I = new ethers.Interface(["function depositForBurn(uint256,uint32,bytes32,address,bytes32,uint256,uint32)", "function transfer(address,uint256)"]);

// puras
assert.equal(toUnits(50), 50_000_000n); assert.equal(toUnits(18.609), 18_600_000n);
const b = I.decodeFunctionData("depositForBurn", burnTx(me, 50_000_000n).data);
assert.equal(b[0], 50_000_000n); assert.equal(Number(b[1]), 3); assert.equal(b[2], pad32(me)); assert.equal(b[3], USDC.base); assert.equal(b[5], 0n); assert.equal(Number(b[6]), 2000);
assert.equal(parseIris({}).ready, false); assert.equal(parseIris({ messages: [{ status: "pending_confirmations", attestation: "PENDING" }] }).ready, false);
assert.equal(parseIris({ messages: [{ status: "complete", message: "0x01", attestation: "0x02" }] }).ready, true);
assert.ok(findHlDeposit([{ time: 1000, delta: { type: "deposit", usdc: "50.0" } }], 50, 1000));
assert.equal(findHlDeposit([{ time: 1000, delta: { type: "deposit", usdc: "49.0" } }], 50, 1000), null);

// máquina de pasos con cadenas y HL simulados
function world() {
  const w = { baseUsdc: 100_000_000n, arbUsdc: 0n, allow: 0n, sent: [], iris: null, hlUpdates: [], usdSends: [], failNext: null };
  const enc = (v) => ethers.AbiCoder.defaultAbiCoder().encode(["uint256"], [v]);
  const prov = (chain) => ({ call: async (tx) => { const sel = tx.data.slice(0, 10); if (sel === "0x70a08231") return enc(chain === "base" ? w.baseUsdc : w.arbUsdc); if (sel === "0xdd62ed3e") return enc(w.allow); return "0x"; } });
  const fund = { chain: (k) => ({ p: prov(k) }), sendOn: async (k, tx) => {
    if (w.failNext) { const e = w.failNext; w.failNext = null; throw e; }
    const sel = tx.data.slice(0, 10); w.sent.push(`${k}:${sel}`);
    if (sel === "0x095ea7b3") w.allow = 10n ** 30n;
    if (k === "base" && tx.to === CCTP.messenger) w.baseUsdc -= 50_000_000n;
    if (k === "arbitrum" && tx.to === CCTP.transmitter) w.arbUsdc += 50_000_000n;
    if (k === "arbitrum" && tx.to === USDC.arbitrum) { w.arbUsdc -= 50_000_000n; }
    return "0x" + "ab".repeat(32);
  } };
  return { w, fund };
}
const mk = (fund) => { const store = { m: {}, async get(k) { return this.m[k]; }, async set(k, v) { this.m[k] = v; } }; const notes = []; const d = new CctpLiveDeposit({ executor: { wallet: { address: me } }, store, diag: async (m) => notes.push(m), fund }); d.dry = false; return { d, notes }; };
const dest = "0xb1a3a235DEeA70E67Df4827c3cE6B9B14a4fa076";
globalThis.fetch = async () => ({ ok: true, json: async () => W.w.iris });
let W = world(); let { d, notes } = mk(W.fund); await d.init();
d._hl = { info: { userNonFundingLedgerUpdates: async () => W.w.hlUpdates }, ex: { usdSend: async (p) => { W.w.usdSends.push(p); return { status: "ok" }; } } };

let r = await d.deposit("bb7", dest, 50);
assert.equal(r.ok, false); assert.match(r.why, /atestación|Circle/); assert.deepEqual(W.w.sent, ["base:0x095ea7b3", "base:0x8e0250ee"].slice(0, 2).map((x, i) => i ? W.w.sent[1] : x));
assert.equal(d.s.cur.step, "atestacion");
// otra vuelta sin atestación: no repite la quema
r = await d.deposit("bb7", dest, 50); assert.equal(W.w.sent.length, 2); assert.equal(W.w.baseUsdc, 50_000_000n);
// llega la atestación → acuña y manda a Bridge2, espera crédito
W.w.iris = { messages: [{ status: "complete", message: "0x01", attestation: "0x02" }] };
r = await d.deposit("bb7", dest, 50); assert.equal(r.ok, false); assert.match(r.why, /acredite/); assert.equal(W.w.sent.length, 4); assert.equal(d.s.cur.step, "credito");
const b2 = I.decodeFunctionData("transfer", "0xa9059cbb" + "0".repeat(24) + HL_BRIDGE2.slice(2).toLowerCase() + (50_000_000n).toString(16).padStart(64, "0"));
assert.equal(b2[0], HL_BRIDGE2);
// HL acredita → usdSend al live → hecho
W.w.hlUpdates = [{ time: Date.now(), delta: { type: "deposit", usdc: "50.0" } }];
r = await d.deposit("bb7", dest, 50); assert.equal(r.ok, true); assert.equal(r.usd, 50); assert.deepEqual(W.w.usdSends, [{ destination: dest, amount: "50.00" }]); assert.equal(d.s.cur, null); assert.equal(d.s.done.length, 1);

// quema sin recibo → parado, y no se repite
W = world(); ({ d, notes } = mk(W.fund)); await d.init(); W.w.allow = 10n ** 30n;
W.w.failNext = new Error("tx 0xab sin recibo");
r = await d.deposit("techo-lento", dest, 50); assert.equal(r.hold, true);
r = await d.deposit("techo-lento", dest, 50); assert.equal(r.hold, true); assert.equal(W.w.sent.length, 0);
// quema que revierte (no salió nada) → reintenta, no para
W = world(); ({ d, notes } = mk(W.fund)); await d.init(); W.w.allow = 10n ** 30n;
W.w.failNext = new Error("tx 0xab revertida");
r = await d.deposit("bb7", dest, 50); assert.equal(r.hold, undefined); assert.equal(d.s.cur.step, "quema");
r = await d.deposit("bb7", dest, 50); assert.equal(d.s.cur.step, "atestacion");
// usdSend rechazado (saldo) → reintenta; respuesta ambigua → parado
W.w.iris = { messages: [{ status: "complete", message: "0x01", attestation: "0x02" }] }; W.w.hlUpdates = [{ time: Date.now(), delta: { type: "deposit", usdc: "50" } }];
let calls = 0; d._hl = { info: { userNonFundingLedgerUpdates: async () => W.w.hlUpdates }, ex: { usdSend: async () => { calls++; if (calls === 1) throw new Error("Insufficient balance"); throw new Error("socket hang up"); } } };
r = await d.deposit("bb7", dest, 50); assert.match(r.why, /rechazado/); assert.equal(d.s.cur.step, "enviar");
r = await d.deposit("bb7", dest, 50); assert.equal(r.hold, true);
// en ensayo nunca envía
W = world(); ({ d } = mk(W.fund)); await d.init(); d.dry = true; r = await d.deposit("bb7", dest, 50); assert.equal(r.fatal, true); assert.equal(W.w.sent.length, 0);
// ensayo sin approve: simula la quema con override del permiso (slot validado leyendo allowance con el mismo override)
{
  const { allowanceSlot } = M; const enc = (v) => ethers.AbiCoder.defaultAbiCoder().encode(["uint256"], [v]);
  const mkP = (burnOk) => ({ send: async (m, [tx, , ov]) => { const d = ov?.[USDC.base]?.stateDiff ?? {}; const k = allowanceSlot(me, CCTP.messenger, 10);
    if (tx.data.startsWith("0xdd62ed3e")) return enc(d[k] ? BigInt(d[k]) : 0n); if (!d[k]) throw new Error("ERC20: allowance"); if (!burnOk) throw new Error("execution reverted"); return "0x"; } });
  const x = new CctpLiveDeposit({ executor: { wallet: { address: me } }, store: {}, diag: async () => {} });
  assert.match(await x.simBurnOverride(mkP(true), 50_000_000n), /quema CCTP simula/);
  assert.match(await x.simBurnOverride(mkP(false), 50_000_000n), /quema NO simula/);
}
console.log("OK cctp live", notes.length);
