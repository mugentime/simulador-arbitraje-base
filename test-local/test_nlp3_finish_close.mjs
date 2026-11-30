// Cierre a medias de la arcadia (2026-11-30): el LP estaba al borde del rango, su WETH no alcanzó para la deuda WETH de XLend y
// sacar de una vez el USDC para comprar el resto rompía la salud (error 35 de Aave). finishClose repaga por partes sin bajar de 1.03.
import assert from "node:assert/strict";
import fs from "node:fs";
import { ethers } from "ethers";
import { NLP } from "../server/neutrallp.mjs";
import { NLP3, NeutralLp3 } from "../server/neutrallp3.mjs";
const M = new ethers.Interface(JSON.parse(fs.readFileSync(new URL("../server/artifacts/NeutralLpManagerV3.json", import.meta.url))).abi);
const me = "0x000000000000000000000000000000000000dEaD", mgr = "0x00000000000000000000000000000000000000a3", eth = 1620, btc = 57950;
const st = { U: 50.01, d: 38.2, mgrBtc: 38 / btc, mgrUsdc: 0, mgrWeth: 0, wUsdc: 0.55, wBtc: 0 }; let minHf = Infinity;
const a = new NeutralLp3({ executor: { mode: "live", wallet: { address: me } }, provider: null, store: null, diag: async () => {} });
a.s = { runs: { "close:t": { tries: 3 } }, tokenId: "333", events: [], actions: 0, manager: mgr, account: "0x00000000000000000000000000000000000000ac", history: [] };
const notes = [], steps = []; a.note = async (m) => { notes.push(m); }; a.save = async () => {}; a.prices = async () => ({ eth, btc });
const B = (x, dec) => BigInt(Math.round(x * 10 ** dec));
a.c = (addr) => ({ allowance: async () => 0n, balanceOf: async (w) => addr === NLP3.DEBT_WETH ? B(st.d / eth, 18) : addr === NLP3.A_USDC ? B(st.U, 6) : addr === NLP3.A_CBBTC ? 0n : addr === NLP.USDC ? B(w === mgr ? st.mgrUsdc : st.wUsdc, 6) : addr === NLP.CBBTC ? B(w === mgr ? st.mgrBtc : st.wBtc, 8) : addr === NLP.WETH ? B(w === mgr ? st.mgrWeth : 0, 18) : 0n });
a.send = async (step, tx) => {
  steps.push(step);
  if (tx.to === mgr) {
    const p = M.parseTransaction({ data: tx.data });
    if (p.name === "trimDebt") { const u = Number(p.args[1]) / 1e6; const hf = (st.U - u) * 0.85 / st.d; minHf = Math.min(minHf, hf); if (hf < 1) throw new Error('execution reverted: "35"'); st.U -= u; const got = u * 0.999; const pay = Math.min(got, st.d); st.d -= pay; st.mgrWeth += (got - pay) / eth; if (st.d < 1e-9) st.d = 0; }
    else if (p.name === "xlendWithdraw") { st.mgrUsdc += st.U; st.U = 0; }
    else if (p.name === "sweep") { const t = p.args[0]; if (t === NLP.USDC) { st.wUsdc += st.mgrUsdc; st.mgrUsdc = 0; } else if (t === NLP.CBBTC) { st.wBtc += st.mgrBtc; st.mgrBtc = 0; } else st.mgrWeth = 0; }
  } else if (tx.to === NLP.ROUTER) { st.wUsdc += st.wBtc * btc * 0.998; st.wBtc = 0; }
  return { hash: "0x1", logs: [] };
};
await a.finishClose("t");
assert.equal(st.d, 0); assert.equal(st.U, 0); assert.ok(minHf >= 1.02, `salud mínima ${minHf}`);
assert.equal(a.s.tokenId, null); assert.equal(a.s.runs["close:t"].done, true);
assert.ok(steps.filter((s) => /compra WETH/.test(s)).length >= 3, "debe ir por partes");
assert.ok(steps.some((s) => /cbBTC sobrante de la wallet → USDC/.test(s)));
assert.ok(st.wUsdc > 49 && st.wUsdc < 51, `USDC final ${st.wUsdc}`);
assert.ok(notes.some((m) => /^cerrada · USDC devuelto/.test(m)), notes.join("\n"));
console.log("ok test_nlp3_finish_close", { pasos: steps.length, saludMinima: +minHf.toFixed(3), usdcFinal: +st.wUsdc.toFixed(2) });
