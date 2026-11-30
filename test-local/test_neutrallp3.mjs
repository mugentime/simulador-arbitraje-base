// lp-neutral3 (espejo Arcadia): tamaño, neutralidad, traspasos de cbBTC y cambio neutral del re-centrado.
// Los números de referencia salen de la simulación de punta a punta contra el estado real de Base (eth_simulateV1, 29 nov 03:58 UTC):
// C $1000 → LP $2640.13 (2.64 veces, WETH 49.4 %), deuda WETH $1303.82, cbBTC a XLend $722.99, deuda cbBTC $2059.30,
// salud Arcadia 1.205 (abrir 1.067), XLend 1.090, neto ETH/BTC $0.00.
import assert from "node:assert/strict";
import fs from "node:fs";
import { ethers } from "ethers";
import { token0Share } from "../server/neutrallp.mjs";
import { NLP3, NeutralLp3, sizing3, netExposure3, xlendToArcadiaSat, arcadiaToXlendSat, neutralSwap } from "../server/neutrallp3.mjs";
import { rangeTicks, amountsFor } from "../server/revertloan.mjs";
const near = (a, b, t = 1e-6) => assert.ok(Math.abs(a - b) <= t * Math.max(1, Math.abs(b)), `${a} ≉ ${b}`);

// 1) tamaño: reproduce la simulación real (w0 = 0.494)
const z = sizing3(1000, 0.494, 0.78, 1.09);
near(z.V, 2640.13, 2e-3); near(z.W, 1303.82, 2e-3); near(z.E, 722.99, 3e-3); near(z.D, 2059.30, 2e-3);
near(z.W, 0.494 * z.V); near(z.D, (1 - 0.494) * z.V + z.E); // pata BTC: deuda = cbBTC del LP + E
// salud de XLend al abrir = (0.85·C + 0.79·E) / W = 1.09
near((NLP3.LT_USDC * 1000 + NLP3.LT_BTC * z.E) / z.W, 1.09, 1e-9);
// Arcadia al abrir: liquidación 0.9408 / 0.78 = 1.206; para pedir 0.833 / 0.78 = 1.068 (la simulación dio 1.205 / 1.067)
near(NLP3.ARC_LF / 0.78, 1.206, 1e-3); near(NLP3.ARC_CF / 0.78, 1.068, 1e-3);
assert.ok(z.lev > 2.5 && z.lev < 2.8, `apalancamiento ${z.lev}`);
// más palanca con k más alto; imposible si k no cubre el cbBTC del LP
assert.ok(sizing3(1000, 0.5, 0.8).V > sizing3(1000, 0.5, 0.75).V);
assert.throws(() => sizing3(1000, 0.5, 0.45));
// lineal en el capital (los depósitos usan la misma fórmula)
near(sizing3(50, 0.494).V, z.V / 20, 1e-9);

// 2) neutralidad con el LP real del rango ±2 %
const eth = 1642.43, btc = 59249, px = eth / btc / 1e10, sqrtP = Math.sqrt(px), tick = Math.round(Math.log(px) / Math.log(1.0001));
const { lower, upper } = rangeTicks(tick, 2, 10);
const w0 = token0Share(sqrtP, lower, upper); assert.ok(w0 > 0.45 && w0 < 0.55, `w0 ${w0}`);
const s = sizing3(1000, w0);
const L = (s.W / eth * 1e18) / amountsFor(1, sqrtP, lower, upper).a0, am = amountsFor(L, sqrtP, lower, upper);
const dW = s.W / eth * 1e18, aB = s.E / btc * 1e8, debt = s.D / btc * 1e8;
const n = netExposure3({ a0: am.a0, a1: am.a1, dW, aB, debt, eth, btc });
assert.ok(Math.abs(n.eth) < 0.5 && Math.abs(n.btc) < 2, JSON.stringify(n));

// 3) traspasos: Arcadia débil (ETH/BTC bajó: el LP vale menos en cbBTC)
const arcUsed = 3_475_670 + 1000, arcLiq = 1.10 * arcUsed, arcColl = arcLiq * NLP3.ARC_CF / NLP3.ARC_LF;
const xDebt = 1303.82, xCollLt = 1.09 * xDebt; // XLend en su objetivo
const a = xlendToArcadiaSat({ arcLiq, arcUsed, xCollLt, xDebt, btc }, 1.18, 1.06);
assert.ok(a > 0);
const roomSat = (xCollLt - 1.06 * xDebt) / NLP3.LT_BTC / btc * 1e8; // lo que XLend deja sacar
assert.ok(Math.abs(a - Math.min(arcUsed - arcLiq / 1.18, roomSat)) <= 1, "redondeo a sat");
assert.ok(arcLiq / (arcUsed - a) <= 1.18 + 1e-6);
assert.ok((xCollLt - a / 1e8 * btc * NLP3.LT_BTC) / xDebt >= 1.06 - 1e-9, "XLend no baja de su piso");
// XLend débil (cripto subió: la deuda WETH creció)
const xd2 = xDebt * 1.05, b2 = arcadiaToXlendSat({ arcColl: 1.067 * arcUsed, arcUsed, xCollLt, xDebt: xd2, btc }, 1.09, 1.02);
assert.ok(b2 > 0);
near((xCollLt + b2 / 1e8 * btc * NLP3.LT_BTC) / xd2, 1.09, 1e-5);
assert.ok(1.067 * arcUsed / (arcUsed + b2) >= 1.02, "Arcadia no baja de su piso");
// sin margen: no mueve nada
assert.equal(arcadiaToXlendSat({ arcColl: arcUsed, arcUsed, xCollLt, xDebt: xd2, btc }, 1.09, 1.02), 0);

// 4) cambio neutral del re-centrado: el WETH queda igual a la deuda WETH
const pxr = 1 / 59249 * 1642.43 * 1e-10 * 1e18 / 1e8 * 1e8; // cbBTC crudo por WETH crudo
const sw1 = neutralSwap({ x0: 1.2e18, dW: 0.8e18, px: pxr });
assert.equal(sw1.sellToken0, true); near(Number(sw1.amountIn), 0.4e18 * 0.999, 1e-9);
const sw2 = neutralSwap({ x0: 0.3e18, dW: 0.8e18, px: pxr });
assert.equal(sw2.sellToken0, false); near(Number(sw2.amountIn), 0.5e18 * pxr * 1.001, 1e-6);
assert.ok(Number(sw2.minOut) < 0.5e18 * 1.001 && Number(sw2.minOut) > 0.49e18);

// 5) artefacto: el ABI tiene lo que usa el módulo y el constructor pide 14 argumentos (dueño … salt, versión de la cuenta de Arcadia)
const ART = JSON.parse(fs.readFileSync(new URL("../server/artifacts/NeutralLpManagerV3.json", import.meta.url)));
const M = new ethers.Interface(ART.abi);
for (const f of ["rebuild", "arcadiaToXlend", "xlendToArcadia", "trimDebt", "xlendWithdraw", "sweep", "tokenId", "account", "removeTo"]) assert.ok(M.getFunction(f), f);
assert.equal(M.deploy.inputs.length, 14);
assert.equal(ART.version, "nlm-v3.0");

// 6) sin NLP3_OPEN no hace nada (ni despliega)
const st = new Map(), store = { get: async (k) => st.get(k), set: async (k, v) => st.set(k, v) };
const nl = new NeutralLp3({ executor: { mode: "live", wallet: { address: "0x0000000000000000000000000000000000000001" } }, provider: {}, store, diag: async () => {} });
await nl.init(); await nl.ensureManager();
assert.equal(nl.s.manager, undefined); assert.equal(nl.reserveUsd(), 0);
console.log("test_neutrallp3 ok", { V: z.V.toFixed(2), lev: z.lev.toFixed(2), a, b2 });
