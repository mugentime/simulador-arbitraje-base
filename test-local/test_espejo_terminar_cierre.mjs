// Terminar el cierre a medias de la espejo (Jose, 20 dic 2026: "Retira todo de espejo").
import assert from "node:assert/strict";
process.env.NLP2_ADD_USD = "50"; process.env.NLP_ADD_TO = "todas"; process.env.NLP2_FINISH_CLOSE = "t1";
const { NeutralLp2 } = await import("../server/neutrallp2.mjs");
const { NLP } = await import("../server/neutrallp.mjs");
const notes = [];
const ME = "0x0000000000000000000000000000000000000001", MGR = "0x0000000000000000000000000000000000000002";
const m = new NeutralLp2({ executor: { mode: "live", wallet: { address: ME } }, provider: null, store: null, diag: async (t) => notes.push(t) });
m.s = { runs: { "close:espejo-cierre-1219b": { tries: 3 } }, tokenId: "6964044", closed: false, events: [], manager: MGR };
m.cfg.close = "espejo-cierre-1219b";
// cadena simulada: deuda cbBTC residual, el contrato tiene USDC y algo de WETH; XLend 10 % del colateral
const A = { usdc: NLP.USDC, weth: NLP.WETH, cbbtc: NLP.CBBTC };
const bal = { mgr: { usdc: 500_000_000n, weth: 10n ** 16n, cbbtc: 0n }, me: { usdc: 48_750_000n, weth: 0n, cbbtc: 0n }, d0: 2n * 10n ** 16n, d1: 300_000n, a: 100_000_000n };
const key = (addr) => Object.entries(A).find(([, v]) => v.toLowerCase() === addr.toLowerCase())?.[0];
m.c = (addr) => ({
  loanInfo: async () => { throw new Error("not in vault"); },
  balanceOf: async (who) => {
    const k = key(addr);
    if (k) return (who === ME ? bal.me : bal.mgr)[k];
    if (addr === "0xe99Ec9b8EA5322D8B5BDC66dad3D2294dC61b740") return bal.d0;
    if (addr === "0x2AF3a2518d0a33907b0647E0654b75939dCA4D8A") return bal.d1;
    if (addr === "0xf17182f6f28Ded63B77A2Bb774c58aDe44612bE4") return bal.a;
    throw new Error("addr " + addr);
  },
});
m.prices = async () => ({ eth: 1500, btc: 46000 });
m.save = async () => {};
const sent = [];
m.mgr = (fn, args) => ({ fn, args });
m.send = async (step, tx) => {
  sent.push(tx.fn);
  const { fn, args } = tx;
  if (fn === "xlendRepayLeftovers") { const x = bal.mgr.weth < bal.d0 ? bal.mgr.weth : bal.d0; bal.mgr.weth -= x; bal.d0 -= x; }
  if (fn === "xlendSupply") { bal.a += bal.mgr.usdc; bal.mgr.usdc = 0n; }
  if (fn === "trimDebt") { if (bal.a < args[1]) throw new Error("35"); bal.a -= args[1]; if (args[0] === NLP.WETH) bal.d0 = 0n; else bal.d1 = 0n; }
  if (fn === "xlendWithdraw") { assert.equal(bal.d0 + bal.d1, 0n); bal.mgr.usdc += bal.a; bal.a = 0n; }
  if (fn === "sweep") { const k = key(args[0]); bal.me[k] += bal.mgr[k]; bal.mgr[k] = 0n; }
};
await m.finishClose("t1");
assert.deepEqual(sent, ["xlendRepayLeftovers", "xlendSupply", "trimDebt", "trimDebt", "xlendWithdraw", "sweep"], sent.join(","));
assert.equal(m.s.closed, true); assert.equal(m.s.runs["finish:t1"].done, true); assert.equal(m.s.runs["close:espejo-cierre-1219b"].done, true);
assert.ok(m.s.closeReturned > 400 && m.s.closeReturned < 600, String(m.s.closeReturned));
assert.ok(notes.some((n) => /cerrada · devolvió/.test(n)), notes.join("\n"));
// con deuda en Revert no toca nada
const m2 = new NeutralLp2({ executor: { mode: "live", wallet: { address: ME } }, provider: null, store: null, diag: async (t) => notes.push(t) });
m2.s = { runs: {}, tokenId: "1", closed: false, events: [], manager: MGR }; m2.save = async () => {};
m2.c = () => ({ loanInfo: async () => ({ debt: 5_000_000n }) }); const s2 = []; m2.send = async (x) => s2.push(x);
await m2.finishClose("t1"); assert.equal(s2.length, 0); assert.equal(m2.s.closed, false); assert.ok(/sigue con deuda en Revert/.test(notes.at(-1)));
console.log("ok test_espejo_terminar_cierre");
