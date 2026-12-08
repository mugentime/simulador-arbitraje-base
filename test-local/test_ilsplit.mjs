import assert from "node:assert/strict";
import { ethers } from "ethers";
import { blockAtTime, newIl, applyIlEvent, openIl, scanIl, stepIl, missingCloses, trackInterest, ilText, IL_TOPICS } from "../server/ilsplit.mjs";
import { NLP } from "../server/neutrallp.mjs";
import { rangeTicks, amountsFor } from "../server/revertloan.mjs";
const near = (a, b, t = 1e-6) => assert.ok(Math.abs(a - b) <= t * Math.max(1, Math.abs(b)), `${a} ≉ ${b}`);

// LP WETH/cbBTC ±2.5 %: se mete L a p0; el precio se mueve a p1 dentro del rango
const btc = 47000, eth0 = 1450, px0 = eth0 / btc / 1e10, sq0 = Math.sqrt(px0), tick0 = Math.round(Math.log(px0) / Math.log(1.0001));
const { lower, upper } = rangeTicks(tick0, 2.5, 10), L = 1e15;
const h = amountsFor(L, sq0, lower, upper);
const eth1 = eth0 * 1.02, px1 = eth1 / btc / 1e10, sq1 = Math.sqrt(px1), am1 = amountsFor(L, sq1, lower, upper);
const V = (am, eth) => am.a0 / 1e18 * eth + am.a1 / 1e8 * btc;
const classic = V(am1, eth1) - V(h, eth1); // valor del LP − valor de haber guardado lo que se metió
assert.ok(classic < 0, "subir ETH contra BTC dentro del rango da pérdida impermanente");

const st = newIl(100);
applyIlEvent(st, { id: "7", kind: "inc", liq: L, a0: h.a0, a1: h.a1, block: 100 });
st.ready = true;
near(openIl(st, "7", am1, { eth: eth1, btc }, L), classic, 1e-9);
assert.equal(openIl(st, "7", am1, { eth: eth1, btc }, L * 1.5), null, "si la liquidez no coincide (falta leer un evento), no se adivina");
assert.equal(openIl(st, "8", am1, { eth: eth1, btc }), null);
// si el precio regresa, la abierta vuelve a ≈ 0 (es impermanente)
near(openIl(st, "7", h, { eth: eth0, btc }, L), 0, 1e-9);

// re-apalancamiento a p1: más liquidez en la misma NFT; lo nuevo entra sin pérdida
const add = amountsFor(L / 2, sq1, lower, upper);
applyIlEvent(st, { id: "7", kind: "inc", liq: L / 2, a0: add.a0, a1: add.a1, block: 110 });
const am1b = amountsFor(1.5 * L, sq1, lower, upper);
near(openIl(st, "7", am1b, { eth: eth1, btc }, 1.5 * L), classic, 1e-9);

// retiro parcial (desapalanca 1/3): fija 1/3 de la pérdida abierta
const part = amountsFor(L / 2, sq1, lower, upper);
const fixedPart = applyIlEvent(st, { id: "7", kind: "dec", liq: L / 2, a0: part.a0, a1: part.a1, block: 120 }, { eth: eth1, btc });
near(fixedPart, classic / 3, 1e-9);
near(openIl(st, "7", am1, { eth: eth1, btc }, L), classic * 2 / 3, 1e-9);

// re-centrado: se cierra la NFT a p1 → toda la pérdida queda fija, aunque el precio regrese
applyIlEvent(st, { id: "7", kind: "dec", liq: L, a0: am1.a0, a1: am1.a1, block: 130 }, { eth: eth1, btc });
near(st.fixed, classic, 1e-9); assert.equal(st.closes, 1); assert.equal(st.nfts["7"], undefined);
// retiro de una NFT nunca vista: no se inventa
applyIlEvent(st, { id: "5", kind: "dec", liq: 10, a0: 1, a1: 1, block: 131 }, { eth: eth1, btc });
assert.equal(st.unknown, 1); near(st.fixed, classic, 1e-9);

// texto: precio = pérdida impermanente + lo demás (suma exacta)
st.nfts["9"] = { L, h0: am1.a0, h1: am1.a1 };
const t = ilText(st, -10, -1.25);
assert.ok(t.includes(`pérdida impermanente −$${Math.abs(classic - 1.25).toFixed(2)}`), t);
const rest = -10 - (classic - 1.25);
assert.ok(t.includes(`lo demás ${rest < 0 ? "−" : "+"}$${Math.abs(rest).toFixed(2)}`), t);
assert.ok(ilText({ ...st, ready: false }, -10, null).includes("calculando"));

// intereses: solo entre lecturas sin transacciones
const it = newIl(1), parts = (d0, rDebt, aU) => ({ d0: [d0, eth0 / 1e18, -1], rDebt: [rDebt, 1, -1], aU: [aU, 1, 1] });
trackInterest(it, { t: 1, actions: 5, id: "9", parts: parts(1e18, 100, 50) });
trackInterest(it, { t: 2, actions: 5, id: "9", parts: parts(1e18 + 1e13, 100.001, 50.0005) }); // deuda WETH +0.00001 ETH, Revert +$0.001, colateral +$0.0005
near(it.interest, -(1e13 / 1e18 * eth0) - 0.001 + 0.0005, 1e-9);
trackInterest(it, { t: 3, actions: 6, id: "9", parts: parts(2e18, 150, 0) }); // hubo transacción: no cuenta
near(it.interest, -(1e13 / 1e18 * eth0) - 0.001 + 0.0005, 1e-9);

// scanIl con un RPC simulado: eventos reales codificados, precio del bloque por slot0, tramo que se achica si el RPC lo rechaza
const EV = new ethers.Interface([
  "event IncreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
  "event DecreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
]);
const S0 = new ethers.Interface(["function slot0() view returns (uint160 sqrtPriceX96,int24 tick,uint16,uint16,uint16,uint8,bool)"]);
const mk = (name, id, liq, a0, a1, block, index) => { const e = EV.encodeEventLog(name, [id, BigInt(liq), BigInt(Math.floor(a0)), BigInt(Math.floor(a1))]); return { ...e, address: NLP.NPM, blockNumber: block, index }; };
const logs = [mk("IncreaseLiquidity", 11, L, h.a0, h.a1, 1000, 3), mk("IncreaseLiquidity", 99, L, h.a0, h.a1, 1001, 1), mk("DecreaseLiquidity", 11, L, am1.a0, am1.a1, 5000, 7), mk("IncreaseLiquidity", 12, L, am1.a0, am1.a1, 5000, 9)];
const sqrtX96 = (x) => BigInt(Math.round(Math.sqrt(x) * 2 ** 96));
let calls = 0;
const mock = {
  async getLogs(f) {
    calls++;
    if (f.toBlock - f.fromBlock + 1 > 2000) throw new Error("block range too large");
    const ids = f.topics[1];
    assert.deepEqual(f.topics[0], IL_TOPICS);
    return logs.filter((l) => l.blockNumber >= f.fromBlock && l.blockNumber <= f.toBlock && ids.includes(l.topics[1]));
  },
  async call(tx) {
    assert.equal(tx.blockTag, 5000);
    const x = tx.to === NLP.ETHUSD_POOL ? eth1 / 1e12 : px1; // WETH/USDC: precio crudo = eth / 1e12
    return S0.encodeFunctionResult("slot0", [sqrtX96(x), 0, 0, 0, 0, 0, true]);
  },
};
const s2 = newIl(900);
const done = await scanIl(s2, { providers: [mock], ids: ["11", "12"], toBlock: 6000, maxChunk: 50_000, budgetMs: 60_000 });
assert.ok(done && s2.scanned === 6000, `scanned ${s2.scanned}`);
assert.ok(calls > 3, "achicó el tramo tras el rechazo");
near(s2.fixed, classic, 1e-6); assert.equal(s2.closes, 1); assert.ok(!s2.nfts["99"], "la NFT de otra posición no se lee");
s2.ready = true;
near(openIl(s2, "12", am1, { eth: eth1, btc }, L), 0, 1e-4); // redondeo de las cantidades enteras del evento

// RPC que devuelve una lista VACÍA (sin error) cuando el rango pasa de 3000 bloques: la primera lectura pierde el cierre de
// #11; la verificación lo detecta, vuelve a leer con tramos chicos y queda completa
const silent = { ...mock, async getLogs(f) { if (f.toBlock - f.fromBlock + 1 > 3000) return []; return mock.getLogs(f); }, async getBlockNumber() { return 6000; } };
const s3 = newIl(900); s3.chunk = 50_000;
for (let i = 0; i < 20 && !(s3.ready); i++) await stepIl(s3, silent, ["11", "12"], ["11"]);
assert.ok(s3.ready && !s3.incomplete, JSON.stringify({ ready: s3.ready, inc: s3.incomplete, tries: s3.tries }));
assert.ok(s3.tries >= 1, "hubo que volver a leer"); near(s3.fixed, classic, 1e-6);
assert.deepEqual(missingCloses(s3, ["11"]), []);
// si nunca aparece el cierre: tras 3 lecturas queda "sin dato", sin número
const never = { ...mock, async getLogs(f) { return (await mock.getLogs(f)).filter((l) => l.topics[0] !== IL_TOPICS[1]); }, async getBlockNumber() { return 6000; } };
const s4 = newIl(900);
for (let i = 0; i < 40 && !s4.ready; i++) await stepIl(s4, never, ["11", "12"], ["11"]);
assert.ok(s4.ready && s4.incomplete?.includes("11")); assert.equal(openIl(s4, "12", am1, { eth: eth1, btc }, L), null);
assert.ok(ilText(s4, -10, null).includes("sin dato"));

// bloque por fecha con bloques de 0.2 s (Base hoy): debe dar el último bloque antes de la fecha pedida
const chain = { async getBlock(b) { const n = b === "latest" ? 10_000_000 : b; return { number: n, timestamp: 1_700_000_000 + Math.floor(n / 5) }; } };
const want = 1_700_000_000 + 1_500_000; // bloque 7.5 M
const got = await blockAtTime(chain, want * 1000, 0);
assert.ok(got < 7_500_000 && got >= 7_499_990, `bloque ${got}`);
console.log("test_ilsplit OK · pérdida impermanente de +2 % ETH/BTC a ±2.5 %:", classic.toFixed(4), "USD por", V(h, eth0).toFixed(2), "USD de LP");
