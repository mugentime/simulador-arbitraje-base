// LP delta-neutral v3, "espejo Arcadia" (Jose, 2026-11-29): misma posición que la espejo (Uniswap v3 WETH/cbBTC 0.05 %, rango
// ±NLP3_RANGE_PCT, neutral en ETH y BTC) con más apalancamiento: el LP es colateral en Arcadia (cuenta de margen con acreedor =
// alberca cbBTC, factor 83.3 % contra 73.6 % de Revert) y la cobertura de ETH sigue en XLend.
//   Pata BTC: deuda cbBTC en Arcadia = cbBTC del LP + cbBTC extra E que va de colateral a XLend.
//   Pata ETH: deuda WETH en XLend contra colateral USDC (capital) + cbBTC (E).
//   Tamaño (C = capital): V = LT_USDC·C / (hx·w0 − LT_BTC·(k − (1 − w0))), deuda WETH = w0·V, E = (k − (1 − w0))·V,
//   deuda cbBTC = k·V. k = NLP3_K (deuda Arcadia / valor del LP, 0.78), hx = NLP3_XLEND_TARGET (salud XLend al abrir, 1.09).
//   Con k = 0.78 y hx = 1.09 el LP es ≈ 2.6 veces el capital (la espejo de Revert: ≈ 1.74).
// Contrato NeutralLpManagerV3 (contracts/src/NeutralLpManagerV3.sol). Estado en la clave "nlp3". Nada corre sin NLP3_OPEN.
//   Monitor cada NLP3_EVERY_S (60 s):
//     · salud Arcadia (valor de liquidación / margen usado) < disparador → saca cbBTC de XLend y repaga Arcadia;
//     · salud XLend < disparador → pide cbBTC en Arcadia y lo pone de colateral en XLend;
//     · si el traspaso no alcanza y una salud < emergencia → desapalanca 25 % con flashloan;
//     · fuera de rango N minutos seguidos → re-centra (el cambio deja WETH = deuda WETH y cbBTC = deuda cbBTC − E: neutral).
//     · depósito periódico opcional (NLP3_ADD_USD cada NLP3_ADD_EVERY_H horas) del USDC de la wallet.
//   Cierre: NLP3_CLOSE=<etiqueta>. Cada transacción se simula con eth_call antes de enviarse.
import fs from "node:fs";
import { ethers } from "ethers";
import { rangeTicks, amountsFor, recenterDue, rangeWidthOff } from "./revertloan.mjs";
import { NLP, token0Share, recordCollected, trackCapital, avgCapital } from "./neutrallp.mjs";
import { newIl, stepIl, openIl, trackInterest, ilText, blockAtTime, IL_VERSION } from "./ilsplit.mjs";

const ART = JSON.parse(fs.readFileSync(new URL("./artifacts/NeutralLpManagerV3.json", import.meta.url)));

export const NLP3 = {
  FACTORY: "0xDa14Fdd72345c4d2511357214c5B89A919768e59", // Arcadia Factory (Base)
  LENDER: "0xa37E9b4369dc20940009030BfbC2088F09645e3B", // Arcadia LendingPool cbBTC (Base) · leído on-chain 2026-11-29
  XPOOL: "0x09b11746DFD1b5a8325e30943F8B3D5000922E03", // XLend (Aave v3)
  A_USDC: "0xf17182f6f28Ded63B77A2Bb774c58aDe44612bE4",
  A_CBBTC: "0xdf2730830c77780A11248945C342c002DB73A8Be",
  DEBT_WETH: "0xe99Ec9b8EA5322D8B5BDC66dad3D2294dC61b740",
  LT_USDC: 0.85, LT_BTC: 0.79, // umbrales de liquidación de XLend (on-chain 2026-11-29)
  ARC_CF: 0.833, ARC_LF: 0.9408, // factores de Arcadia para el LP WETH/cbBTC con acreedor cbBTC (on-chain 2026-11-29)
};

const I = new ethers.Interface([
  "function approve(address,uint256) returns (bool)",
  "function allowance(address,address) view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function positions(uint256) view returns (uint96,address,address token0,address token1,uint24 fee,int24 tickLower,int24 tickUpper,uint128 liquidity,uint256,uint256,uint128 tokensOwed0,uint128 tokensOwed1)",
  "function collect((uint256 tokenId,address recipient,uint128 amount0Max,uint128 amount1Max)) returns (uint256 amount0,uint256 amount1)",
  "function getUserAccountData(address) view returns (uint256 totalCollateralBase,uint256 totalDebtBase,uint256 availableBorrowsBase,uint256 currentLiquidationThreshold,uint256 ltv,uint256 healthFactor)",
  "function getOpenPosition(address) view returns (uint256)",
  "function getCollateralValue() view returns (uint256)",
  "function getUsedMargin() view returns (uint256)",
  "function getLiquidationValue() view returns (uint256)",
  "function slot0() view returns (uint160 sqrtPriceX96,int24 tick,uint16,uint16,uint16,uint8,bool)",
]);
const M = new ethers.Interface(ART.abi);
const MAX128 = (1n << 128n) - 1n;
const MAXU = ethers.MaxUint256;
const env = (k, d) => process.env[`NLP3_${k}`] ?? d;

/** Errores de contratos ajenos que no están en el ABI propio. 0xa9146eeb: la alberca de Arcadia ya no acepta la versión de la cuenta. */
const KNOWN_ERR = { "0xa9146eeb": "InvalidVersion() (la alberca de Arcadia ya no le presta a esta versión de cuenta)" };
/** Texto de un revert: decodifica los errores conocidos (propios y ajenos) en vez de "unknown custom error". */
const ERR_IFACE = new ethers.Interface([
  "error AccountUnhealthy()", "error NonZeroOpenPosition()", "error OpenPositionNonZero()", "error ExposureNotInLimits()", "error InvalidAmount()", "error ZeroAmount()", "error CoolDownPeriodNotPassed()", "error AccountInAuction()",
  "error HealthFactorLowerThanLiquidationThreshold()", "error NotEnoughAvailableUserBalance()", "error LtvValidationFailed()", "error CollateralCannotCoverNewBorrow()",
]);
function errText(e) {
  const data = e?.data ?? e?.info?.error?.data ?? e?.error?.data;
  if (typeof data === "string" && data.length >= 10) {
    const sel = data.slice(0, 10);
    if (KNOWN_ERR[sel]) return KNOWN_ERR[sel];
    for (const itf of [M, ERR_IFACE]) { try { const d = itf.parseError(data); if (d) return `${d.name}(${d.args.map(String).join(", ")})`; } catch {} }
    return `${(e.shortMessage || e.message || "").slice(0, 100)} · datos ${data.slice(0, 74)}`;
  }
  return (e?.shortMessage || e?.message || String(e)).slice(0, 160);
}

// ---------------------------------------------------------------- funciones puras (test-local/test_neutrallp3.mjs)
/** Tamaño de la apertura o de un depósito de C USD. w0 = parte del LP en WETH; k = deuda Arcadia / LP; hx = salud de XLend buscada. */
export function sizing3(C, w0, k = 0.78, hx = 1.09, ltU = NLP3.LT_USDC, ltB = NLP3.LT_BTC) {
  const den = hx * w0 - ltB * (k - (1 - w0));
  if (!(den > 0) || !(k > 1 - w0)) throw new Error(`tamaño imposible (k ${k}, w0 ${w0.toFixed(3)}, hx ${hx})`);
  const V = ltU * C / den;
  return { V, W: w0 * V, E: (k - (1 - w0)) * V, D: k * V, lev: V / C };
}
/** Depósito de C USD sobre el mismo NFT (Jose 2026-12-14: "esto es inaceptable, arréglalo a como de lugar"). sizing3 exige
 *  w0 > 1 − k: con el LP cargado a cbBTC (w0 < 0.22; los ensayos del 13 y 14 dic dieron w0 entre 0.000 y 0.066) el cbBTC
 *  del LP nuevo pasaba de k·V y el depósito era "tamaño imposible" aunque la posición estuviera en rango. Aquí:
 *    · mismo tramo que sizing3 (deuda Arcadia = k·V, XLend en hx sobre el tramo), pero E puede ser negativo: el cbBTC que
 *      falta para el LP sale del colateral cbBTC de XLend (withdrawBtc del contrato) en vez de pedirse de más a Arcadia;
 *    · E nunca saca más de `keep` × el cbBTC de XLend; si no alcanza, V baja hasta que XLend quede en hx con ese E;
 *    · Arcadia nunca queda bajo min(g, su salud actual) y, con w0 < 1 − k, el LP nuevo no pasa del de w0 = 1 − k (V se recorta);
 *    · si no cabe LP nuevo (w0 en un extremo o V < $1), el USDC entra igual a XLend como colateral (usdcOnly): el depósito
 *      nunca se pierde y sube la salud de XLend.
 *  El neto no cambia: el WETH del LP nuevo = deuda WETH nueva y todo el cbBTC del LP sale de Arcadia o del colateral de XLend.
 *  Montos en USD; arcLiq / arcUsed / lp en USD. { ok, V, W, E, dD, arcAfter, hxTranche, usdcOnly, why? }. */
export function depositPlan3(C, w0, { aBusd = 0, arcLiq, arcUsed, lp }, { k = 0.78, hx = 1.09, g = 1.18, ltU = NLP3.LT_USDC, ltB = NLP3.LT_BTC, keep = 0.9, minV = 1 } = {}) {
  if (!(C > 0)) return { ok: false, why: "sin capital" };
  const arcNow = arcUsed > 0 ? arcLiq / arcUsed : Infinity;
  const usdcOnly = (why) => ({ ok: true, usdcOnly: true, why, V: 0, W: 0, E: 0, dD: 0, lev: 0, arcAfter: arcNow, hxTranche: Infinity });
  if (!(w0 > 0.005 && w0 < 0.995)) return usdcOnly(`el LP está casi todo en un token (w0 ${Number(w0).toFixed(3)})`);
  const e = k - (1 - w0), Bmax = Math.max(0, keep * aBusd);
  const Eof = (v) => Math.max(-Bmax, e * v);
  const denA = hx * w0 - ltB * e;
  let V = denA > 0 ? ltU * C / denA : 20 * C;
  if (e * V < -Bmax) V = Math.max(0, (ltU * C - ltB * Bmax) / (hx * w0)); // el cbBTC de XLend no alcanza: tramo más chico
  // con w0 < 1 − k XLend permitiría mucho más: el LP nuevo no pasa del de w0 = 1 − k (≈ 3.5 × C; centrado ≈ 2.6 × C)
  if (e < 0) V = Math.min(V, ltU * C / (hx * (1 - k)));
  const gEff = Math.min(g, arcNow);
  const arcAfter = (v) => { const u = arcUsed + (1 - w0) * v + Eof(v); return u > 0 ? (arcLiq * (lp + v) / lp) / u : Infinity; };
  if (lp > 0 && arcAfter(V) < gEff) { let lo = 0, hi = V; for (let i = 0; i < 60; i++) { const m = (lo + hi) / 2; if (arcAfter(m) >= gEff) lo = m; else hi = m; } V = lo; }
  if (!(V >= minV)) return usdcOnly(`no cabe LP nuevo sin bajar las saludes (w0 ${w0.toFixed(3)}, cbBTC en XLend $${aBusd.toFixed(2)})`);
  const E = Eof(V), W = w0 * V, dD = (1 - w0) * V + E;
  return { ok: true, usdcOnly: false, V, W, E, dD, lev: V / C, arcAfter: arcAfter(V), hxTranche: W > 0 ? (ltU * C + ltB * E) / W : Infinity };
}
/** Exposición neta en USD: LP − deuda WETH (ETH) y LP + colateral cbBTC − deuda Arcadia (BTC). Montos crudos. */
export function netExposure3({ a0, a1, dW, aB, debt, eth, btc }) {
  const ethN = (a0 - dW) / 1e18 * eth, btcN = (a1 + aB - debt) / 1e8 * btc;
  return { eth: ethN, btc: btcN, sum: ethN + btcN };
}
/** cbBTC (sat) a sacar de XLend para repagar Arcadia: lleva la salud de Arcadia (liq / margen) a `target` sin bajar XLend de `floor`.
 *  Arcadia: liq y used en sat. XLend: coll·lt y deuda en USD (8 dec del oráculo, aquí en USD); btc = precio. */
export function xlendToArcadiaSat({ arcLiq, arcUsed, xCollLt, xDebt, btc }, target, floor, ltB = NLP3.LT_BTC) {
  const want = arcUsed - arcLiq / target; // repagar `want` baja el margen usado
  const roomUsd = xDebt > 0 ? (xCollLt - floor * xDebt) / ltB : Infinity;
  const room = roomUsd / btc * 1e8;
  return Math.max(0, Math.floor(Math.min(want, room)));
}
/** cbBTC (sat) a pedir en Arcadia y poner en XLend: lleva XLend a `target` sin bajar Arcadia (valor de colateral / margen) de `floor`. */
export function arcadiaToXlendSat({ arcColl, arcUsed, xCollLt, xDebt, btc }, target, floor, ltB = NLP3.LT_BTC) {
  const wantUsd = (target * xDebt - xCollLt) / ltB;
  const room = arcColl / floor - arcUsed;
  return Math.max(0, Math.floor(Math.min(wantUsd / btc * 1e8, room)));
}
/** Cambio del re-centrado que deja el inventario neutral: WETH = deuda WETH, el resto en cbBTC. px = cbBTC crudo por WETH crudo. */
export function neutralSwap({ x0, dW, px }, slipBps = 80) {
  const k = 1 - slipBps / 1e4;
  if (x0 > dW) { const amountIn = (x0 - dW) * 0.999; return { sellToken0: true, amountIn: BigInt(Math.floor(amountIn)), minOut: BigInt(Math.floor(amountIn * px * k)) }; }
  const amountIn = (dW - x0) * px * 1.001;
  return { sellToken0: false, amountIn: BigInt(Math.floor(amountIn)), minOut: BigInt(Math.floor(amountIn / px * k)) };
}

/** cbBTC a sacar de XLend al desapalancar en `frac` para que la deuda de Arcadia baje en esa misma fracción: lo que sale del
 *  LP (frac × cbBTC del LP) más esto repaga frac × deuda. Así la salud de Arcadia no cambia aunque el LP traiga poco cbBTC
 *  (2026-12-09: con el LP cargado a WETH, sacar solo frac × cbBTC de XLend dejaba la deuda de Arcadia arriba de su colateral y el
 *  ensayo del retiro no simulaba). El neto de BTC no cambia: baja el mismo cbBTC del colateral que de la deuda. Mismas unidades
 *  que entran (sat o USD). null si el cbBTC de XLend no alcanza. */
export function btcToWithdraw(frac, { debt, a1, aB }) {
  const want = Math.max(0, frac * (debt - a1));
  return want <= aB ? want : null;
}

/** Retiro de `usd` USDC de la arcadia (Jose 2026-12-09: "Comienza a tomar los fondos de las otras dos estrategias", primero la
 *  arcadia): reduce todo en la misma fracción (LP, deuda WETH de XLend y deuda de Arcadia, sin cambiar el neto; el cbBTC de XLend
 *  baja lo que haga falta para que la deuda de Arcadia baje en la fracción, ver btcToWithdraw) y saca esa fracción del colateral
 *  USDC de XLend. frac = X / USDC de XLend. Montos en USD. fatal: la arcadia ya no tiene capital para ese retiro. */
export function withdrawPlan3({ aU, aBusd, dWusd, a0usd, a1usd = 0, debtUsd = aBusd + a1usd, equity }, usd, { ltU = NLP3.LT_USDC, ltB = NLP3.LT_BTC, minLeft = 25 } = {}) {
  const X = +(usd + 0.05).toFixed(2);
  if (equity - X < minLeft) return { ok: false, fatal: true, why: `la arcadia vale $${equity.toFixed(2)}: tras sacar $${X.toFixed(2)} quedaría menos de $${minLeft}` };
  if (!(aU > X * 1.05)) return { ok: false, fatal: true, why: `USDC en XLend $${aU.toFixed(2)}: no alcanza para sacar $${X.toFixed(2)}` };
  const frac = Math.min(0.95, X / aU);
  const wBusd = btcToWithdraw(frac, { debt: debtUsd, a1: a1usd, aB: aBusd });
  if (wBusd == null) return { ok: false, why: `el cbBTC de XLend ($${aBusd.toFixed(2)}) no alcanza para bajar la deuda de Arcadia en ${(frac * 100).toFixed(1)} %` };
  const debt = dWusd - Math.min(dWusd, frac * a0usd), coll = (aU - X) * ltU + (aBusd - wBusd) * ltB;
  return { ok: true, X, frac, wBusd, hx: debt > 0 ? coll / debt : Infinity };
}

/** Retiro con compra de cbBTC (Jose 2026-12-09: "podrías haber usado un flashloan… agrégalo"). Si el cbBTC de XLend no alcanza
 *  para bajar la deuda de Arcadia en la fracción del retiro, primero trimDebt compra cbBTC con USDC de XLend (USDC → WETH → cbBTC) y
 *  repaga S dólares de esa deuda; con la deuda más baja el retiro normal (withdrawPlan3) ya cabe. Busca el S más chico que lo
 *  permite (+5 % de margen). Paga USDC = S × k (k = 1 + slip + comisiones de los dos swaps). Montos en USD.
 *  Ojo: la compra deja la posición S dólares menos corta en BTC (el neto BTC sube S). { ok, trimUsd, usdcIn, plan } | { ok: false }. */
export function withdrawPlan3Trim(st, usd, { k = 1.012, minLeft = 25, ...o } = {}) {
  const base = withdrawPlan3(st, usd, { minLeft, ...o });
  if (base.ok || base.fatal) return base.ok ? { ...base, trimUsd: 0, usdcIn: 0 } : base;
  const after = (S) => ({ ...st, aU: st.aU - S * k, debtUsd: st.debtUsd - S, equity: st.equity - S * (k - 1) });
  const fits = (S) => S <= st.debtUsd - (st.a1usd ?? 0) && withdrawPlan3(after(S), usd, { minLeft, ...o }).ok;
  let hi = Math.max(0, st.debtUsd - (st.a1usd ?? 0));
  if (!fits(hi)) {
    // probar en una rejilla (la condición no siempre es monótona en S)
    let found = null; for (let i = 1; i <= 60 && found == null; i++) if (fits(hi * i / 60)) found = hi * i / 60;
    if (found == null) return { ok: false, fatal: true, why: `ni comprando cbBTC con USDC alcanza la arcadia para sacar $${usd}` };
    hi = found;
  }
  let lo = 0; for (let i = 0; i < 40; i++) { const m = (lo + hi) / 2; if (fits(m)) hi = m; else lo = m; }
  let S = hi * 1.05; if (!fits(S)) S = hi;
  const plan = withdrawPlan3(after(S), usd, { minLeft, ...o });
  return { ...plan, trimUsd: +S.toFixed(2), usdcIn: +(S * k).toFixed(2), swapCostUsd: +(S * (k - 1)).toFixed(2) };
}

/** Rebalanceo + apalancamiento sin capital nuevo (Jose 2026-12-09: "haz ambas, rebalancea, pero no demasiado, para eso tenemos la
 *  automatización, y el resto apalancamiento"). Un solo rebuild con flash de cbBTC:
 *    · pide W de WETH en XLend; cambia s de WETH por cbBTC (rebalanceo: el neto ETH baja s y el neto BTC sube s);
 *    · el resto del WETH (W − s = w0·ΔV) entra al LP con su cbBTC ((1 − w0)·ΔV) → el LP crece ΔV (apalancamiento);
 *    · E de cbBTC va de colateral a XLend (E < 0: sale de XLend); la deuda de Arcadia cambia ΔD = (1 − w0)·ΔV + E − s.
 *  Se eligen ΔV y E para que XLend quede en hx y Arcadia en g (las dos saludes en su objetivo). s = rho × neto ETH.
 *  Montos en USD; arcLiq / arcUsed = valor de liquidación y margen usado de Arcadia (su salud = arcLiq / arcUsed). */
export function releverPlan3({ lp, w0, xCollLt, xDebt, arcLiq, arcUsed, netEth, netBtc }, { rho = 0.4, hx = 1.09, g = 1.25, ltB = NLP3.LT_BTC, minUsd = 3 } = {}) {
  if (!(lp > 0) || !(w0 > 0 && w0 < 1)) return { ok: false, why: "sin LP o fuera de rango" };
  const s = rho * netEth; // > 0: WETH → cbBTC
  const a = (hx * (xDebt + s) - xCollLt) / ltB, b = hx * w0 / ltB;
  const den = arcLiq / lp - g * (1 - w0 + b);
  if (!(Math.abs(den) > 1e-9)) return { ok: false, why: "sistema sin solución" };
  const dV = (g * (arcUsed - s + a) - arcLiq) / den;
  if (!(dV >= minUsd)) return { ok: false, why: `con ese rebalanceo (${(rho * 100).toFixed(0)} % del neto ETH) no queda espacio para apalancar (ΔLP $${dV.toFixed(2)})` };
  const E = a + b * dV, W = w0 * dV + s, dD = (1 - w0) * dV + E - s;
  const arcAfter = (arcLiq * (lp + dV) / lp) / (arcUsed + dD), hxAfter = (xCollLt + ltB * E) / (xDebt + W);
  return { ok: true, s, dV, E, W, dD, arcAfter, hxAfter, netEthAfter: netEth - s, netBtcAfter: netBtc + s, lpAfter: lp + dV };
}

export class NeutralLp3 {
  constructor({ executor, provider, store, diag, peer }) {
    this.x = executor; this._p = provider; this.store = store; this.diag = diag; this.peer = peer ?? null;
    this.cfg = {
      tag: env("OPEN", null),
      usd: Number(env("USD", 50)),
      k: Number(env("K", 0.78)),
      xlendTarget: Number(env("XLEND_TARGET", 1.09)),
      rangePct: Number(env("RANGE_PCT", 2)),
      outMin: Number(env("RECENTER_OUT_MIN", 30)),
      cooldownMin: Number(env("RECENTER_COOLDOWN_MIN", 30)),
      arcTrigger: Number(env("ARC_TRIGGER", 1.12)), // salud de liquidación de Arcadia (al abrir ≈ 0.9408 / 0.78 = 1.206)
      arcTarget: Number(env("ARC_TARGET", 1.18)),
      relever: env("RELEVER", null), // etiqueta: una vez, rebalanceo + apalancamiento sin capital nuevo (releverPlan3)
      releverRho: Number(env("RELEVER_REBAL", 0.4)), // fracción del neto ETH que se rebalancea
      releverDry: String(env("RELEVER_DRY", "1")) !== "0", // 1 = solo ensayo
      arcFloor: Number(env("ARC_FLOOR", 1.02)), // valor de colateral / margen usado (Arcadia no presta por debajo de 1)
      xlendTrigger: Number(env("XLEND_TRIGGER", 1.05)),
      xlendFloor: Number(env("XLEND_FLOOR", 1.06)),
      emergency: Number(env("EMERGENCY", 1.03)),
      everyS: Math.max(15, Number(env("EVERY_S", 60))),
      slipBps: Number(env("SLIP_BPS", 80)),
      minEth: ethers.parseEther(String(env("MIN_ETH", "0.002"))),
      close: env("CLOSE", null),
      accountVersion: Number(env("ACCOUNT_VERSION", 5)), // versión de la cuenta de margen de Arcadia (la alberca solo le presta a la 5 desde 2026-11-30)
      addUsd: Number(env("ADD_USD", 0)),
      addEveryH: Number(env("ADD_EVERY_H", 24)),
      addMinUsd: Number(env("ADD_MIN_USD", 20)),
      fundEth: env("FUND_ETH", "0") === "1", // si falta USDC para la apertura, cambia ETH de la wallet de Base por USDC
      ethKeep: ethers.parseEther(String(env("ETH_KEEP", "0.01"))), // ETH que nunca se cambia (gas de todos los módulos)
    };
    this.busy = false; this.timer = null; this.lastLine = 0;
  }
  get provider() { return this.peer?.provider ?? this._p; }
  set provider(p) { this._p = p; }
  get me() { return this.x?.wallet?.address; }
  get live() { return this.x?.mode === "live" && !!this.me; }
  /** USDC de la wallet apartado para la apertura o el depósito periódico (no lo usan el DCA ni otras recargas). */
  reserveUsd() {
    if (this.cfg.tag && !this.s?.runs?.[this.cfg.tag]?.done && !this.s?.tokenId) return this.cfg.usd;
    return this.cfg.addUsd > 0 && this.s?.tokenId ? this.cfg.addUsd : 0;
  }

  async init() { this.s = (await this.store.get("nlp3")) ?? { runs: {}, tokenId: null, events: [], actions: 0, recenters: 0, transfers: 0, deleverages: 0 }; }
  async save() { this.s.updatedAt = Date.now(); await this.store.set("nlp3", this.s); }
  async note(m) { this.s.events.unshift({ t: Date.now(), m }); this.s.events.length = Math.min(this.s.events.length, 80); await this.diag(`lp-neutral3: ${m}`); }
  start() {
    if (this.timer) return;
    const run = () => this.tick().catch((e) => this.note(`error ${(e.shortMessage || e.message || String(e)).slice(0, 180)}`).catch(() => {}));
    this.timer = setInterval(run, this.cfg.everyS * 1000);
    setTimeout(run, 30_000);
  }
  c(addr, p = this.provider) { return new ethers.Contract(addr, I, p); }
  mgr(fn, args) { return { to: this.s.manager, data: M.encodeFunctionData(fn, args) }; }
  dl() { return BigInt(Math.floor(Date.now() / 1000) + 600); }
  async sim(tx) { const t = { from: this.me, ...tx }; await this.provider.call(t); return (await this.provider.estimateGas(t)) * 13n / 10n; }
  async send(step, tx) {
    const gasLimit = await this.sim(tx);
    const eth = await this.provider.getBalance(this.me), fee = await this.provider.getFeeData();
    if (eth - gasLimit * (fee.maxFeePerGas ?? fee.gasPrice ?? 0n) < this.cfg.minEth) throw new Error(`${step}: dejaría menos de ${ethers.formatEther(this.cfg.minEth)} ETH`);
    const r = await this.x.withSender((w) => w.sendTransaction({ ...tx, gasLimit }));
    const rc = await this.provider.waitForTransaction(r.hash, 1, 180_000);
    if (!rc || rc.status !== 1) throw new Error(`${step}: ${r.hash} ${rc ? "revertida" : "sin recibo"}`);
    await this.note(`${step} · tx ${r.hash}`); this.s.actions++;
    return rc;
  }
  args(o) {
    return { usdcIn: 0n, borrowWeth: 0n, withdrawBtc: 0n, supplyBtc: 0n, removeLiquidity: 0n, newRange: false, tickLower: 0, tickUpper: 0, sellToken0: false, swapAmountIn: 0n, swapMinOut: 0n, repayFirst: false, close: false, deadline: this.dl(), ...o };
  }

  async tick() {
    if (this.busy || !this.live) return;
    this.busy = true;
    try {
      await this.ensureManager();
      if (this.cfg.close && this.s.tokenId && !this.s.runs[`close:${this.cfg.close}`]?.done) {
        // cierre a medias (el LP ya salió y Arcadia quedó sin deuda, pero falta la deuda WETH de XLend): se termina por partes
        if (this.s.runs[`close:${this.cfg.close}`]?.lpClosed || (this.s.runs[`close:${this.cfg.close}`]?.tries >= 1 && (await new ethers.Contract(this.s.manager, ART.abi, this.provider).tokenId()) === 0n)) { await this.finishClose(this.cfg.close); return; }
        await this.closeAll(this.cfg.close); return;
      }
      if (this.cfg.tag && !this.s.runs[this.cfg.tag]?.done && !this.s.tokenId) await this.open(this.cfg.tag);
      if (this.s.tokenId) await this.monitor();
    } finally { this.busy = false; await this.save().catch(() => {}); }
  }

  // ---------------------------------------------------------------- lecturas
  async prices() {
    const e = await this.c(NLP.ETHUSD_POOL).slot0(), s = await this.c(NLP.POOL).slot0();
    const se = Number(e.sqrtPriceX96) / 2 ** 96, sp = Number(s.sqrtPriceX96) / 2 ** 96;
    const eth = se * se * 1e12, px = sp * sp; // px = cbBTC crudo por WETH crudo
    return { eth, btc: eth / (px * 1e10), px, sqrtP: sp, tick: Number(s.tick) };
  }
  async read(id = this.s.tokenId) {
    const m = this.s.manager, acct = this.s.account, pr = await this.prices();
    const arc = this.c(acct);
    const [debt, arcColl, arcUsed, arcLiq, xa, dW, aB, aU] = await Promise.all([
      this.c(NLP3.LENDER).getOpenPosition(acct), arc.getCollateralValue(), arc.getUsedMargin(), arc.getLiquidationValue(),
      this.c(NLP3.XPOOL).getUserAccountData(m), this.c(NLP3.DEBT_WETH).balanceOf(m), this.c(NLP3.A_CBBTC).balanceOf(m), this.c(NLP3.A_USDC).balanceOf(m),
    ]);
    const pos = id ? await this.c(NLP.NPM).positions(id) : null;
    const am = pos ? amountsFor(Number(pos.liquidity), pr.sqrtP, Number(pos.tickLower), Number(pos.tickUpper)) : { a0: 0, a1: 0 };
    const f = id ? await this.pendingFees(id).catch(() => null) : null;
    const feesUsd = f ? Number(f[0]) / 1e18 * pr.eth + Number(f[1]) / 1e8 * pr.btc : null;
    const lp = am.a0 / 1e18 * pr.eth + am.a1 / 1e8 * pr.btc;
    const xColl = Number(xa.totalCollateralBase) / 1e8, xDebt = Number(xa.totalDebtBase) / 1e8, xLt = Number(xa.currentLiquidationThreshold) / 1e4;
    const h = {
      arc: Number(arcUsed) > 0 ? Number(arcLiq) / Number(arcUsed) : Infinity, // < 1: liquidable
      arcOpen: Number(arcUsed) > 0 ? Number(arcColl) / Number(arcUsed) : Infinity, // < 1: Arcadia ya no presta
      xlend: xa.totalDebtBase > 0n ? Number(xa.healthFactor) / 1e18 : Infinity,
    };
    const net = netExposure3({ a0: am.a0, a1: am.a1, dW: Number(dW), aB: Number(aB), debt: Number(debt), eth: pr.eth, btc: pr.btc });
    const equity = lp + (feesUsd ?? 0) - Number(debt) / 1e8 * pr.btc - Number(dW) / 1e18 * pr.eth + Number(aB) / 1e8 * pr.btc + Number(aU) / 1e6;
    const inRange = pos ? pr.tick >= Number(pos.tickLower) && pr.tick < Number(pos.tickUpper) : false;
    return { pr, pos, am, feesUsd, lp, debt, dW, aB, aU: Number(aU) / 1e6, arcColl: Number(arcColl), arcUsed: Number(arcUsed), arcLiq: Number(arcLiq), xColl, xDebt, xCollLt: xColl * xLt, h, net, equity, inRange, btc: pr.btc };
  }
  /** Comisiones por cobrar: collect simulado desde la cuenta de Arcadia (dueña del NFT). */
  async pendingFees(id) {
    return this.provider.call({ from: this.s.account, to: NLP.NPM, data: I.encodeFunctionData("collect", [{ tokenId: id, recipient: this.s.account, amount0Max: MAX128, amount1Max: MAX128 }]) }).then((d) => I.decodeFunctionResult("collect", d));
  }

  // ---------------------------------------------------------------- contrato
  async ensureManager() {
    // Sin posición y con una apertura pendiente: si el contrato guardado es de otra versión (p. ej. nlm-v3.0, que creó una cuenta
    // de Arcadia versión 3 a la que la alberca ya no le presta), se archiva y se despliega el actual con una cuenta nueva.
    if (this.s.manager && !this.s.tokenId && this.cfg.tag && !this.s.runs?.[this.cfg.tag]?.done && this.s.managerVer !== ART.version) {
      this.s.oldManagers = [...(this.s.oldManagers ?? []), { manager: this.s.manager, account: this.s.account, ver: this.s.managerVer ?? "nlm-v3.0", t: Date.now() }].slice(-10);
      await this.note(`contrato ${this.s.managerVer ?? "nlm-v3.0"} en ${this.s.manager} archivado (sin posición) · se despliega ${ART.version} con una cuenta de Arcadia versión ${this.cfg.accountVersion}`);
      this.s.manager = null; this.s.account = null; this.s.managerTries = 0; await this.save();
    }
    if (this.s.manager || (this.s.managerTries ?? 0) >= 3 || !this.cfg.tag) return;
    try {
      const salt = Math.floor(Date.now() / 1000) % 2 ** 32;
      const args = [this.me, NLP.NPM, NLP.MORPHO, NLP.ROUTER, NLP3.XPOOL, NLP3.FACTORY, NLP3.LENDER, NLP.USDC, NLP.WETH, NLP.CBBTC, NLP.FEE, NLP3.DEBT_WETH, salt, BigInt(this.cfg.accountVersion)];
      const rc = await this.send("despliegue NeutralLpManagerV3 (crea la cuenta de margen de Arcadia)", { data: ART.bytecode + M.encodeDeploy(args).slice(2) });
      this.s.manager = rc.contractAddress;
      this.s.account = await new ethers.Contract(rc.contractAddress, ART.abi, this.provider).account();
      this.s.managerVer = ART.version; await this.save();
      await this.note(`contrato NeutralLpManagerV3 (${ART.version}) en ${rc.contractAddress} · cuenta Arcadia ${this.s.account} (versión ${this.cfg.accountVersion})`);
    } catch (e) { this.s.managerTries = (this.s.managerTries ?? 0) + 1; await this.note(`despliegue falló (${this.s.managerTries}/3) · ${(e.shortMessage || e.message).slice(0, 160)}`); }
  }

  async open(tag) {
    const run = (this.s.runs[tag] ??= { tries: 0 });
    if (!this.s.manager || run.tries >= 3) return;
    let have = Number(await this.c(NLP.USDC).balanceOf(this.me)) / 1e6;
    if (have < this.cfg.usd && this.cfg.fundEth && !run.ethFunded) {
      run.ethFunded = true; // una sola vez por etiqueta
      await this.fundFromEth(this.cfg.usd - have).catch((e) => this.note(`apertura ${tag}: cambio de ETH a USDC falló · ${(e.shortMessage || e.message).slice(0, 160)}`));
      have = Number(await this.c(NLP.USDC).balanceOf(this.me)) / 1e6;
    }
    const C = have >= this.cfg.usd ? this.cfg.usd : have >= this.cfg.usd * 0.97 ? Math.floor(have * 100) / 100 : this.cfg.usd;
    if (have < C) { if (!run.waitNoted) { run.waitNoted = true; await this.note(`apertura ${tag}: esperando fondeo · USDC en wallet $${have.toFixed(2)} de $${C}`); } return; }
    run.tries++;
    try {
      const pr = await this.prices();
      const { lower, upper } = rangeTicks(pr.tick, this.cfg.rangePct, NLP.SPACING);
      const w0 = token0Share(pr.sqrtP, lower, upper);
      const z = sizing3(C, w0, this.cfg.k, this.cfg.xlendTarget);
      const usdcIn = BigInt(Math.round(C * 1e6));
      const borrowWeth = BigInt(Math.floor(z.W / pr.eth * 1e18)), supplyBtc = BigInt(Math.floor(z.E / pr.btc * 1e8));
      const flash = BigInt(Math.floor(z.D / pr.btc * 1e8 * 1.01));
      if ((await this.c(NLP.USDC).allowance(this.me, this.s.manager)) < usdcIn) await this.send("approve USDC → NeutralLpManagerV3", { to: NLP.USDC, data: I.encodeFunctionData("approve", [this.s.manager, usdcIn]) });
      await this.note(`apertura ${tag}: $${C} propios · LP $${z.V.toFixed(2)} (${z.lev.toFixed(2)} veces, WETH ${(w0 * 100).toFixed(0)} %) rango ticks [${lower}, ${upper}] ±${this.cfg.rangePct} % · XLend: deuda WETH $${z.W.toFixed(2)}, colateral USDC $${C} + cbBTC $${z.E.toFixed(2)} · Arcadia: deuda cbBTC $${z.D.toFixed(2)}`);
      await this.send(`apertura ${tag}: flash cbBTC → XLend → WETH → LP → Arcadia → préstamo cbBTC`, this.mgr("rebuild", [this.args({ usdcIn, borrowWeth, supplyBtc, newRange: true, tickLower: lower, tickUpper: upper }), flash]));
      this.s.tokenId = (await new ethers.Contract(this.s.manager, ART.abi, this.provider).tokenId()).toString();
      run.done = true; this.s.openedAt = Date.now(); this.s.nftSince = Date.now();
      this.s.entry = { usd: C, eth: pr.eth, btc: pr.btc, V: z.V, t: Date.now() };
      // apertura nueva: la cuenta del resultado empieza de cero (no arrastra la de una posición anterior ya cerrada)
      Object.assign(this.s, { feesCollectedUsd: 0, feeLog: [], recenters: 0, transfers: 0, deleverages: 0, deposits: 0, depositedUsd: 0, capT: null, capUsdDays: 0, minArc: undefined, minXlend: undefined, addAt: null, outSince: null, lastRecenter: null, borrowBlocked: null });
      this.borrowChecked = false; this.rehearsed = false;
      await this.save();
      const r = await this.read();
      await this.note(`abierta #${this.s.tokenId} · LP $${r.lp.toFixed(2)} · Arcadia deuda $${(Number(r.debt) / 1e8 * r.btc).toFixed(2)} salud ${r.h.arc.toFixed(3)} · XLend salud ${r.h.xlend.toFixed(3)} · neto ETH $${r.net.eth.toFixed(2)} BTC $${r.net.btc.toFixed(2)} · capital $${r.equity.toFixed(2)}`);
    } catch (e) { await this.note(`apertura ${tag} falló (${run.tries}/3) · ${(e.shortMessage || e.message).slice(0, 200)}`); }
  }

  /** Cambia ETH de la wallet de Base por `usd` de USDC (+$0.50) en el pool WETH/USDC 0.05 %, sin bajar de ethKeep + minEth. */
  async fundFromEth(usd) {
    const pr = await this.prices(), want = usd + 0.5;
    const ethIn = ethers.parseEther((want / pr.eth * 1.01).toFixed(18));
    const bal = await this.provider.getBalance(this.me);
    if (bal - ethIn < this.cfg.ethKeep + this.cfg.minEth) throw new Error(`solo hay ${ethers.formatEther(bal)} ETH; no se baja de ${ethers.formatEther(this.cfg.ethKeep + this.cfg.minEth)}`);
    const R = new ethers.Interface(["function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96)) payable returns (uint256)"]);
    const data = R.encodeFunctionData("exactInputSingle", [{ tokenIn: NLP.WETH, tokenOut: NLP.USDC, fee: 500, recipient: this.me, amountIn: ethIn, amountOutMinimum: BigInt(Math.floor(want * 0.985 * 1e6)), sqrtPriceLimitX96: 0n }]);
    await this.send(`fondeo: ${ethers.formatEther(ethIn)} ETH → ≈ $${want.toFixed(2)} USDC para completar la apertura`, { to: NLP.ROUTER, data, value: ethIn });
  }

  /** Pérdida impermanente medida desde la apertura actual (ilsplit.mjs): solo lee eventos y precios, nunca envía nada. */
  async ilStep() {
    if (!this.s.openedAt || !this.s.tokenId) return;
    if (!this.s.il || this.s.il.openedAt !== this.s.openedAt || this.s.il.v !== IL_VERSION) {
      try { this.s.il = { ...newIl(await blockAtTime(this.provider, this.s.openedAt)), openedAt: this.s.openedAt }; } catch { return; }
    }
    const hist = (this.s.history ?? []).filter((h) => h.t >= this.s.openedAt);
    const st = this.s.il, ids = [this.s.tokenId, ...hist.flatMap((h) => [h.from, h.to])];
    if (await stepIl(st, this.provider, ids, hist.map((h) => h.from))) await this.note(st.incomplete ? `pérdida impermanente: SIN DATO · no se leyeron los cierres de ${st.incomplete.join(", ")} tras 3 lecturas` : `pérdida impermanente medida desde la apertura (bloque ${st.from}): fija en ${st.closes} cierres de NFT $${st.fixed.toFixed(2)} · todos los re-centrados leídos · la abierta sale en cada línea`);
  }

  async monitor() {
    await this.ilStep();
    const r = await this.read(), cfg = this.cfg;
    trackCapital(this.s);
    if (this.s.il) trackInterest(this.s.il, { t: Date.now(), actions: this.s.actions, id: this.s.tokenId, parts: { debt: [Number(r.debt), r.btc / 1e8, -1], dW: [Number(r.dW), r.pr.eth / 1e18, -1], aB: [Number(r.aB), r.btc / 1e8, 1], aU: [r.aU, 1, 1] } });
    const ilOpen = r.pos ? openIl(this.s.il, this.s.tokenId, r.am, { eth: r.pr.eth, btc: r.btc }, Number(r.pos.liquidity)) : null;
    this.s.last = { t: Date.now(), arc: r.h.arc, arcOpen: r.h.arcOpen, xlend: r.h.xlend, lp: r.lp, debtUsd: Number(r.debt) / 1e8 * r.btc, dWUsd: Number(r.dW) / 1e18 * r.pr.eth, aBUsd: Number(r.aB) / 1e8 * r.btc, aU: r.aU, fees: r.feesUsd, net: r.net, equity: r.equity, eth: r.pr.eth, btc: r.btc, inRange: r.inRange, tick: r.pr.tick, ilOpen };
    this.s.minArc = Math.min(this.s.minArc ?? Infinity, r.h.arc); this.s.minXlend = Math.min(this.s.minXlend ?? Infinity, r.h.xlend);
    if (Date.now() - this.lastLine > 30 * 60_000) { this.lastLine = Date.now(); console.log(`${new Date().toISOString()} ${this.line()}`); }

    // 1) saludes: traspasos de cbBTC entre los dos lados (no cambian la exposición)
    if (r.h.arc < cfg.arcTrigger) {
      const amt = xlendToArcadiaSat(r, cfg.arcTarget, cfg.xlendFloor);
      if (amt * r.btc / 1e8 >= 0.5) { await this.send(`salud Arcadia ${r.h.arc.toFixed(3)} → $${(amt * r.btc / 1e8).toFixed(2)} de cbBTC de XLend a Arcadia`, this.mgr("xlendToArcadia", [BigInt(amt)])); this.s.transfers++; return; }
    }
    if (r.h.xlend < cfg.xlendTrigger) {
      const amt = arcadiaToXlendSat(r, cfg.xlendTarget, cfg.arcFloor);
      if (amt * r.btc / 1e8 >= 0.5) { await this.send(`salud XLend ${r.h.xlend.toFixed(3)} → $${(amt * r.btc / 1e8).toFixed(2)} de cbBTC de Arcadia a XLend`, this.mgr("arcadiaToXlend", [BigInt(amt)])); this.s.transfers++; return; }
    }
    if (Math.min(r.h.arc, r.h.xlend) < cfg.emergency) { await this.deleverage(r, 0.25, `salud baja (Arcadia ${r.h.arc.toFixed(3)}, XLend ${r.h.xlend.toFixed(3)})`); return; }

    // 2) rango
    if (!r.inRange) {
      if (!this.s.outSince) { this.s.outSince = Date.now(); await this.note(`fuera de rango (tick ${r.pr.tick}, rango [${r.pos.tickLower}, ${r.pos.tickUpper}]) · espera ${cfg.outMin} min`); }
    } else if (this.s.outSince) { await this.note(`volvió al rango tras ${((Date.now() - this.s.outSince) / 60_000).toFixed(0)} min · sin re-centrar`); this.s.outSince = null; }
    if (!r.inRange && recenterDue(false, this.s.outSince, Date.now(), cfg.outMin) && Date.now() - (this.s.lastRecenter ?? 0) > cfg.cooldownMin * 60_000) { await this.recenter(r); return; }
    // 2b) ancho del rango distinto del pedido (cambió NLP3_RANGE_PCT): re-centra al ancho nuevo, en rango y con el mismo enfriamiento
    if (r.inRange && rangeWidthOff(Number(r.pos.tickLower), Number(r.pos.tickUpper), cfg.rangePct) && Date.now() - (this.s.lastRecenter ?? 0) > cfg.cooldownMin * 60_000) {
      const lo = Number(r.pos.tickLower), hi = Number(r.pos.tickUpper);
      await this.note(`ancho del rango [${lo}, ${hi}] (≈ ±${((1.0001 ** ((hi - lo) / 2) - 1) * 100).toFixed(1)} %) distinto del pedido ±${cfg.rangePct} % → re-centra al ancho nuevo`);
      await this.recenter(r); return;
    }
    // 2b') una vez por arranque: ¿Arcadia todavía le presta a esta cuenta? (eth_call de un traspaso de 1 sat; no envía nada).
    // Sin préstamo nuevo no hay re-centrado, ni traspaso a XLend, ni depósito: solo se puede repagar o cerrar.
    if (!this.borrowChecked) { this.borrowChecked = true; const ok = await this.checkBorrow(); if (ok === false) await this.arcadiaDiag().catch((e) => this.note(`diagnóstico Arcadia: error ${(e.shortMessage || e.message || String(e)).slice(0, 140)}`)); }
    // 2c) ensayo del depósito del día contra el estado real, una vez por arranque (solo lectura): dice si NLP_ADD_TO=arcadia va a simular
    if (!this.rehearsed && r.inRange) { this.rehearsed = true; await this.rehearseDeposit(r, Number(process.env.NLP2_ADD_USD ?? 50) || 50); }
    // 2d) una vez por arranque, si el depósito del día se toma de la arcadia (NLP_ADD_FROM=arcadia): ensayo del desapalancamiento del retiro
    if (!this.wdRehearsed && r.inRange && String(process.env.NLP_ADD_FROM ?? "").trim().toLowerCase() === "arcadia") { this.wdRehearsed = true; await this.rehearseWithdraw(r, Number(process.env.NLP2_ADD_USD ?? 50) || 50); }
    // 2e) rebalanceo + apalancamiento sin capital nuevo, una vez por etiqueta (NLP3_RELEVER); NLP3_RELEVER_DRY=1 solo ensaya
    if (cfg.relever && r.inRange && !this.s.runs[`relever:${cfg.relever}`]?.done && !rangeWidthOff(Number(r.pos.tickLower), Number(r.pos.tickUpper), cfg.rangePct)) { if (await this.relever(r, cfg.relever)) return; }
    // 3) depósito periódico
    if (cfg.addUsd > 0 && r.inRange && Date.now() - (this.s.addAt ?? this.s.openedAt ?? 0) >= cfg.addEveryH * 3600_000) await this.addCapital(r);
  }

  /** Plan y transacción del rebalanceo + apalancamiento contra el estado leído. */
  releverTx(r) {
    const cfg = this.cfg, w0 = token0Share(r.pr.sqrtP, Number(r.pos.tickLower), Number(r.pos.tickUpper));
    const g = Math.max(cfg.arcTarget, cfg.arcTrigger + 0.04), hx = cfg.xlendTarget;
    const usd = (sat) => Number(sat) / 1e8 * r.btc;
    const plan = releverPlan3({ lp: r.lp, w0, xCollLt: r.xCollLt, xDebt: r.xDebt, arcLiq: usd(r.arcLiq), arcUsed: usd(r.arcUsed), netEth: r.net.eth, netBtc: r.net.btc }, { rho: cfg.releverRho, hx, g });
    if (!plan.ok) return { plan };
    const sellEth = plan.s >= 0, sAbs = Math.abs(plan.s), k = 1 - cfg.slipBps / 1e4;
    const swapAmountIn = sellEth ? BigInt(Math.floor(sAbs / r.pr.eth * 1e18)) : BigInt(Math.floor(sAbs / r.btc * 1e8));
    const swapMinOut = sellEth ? BigInt(Math.floor(sAbs / r.btc * 1e8 * k)) : BigInt(Math.floor(sAbs / r.pr.eth * 1e18 * k));
    const btcLp = (1 - w0) * plan.dV, flash = r.debt * 1003n / 1000n + BigInt(Math.floor((btcLp + Math.max(0, plan.E)) / r.btc * 1e8 * 1.02));
    const tx = this.mgr("rebuild", [this.args({
      borrowWeth: BigInt(Math.floor(plan.W / r.pr.eth * 1e18)),
      supplyBtc: plan.E > 0 ? BigInt(Math.floor(plan.E / r.btc * 1e8)) : 0n,
      withdrawBtc: plan.E < 0 ? BigInt(Math.floor(-plan.E / r.btc * 1e8)) : 0n,
      sellToken0: sellEth, swapAmountIn: sAbs >= 0.5 ? swapAmountIn : 0n, swapMinOut: sAbs >= 0.5 ? swapMinOut : 0n,
    }), flash]);
    return { plan, tx, w0, g, hx };
  }
  /** Rebalanceo + apalancamiento (NLP3_RELEVER=<etiqueta>): ensayo siempre; envío solo con NLP3_RELEVER_DRY=0. true = actuó. */
  async relever(r, tag) {
    const cfg = this.cfg, run = (this.s.runs[`relever:${tag}`] ??= { tries: 0 });
    if (r.h.arc < cfg.arcTrigger || r.h.xlend < cfg.xlendTrigger) { if (!run.waitNoted) { run.waitNoted = true; await this.note(`rebalanceo + apalancamiento ${tag}: espera · saludes bajo su disparador (Arcadia ${r.h.arc.toFixed(3)}, XLend ${r.h.xlend.toFixed(3)})`); } return false; }
    const { plan, tx, w0, g, hx } = this.releverTx(r);
    const head = `rebalanceo + apalancamiento ${tag}`;
    if (!plan.ok) { if (!run.noPlanNoted) { run.noPlanNoted = true; await this.note(`${head}: no aplica · ${plan.why}`); } return false; }
    const text = `rebalancea ${(cfg.releverRho * 100).toFixed(0)} % del neto ETH (${plan.s >= 0 ? "WETH → cbBTC" : "cbBTC → WETH"} $${Math.abs(plan.s).toFixed(2)}) · LP $${r.lp.toFixed(2)} → $${plan.lpAfter.toFixed(2)} (+$${plan.dV.toFixed(2)}, WETH ${(w0 * 100).toFixed(0)} %) · deuda WETH +$${plan.W.toFixed(2)} · cbBTC a XLend ${plan.E >= 0 ? "+" : "−"}$${Math.abs(plan.E).toFixed(2)} · deuda Arcadia ${plan.dD >= 0 ? "+" : "−"}$${Math.abs(plan.dD).toFixed(2)} · salud Arcadia ${r.h.arc.toFixed(3)} → ${plan.arcAfter.toFixed(3)} (objetivo ${g.toFixed(3)}), XLend ${r.h.xlend.toFixed(3)} → ${plan.hxAfter.toFixed(3)} (objetivo ${hx}) · neto ETH $${r.net.eth.toFixed(2)} → $${plan.netEthAfter.toFixed(2)}, BTC $${r.net.btc.toFixed(2)} → $${plan.netBtcAfter.toFixed(2)} · capital $${r.equity.toFixed(2)} (no cambia, salvo el costo del cambio)`;
    try { await this.sim(tx); } catch (e) { if (!run.simNoted) { run.simNoted = true; await this.note(`${head}: NO SIMULA · ${errText(e)} · ${text} · no se envió nada`); } return false; }
    if (cfg.releverDry) { if (!this.releverRehearsed) { this.releverRehearsed = true; await this.note(`${head}: ensayo SIMULA BIEN · ${text} · no se envió nada (NLP3_RELEVER_DRY=1)`); } return false; }
    if (run.tries >= 2) return false;
    run.tries++;
    await this.note(`${head}: ensayo OK · ${text} · se envía`);
    try {
      const rc = await this.send(`${head}: rebuild con flashloan`, tx);
      recordCollected(this.s, { from: this.s.tokenId, rc, eth: r.pr.eth, btc: r.btc });
      run.done = true; run.at = Date.now(); await this.save();
      const n = await this.read().catch(() => null);
      await this.note(`${head} HECHO${n ? ` · LP $${n.lp.toFixed(2)} · salud Arcadia ${n.h.arc.toFixed(3)} XLend ${n.h.xlend.toFixed(3)} · neto ETH $${n.net.eth.toFixed(2)} BTC $${n.net.btc.toFixed(2)} · capital $${n.equity.toFixed(2)} (antes $${r.equity.toFixed(2)})` : ""}`);
    } catch (e) {
      if (/sin recibo/.test(e.message || "")) run.done = true; // no se repite a ciegas
      await this.note(`${head} falló (${run.tries}/2) · ${(e.shortMessage || e.message).slice(0, 180)}${run.done ? " · no se repite (revisar a mano)" : ""}`);
    }
    return true;
  }

  /** Re-centra: deja el inventario neutral (WETH = deuda WETH) y acuña el rango nuevo; las comisiones quedan dentro. */
  async recenter(r) {
    const id = this.s.tokenId, cfg = this.cfg;
    this.s.lastRecenter = Date.now();
    try {
      const fees = await this.pendingFees(id).catch(() => [0n, 0n]);
      const x0 = r.am.a0 + Number(fees[0]);
      const { lower, upper } = rangeTicks(r.pr.tick, cfg.rangePct, NLP.SPACING);
      const sw = neutralSwap({ x0, dW: Number(r.dW), px: r.pr.px }, cfg.slipBps);
      const flash = r.debt * 1003n / 1000n + 10n;
      const tx = this.mgr("rebuild", [this.args({ newRange: true, tickLower: lower, tickUpper: upper, sellToken0: sw.sellToken0, swapAmountIn: sw.amountIn, swapMinOut: sw.minOut }), flash]);
      const rc = await this.send(`re-centra #${id} → ticks [${lower}, ${upper}]`, tx);
      const nid = (await new ethers.Contract(this.s.manager, ART.abi, this.provider).tokenId()).toString();
      this.s.history = [...(this.s.history ?? []), { t: Date.now(), from: id, to: nid }].slice(-50);
      recordCollected(this.s, { from: id, rc, eth: r.pr.eth, btc: r.btc });
      this.s.tokenId = nid; this.s.recenters++; this.s.outSince = null;
      await this.save();
      const n = await this.read();
      await this.note(`re-centrado: nueva #${nid} · salud Arcadia ${n.h.arc.toFixed(3)} XLend ${n.h.xlend.toFixed(3)} · neto ETH $${n.net.eth.toFixed(2)} BTC $${n.net.btc.toFixed(2)} · capital $${n.equity.toFixed(2)}`);
    } catch (e) { await this.note(`re-centrado falló · ${(e.shortMessage || e.message).slice(0, 180)} · reintenta tras el enfriamiento`); }
  }

  /** Depósito periódico: USDC de la wallet → XLend, más deuda WETH y cbBTC en la misma proporción, más liquidez en el mismo NFT. */
  async addCapital(r) {
    const cfg = this.cfg, now = Date.now();
    if (now - (this.s.lastAddTry ?? 0) < 30 * 60_000) return;
    this.s.lastAddTry = now;
    const have = Number(await this.c(NLP.USDC).balanceOf(this.me)) / 1e6, C = Math.min(cfg.addUsd, have);
    if (C < Math.min(cfg.addMinUsd, cfg.addUsd)) return;
    await this.addUsdc(r, C);
  }

  /** Núcleo del depósito de C USD (USDC de la wallet): mismas proporciones que la apertura, sobre el mismo NFT. true = hecho. */
  /** Plan y argumentos del rebuild de un depósito de C USD contra el estado leído (depositPlan3). */
  depositArgs(r, C) {
    const cfg = this.cfg, w0 = token0Share(r.pr.sqrtP, Number(r.pos.tickLower), Number(r.pos.tickUpper));
    const usd = (sat) => Number(sat) / 1e8 * r.btc;
    const z = depositPlan3(C, w0, { aBusd: usd(r.aB ?? 0n), arcLiq: usd(r.arcLiq ?? 0), arcUsed: usd(r.arcUsed ?? 0), lp: r.lp }, { k: cfg.k, hx: cfg.xlendTarget, g: Math.max(cfg.arcTarget, cfg.arcTrigger + 0.04) });
    if (!z.ok) throw new Error(`depósito sin plan: ${z.why}`);
    const usdcIn = BigInt(Math.floor(C * 1e6)), base = r.debt * 1003n / 1000n;
    const flash = base + BigInt(Math.floor(((1 - w0) * z.V + Math.max(0, z.E)) / r.btc * 1e8 * 1.02)) + 10n;
    const args = this.args({
      usdcIn,
      borrowWeth: BigInt(Math.floor(z.W / r.pr.eth * 1e18)),
      supplyBtc: z.E > 0 ? BigInt(Math.floor(z.E / r.btc * 1e8)) : 0n,
      withdrawBtc: z.E < 0 ? BigInt(Math.floor(-z.E / r.btc * 1e8)) : 0n,
    });
    const text = z.usdcOnly ? `solo USDC a XLend (${z.why})` : `LP +$${z.V.toFixed(2)} · deuda WETH +$${z.W.toFixed(2)} · cbBTC ${z.E >= 0 ? "a" : "de"} XLend ${z.E >= 0 ? "+" : "−"}$${Math.abs(z.E).toFixed(2)} · deuda Arcadia +$${z.dD.toFixed(2)} · salud Arcadia después ≈ ${z.arcAfter.toFixed(3)} · w0 ${w0.toFixed(3)}`;
    return { w0, z, usdcIn, base, flash, args, text };
  }

  async addUsdc(r, C) {
    try {
      const { z, usdcIn, flash, args, text } = this.depositArgs(r, C);
      if ((await this.c(NLP.USDC).allowance(this.me, this.s.manager)) < usdcIn) await this.send("approve USDC → NeutralLpManagerV3", { to: NLP.USDC, data: I.encodeFunctionData("approve", [this.s.manager, usdcIn]) });
      const tx = this.mgr("rebuild", [args, flash]);
      const rc = await this.send(`depósito de $${C.toFixed(2)} → ${z.usdcOnly ? "solo USDC a XLend" : `LP +$${z.V.toFixed(2)}`} (${text})`, tx);
      recordCollected(this.s, { from: this.s.tokenId, rc, eth: r.pr.eth, btc: r.btc });
      trackCapital(this.s);
      this.s.addAt = Date.now(); this.s.deposits = (this.s.deposits ?? 0) + 1; this.s.depositedUsd = (this.s.depositedUsd ?? 0) + C;
      if (this.s.entry) this.s.entry.usd = +(this.s.entry.usd + C).toFixed(2);
      await this.save();
      const n = await this.read().catch(() => null);
      await this.note(`depósito ${this.s.deposits} hecho: $${C.toFixed(2)} · depositado en total $${this.s.entry?.usd} · antes: LP $${r.lp.toFixed(2)} salud Arcadia ${r.h.arc.toFixed(3)} XLend ${r.h.xlend.toFixed(3)} capital $${r.equity.toFixed(2)}${n ? ` · después: LP $${n.lp.toFixed(2)} salud Arcadia ${n.h.arc.toFixed(3)} XLend ${n.h.xlend.toFixed(3)} capital $${n.equity.toFixed(2)} · neto ETH $${n.net.eth.toFixed(2)} BTC $${n.net.btc.toFixed(2)}` : ""}`);
      return true;
    } catch (e) { await this.note(`depósito falló · ${(e.shortMessage || e.message).slice(0, 180)}`); return false; }
  }

  /** Diagnóstico de solo lectura cuando Arcadia no presta: versión de la cuenta, versiones que acepta la alberca, última versión
   *  de la fábrica, versiones bloqueadas y pausas. Cada lectura es independiente: la que no exista en el contrato sale como "?". */
  async arcadiaDiag() {
    const D = new ethers.Interface([
      "function ACCOUNT_VERSION() view returns (uint256)", "function creditor() view returns (address)", "function owner() view returns (address)", "function registry() view returns (address)",
      "function latestAccountVersion() view returns (uint88)", "function accountVersionBlocked(uint256) view returns (bool)", "function versionRoot() view returns (bytes32)",
      "function versionInformation(uint256) view returns (address registry, address implementation, bytes data)",
      "function isValidVersion(uint256) view returns (bool)", "function borrowPaused() view returns (bool)", "function repayPaused() view returns (bool)", "function withdrawPaused() view returns (bool)", "function depositPaused() view returns (bool)", "function liquidationPaused() view returns (bool)",
      "function pauseTimestamp() view returns (uint96)", "function totalLiquidity() view returns (uint256)", "function totalDebt() view returns (uint256)", "function accountIndex(address) view returns (uint256)", "function isAccount(address) view returns (bool)",
    ]);
    const q = async (to, fn, args = []) => { try { const out = D.decodeFunctionResult(fn, await this.provider.call({ to, data: D.encodeFunctionData(fn, args) })); return out.length === 1 ? String(out[0]) : out.map(String).join("/").slice(0, 100); } catch (e) { return `?(${String(e?.data ?? "").slice(0, 10) || (e.shortMessage || e.message || "").slice(0, 30)})`; } };
    const acct = this.s.account, F = NLP3.FACTORY, L = NLP3.LENDER;
    const [ver, cred, own, reg, latest, root, isAcc, idx] = await Promise.all([q(acct, "ACCOUNT_VERSION"), q(acct, "creditor"), q(acct, "owner"), q(acct, "registry"), q(F, "latestAccountVersion"), q(F, "versionRoot"), q(F, "isAccount", [acct]), q(F, "accountIndex", [acct])]);
    await this.note(`diagnóstico Arcadia 1/3 · cuenta ${acct}: versión ${ver} · acreedor ${cred} (alberca esperada ${L}) · dueño ${own} (contrato ${this.s.manager}) · registro ${reg} · fábrica: última versión ${latest} · es cuenta ${isAcc} · índice ${idx} · raíz de versiones ${root}`);
    const vs = [1, 2, 3, 4, 5, 6];
    const valid = await Promise.all(vs.map((v) => q(L, "isValidVersion", [v]))), blocked = await Promise.all(vs.map((v) => q(F, "accountVersionBlocked", [v]))), info = await Promise.all(vs.map((v) => q(F, "versionInformation", [v])));
    await this.note(`diagnóstico Arcadia 2/3 · la alberca acepta: ${vs.map((v, i) => `v${v}=${valid[i]}`).join(" ")} · bloqueadas en la fábrica: ${vs.map((v, i) => `v${v}=${blocked[i]}`).join(" ")}`);
    await this.note(`diagnóstico Arcadia 2b/3 · versiones (registro/implementación): ${vs.map((v, i) => `v${v}=${info[i].split("/").slice(0, 2).join("/")}`).join(" · ")}`);
    const [bp, rp, wp, dp, lp, pt, tl, td] = await Promise.all(["borrowPaused", "repayPaused", "withdrawPaused", "depositPaused", "liquidationPaused", "pauseTimestamp", "totalLiquidity", "totalDebt"].map((f) => q(L, f)));
    await this.note(`diagnóstico Arcadia 3/3 · alberca cbBTC: préstamo pausado ${bp} · repago pausado ${rp} · retiro pausado ${wp} · depósito pausado ${dp} · liquidación pausada ${lp} · última pausa ${pt} · liquidez total ${tl} sat · deuda total ${td} sat`);
  }

  async checkBorrow() {
    try {
      // 2000 sat (≈ $1): con 1 sat el depósito en XLend revierte por monto y el chequeo daba un falso bloqueo
      await this.provider.call({ from: this.me, ...this.mgr("arcadiaToXlend", [2000n]) });
      this.s.borrowBlocked = null; await this.note("chequeo de préstamo en Arcadia: OK (la cuenta puede pedir cbBTC) · no se envió nada");
      return true;
    } catch (e) {
      const d = String(e?.data ?? e?.info?.error?.data ?? "");
      if (KNOWN_ERR[d.slice(0, 10)]) {
        this.s.borrowBlocked = { t: Date.now(), why: KNOWN_ERR[d.slice(0, 10)] };
        await this.note(`chequeo de préstamo en Arcadia: BLOQUEADO · ${KNOWN_ERR[d.slice(0, 10)]} · la arcadia no puede re-centrar, traspasar a XLend ni recibir depósitos; solo repagar o cerrar · no se envió nada`);
        return false;
      }
      let why = (e.shortMessage || e.message || "").slice(0, 100);
      if (d.startsWith("0x08c379a0")) { try { why = `"${ethers.AbiCoder.defaultAbiCoder().decode(["string"], "0x" + d.slice(10))[0]}"`; } catch { /* */ } } else if (d.length >= 10) why = `datos ${d.slice(0, 74)}`;
      this.s.borrowBlocked = null; await this.note(`chequeo de préstamo en Arcadia: no concluyente (${why}) · no es el bloqueo por versión · no se envió nada`);
      return null;
    }
  }

  /** Ensayo del depósito (eth_call, no envía nada): simula la misma transacción con USDC y permiso prestados por state override
   *  (USDC de Base, FiatToken: saldos en la ranura 9, permisos en la 10). Deja en los logs si el depósito del día va a simular;
   *  si no simula, prueba por partes (solo re-armar el mismo NFT, solo el USDC) para ubicar el paso que falla. */
  async rehearseDeposit(r, C) {
    const why = (e) => {
      const d = e?.info?.error?.data ?? e?.data ?? e?.error?.data, msg = (e?.info?.error?.message || e?.shortMessage || e?.message || String(e)).slice(0, 120);
      let dec = "";
      if (typeof d === "string" && d.length >= 10) {
        try { const pe = M.parseError(d); dec = pe ? `${pe.name}(${pe.args.map(String).join(", ")})` : ""; } catch { /* */ }
        if (!dec && d.startsWith("0x08c379a0")) { try { dec = `"${ethers.AbiCoder.defaultAbiCoder().decode(["string"], "0x" + d.slice(10))[0]}"`; } catch { /* */ } }
        if (!dec && KNOWN_ERR[d.slice(0, 10)]) dec = KNOWN_ERR[d.slice(0, 10)];
        if (!dec) dec = `datos ${d.slice(0, 74)}`;
      }
      return `${msg}${dec ? ` · ${dec}` : ""}`;
    };
    try {
      const { usdcIn, base, flash, args: full, text } = this.depositArgs(r, C);
      const A = ethers.AbiCoder.defaultAbiCoder(), k = ethers.keccak256, v = ethers.zeroPadValue(ethers.toBeHex(usdcIn * 2n), 32);
      const balSlot = k(A.encode(["address", "uint256"], [this.me, 9])), alSlot = k(A.encode(["address", "bytes32"], [this.s.manager, k(A.encode(["address", "uint256"], [this.me, 10]))]));
      const ov = { [NLP.USDC]: { stateDiff: { [balSlot]: v, [alSlot]: v } } };
      const call = (tx, o) => this.provider.send("eth_call", o ? [{ from: this.me, ...tx }, "latest", o] : [{ from: this.me, ...tx }, "latest"]);
      const al = BigInt(await call({ to: NLP.USDC, data: I.encodeFunctionData("allowance", [this.me, this.s.manager]) }, ov)), bal = BigInt(await call({ to: NLP.USDC, data: I.encodeFunctionData("balanceOf", [this.me]) }, ov));
      if (al < usdcIn || bal < usdcIn) { await this.note(`ensayo del depósito de $${C}: no disponible (el state override no se aplicó: permiso ${al}, saldo ${bal})`); return null; }
      try {
        await call(this.mgr("rebuild", [full, flash]), ov);
        await this.note(`ensayo del depósito de $${C}: SIMULA BIEN contra el estado real (${text}) · no se envió nada`);
        return true;
      } catch (e) {
        const parts = [];
        for (const [name, args, fl, o] of [["re-armar el mismo NFT sin capital", this.args({}), base + 10n, null], ["solo el USDC a XLend", this.args({ usdcIn }), base + 10n, ov], ["USDC + cbBTC a XLend, sin deuda WETH", this.args({ usdcIn, supplyBtc: full.supplyBtc }), flash, ov], ["completo con el doble de flash", full, flash * 2n, ov]]) {
          try { await call(this.mgr("rebuild", [args, fl]), o); parts.push(`${name}: simula`); } catch (e2) { parts.push(`${name}: NO (${why(e2)})`); }
        }
        await this.note(`ensayo del depósito de $${C}: NO SIMULA · ${why(e)} · por partes → ${parts.join(" | ")} · no se envió nada`);
        return false;
      }
    } catch (e) { await this.note(`ensayo del depósito de $${C}: error ${why(e)} · no se envió nada`); return false; }
  }

  /** Depósito del día dirigido a la arcadia (NLP_ADD_TO=arcadia; lo llama lp-neutral2, que lleva el calendario y el fondeo).
   *  { ok, usd } si entró; { ok: false, why, fatal? } si no (fatal: la arcadia no puede recibir y el depósito va a la espejo). */
  async depositFromWallet(usd) {
    if (!this.live || !this.s?.tokenId || !this.s?.manager) return { ok: false, why: "la arcadia no tiene posición abierta" };
    if (this.busy) return { ok: false, why: "la arcadia está ocupada" };
    this.busy = true;
    try {
      const r = await this.read(), cfg = this.cfg;
      if (!r.inRange) return { ok: false, why: "la arcadia está fuera de rango" };
      // con una salud bajo su disparador primero toca el traspaso de cbBTC del monitor; el depósito espera
      if (r.h.arc < cfg.arcTrigger || r.h.xlend < cfg.xlendTrigger) return { ok: false, why: `las saludes de la arcadia están bajo su disparador (Arcadia ${r.h.arc.toFixed(3)}, XLend ${r.h.xlend.toFixed(3)})` };
      const inWallet = Number(await this.c(NLP.USDC).balanceOf(this.me)) / 1e6, amount = Math.floor(Math.min(usd, inWallet) * 1e6) / 1e6;
      if (!(amount >= 1)) return { ok: false, why: `USDC en la wallet $${inWallet.toFixed(2)}` };
      const ok = await this.addUsdc(r, amount);
      return ok ? { ok: true, usd: amount } : { ok: false, why: "el depósito a la arcadia no simuló o falló" };
    } catch (e) { return { ok: false, why: (e.shortMessage || e.message || String(e)).slice(0, 160) }; }
    finally { this.busy = false; await this.save().catch(() => {}); }
  }

  planState(r) { return { aU: r.aU, aBusd: Number(r.aB) / 1e8 * r.btc, dWusd: Number(r.dW) / 1e18 * r.pr.eth, a0usd: r.am.a0 / 1e18 * r.pr.eth, a1usd: r.am.a1 / 1e8 * r.btc, debtUsd: Number(r.debt) / 1e8 * r.btc, equity: r.equity }; }
  /** Plan del retiro; si el cbBTC de XLend no alcanza, con compra previa de cbBTC (trimUsd > 0, withdrawPlan3Trim). */
  planFor(r, usd) { return withdrawPlan3Trim(this.planState(r), usd); }
  /** trimDebt de la compra de cbBTC del plan: USDC de XLend → WETH → cbBTC → repaga Arcadia; mínimo de cbBTC con el deslizamiento. */
  trimTx(r, plan) {
    const usdcIn = BigInt(Math.ceil(plan.usdcIn * 1e6)), minOut = BigInt(Math.floor(plan.usdcIn * (1 - this.cfg.slipBps / 1e4) / r.btc * 1e8));
    return this.mgr("trimDebt", [NLP.CBBTC, usdcIn, minOut]);
  }
  /** Texto del ensayo (eth_call, no envía nada) del primer paso del retiro de `usd`. { ok, text } | { ok: false, why }. */
  async rehearsePlan(r, usd) {
    const plan = this.planFor(r, usd);
    if (!plan.ok) return { ok: false, why: plan.why };
    if (plan.trimUsd > 0) {
      try { await this.sim(this.trimTx(r, plan)); } catch (e) { return { ok: false, why: `la compra de cbBTC no simula · ${errText(e)}` }; }
      return { ok: true, text: `primero compra ~$${plan.trimUsd.toFixed(2)} de cbBTC con $${plan.usdcIn.toFixed(2)} de USDC de XLend y repaga Arcadia (trimDebt SIMULA BIEN; costo ~$${plan.swapCostUsd.toFixed(2)}; el neto BTC sube ~$${plan.trimUsd.toFixed(2)}), luego reduce ${(plan.frac * 100).toFixed(1)} % de todo y saca $${plan.X.toFixed(2)} de USDC de XLend (ese desapalancamiento se simula después de la compra); salud XLend esperada ${plan.hx.toFixed(3)}; capital $${r.equity.toFixed(2)}` };
    }
    for (const { k, tx } of this.deleverageTxs(r, plan.frac)) {
      try { await this.sim(tx); return { ok: true, text: `reduce ${(plan.frac * 100).toFixed(1)} % de todo${k !== 1 ? ` · cbBTC de XLend ×${k}` : ""}, saca $${plan.wBusd.toFixed(2)} de cbBTC y $${plan.X.toFixed(2)} de USDC de XLend; salud XLend esperada ${plan.hx.toFixed(3)}; capital $${r.equity.toFixed(2)}` }; } catch {}
    }
    return { ok: false, why: "el desapalancamiento no simula" };
  }

  /** Ensayo (eth_call, no envía nada) del primer paso del retiro de `usd`, en el log. */
  async rehearseWithdraw(r, usd) {
    const h = await this.rehearsePlan(r, usd);
    await this.note(`ensayo del retiro de $${usd}: ${h.ok ? `SIMULA BIEN (${h.text})` : `NO SIMULA · ${h.why}`} · no se envió nada`);
    return h.ok;
  }

  /** Retiro de `usd` USDC a la wallet (depósito del día de otra posición con NLP_ADD_FROM=arcadia, o fondeo de los live).
   *  Paso 0 (solo si el cbBTC de XLend no alcanza): trimDebt compra cbBTC con USDC de XLend y repaga Arcadia; con la deuda más
   *  baja se vuelve a leer y a planear. Paso 1: desapalanca la fracción del plan (el WETH repaga XLend, el cbBTC repaga Arcadia).
   *  Paso 2: saca el USDC de XLend y lo manda a la wallet. Si el paso 2 falla, la siguiente llamada sigue desde ahí; si el envío del
   *  paso 1 no confirma, decide por la deuda de Arcadia si entró (nunca desapalanca dos veces a ciegas). Lo depositado baja
   *  exactamente lo que llegó a la wallet, así el resultado no cambia por el retiro. { ok, usd } | { ok: false, why, fatal? }. */
  async withdrawToWallet(usd, why = "retiro") {
    if (!this.live || !this.s?.tokenId || !this.s?.manager) return { ok: false, fatal: true, why: "la arcadia no tiene posición abierta" };
    if (this.busy) return { ok: false, why: "la arcadia está ocupada" };
    this.busy = true;
    try {
      const cfg = this.cfg, m = this.s.manager, w = (this.s.wd ??= { n: 0, usd: 0, pending: null });
      let p = w.pending;
      if (p?.unconfirmed) {
        const r = await this.read();
        if (Number(r.debt) < p.debtBefore * (1 - p.frac / 2)) { p.unconfirmed = false; await this.save(); await this.note(`retiro: el desapalancamiento sí entró (deuda Arcadia ${(p.debtBefore / 1e8).toFixed(8)} → ${(Number(r.debt) / 1e8).toFixed(8)} cbBTC) · sigue el paso 2`); }
        else { w.pending = null; await this.save(); return { ok: false, why: "el desapalancamiento del retiro no entró · se reintenta desde el principio" }; }
      }
      if (!p) {
        const check = (r) => !r.inRange ? "la arcadia está fuera de rango" : r.h.arc < cfg.arcTrigger || r.h.xlend < cfg.xlendTrigger ? `las saludes de la arcadia están bajo su disparador (Arcadia ${r.h.arc.toFixed(3)}, XLend ${r.h.xlend.toFixed(3)})` : null;
        let r = await this.read(), bad = check(r);
        if (bad) return { ok: false, why: bad };
        let plan = this.planFor(r, usd);
        if (!plan.ok) return plan;
        if (plan.hx < cfg.xlendFloor) return { ok: false, why: `salud de XLend esperada ${plan.hx.toFixed(3)}, bajo su piso ${cfg.xlendFloor}` };
        if (plan.trimUsd > 0) {
          // paso 0: el cbBTC de XLend no alcanza → compra el que falta con USDC de XLend y repaga Arcadia
          await this.note(`retiro de $${plan.X.toFixed(2)} (${why}): el cbBTC de XLend no alcanza · compra ~$${plan.trimUsd.toFixed(2)} de cbBTC con $${plan.usdcIn.toFixed(2)} de USDC de XLend y repaga Arcadia (costo ~$${plan.swapCostUsd.toFixed(2)}; el neto BTC sube ~$${plan.trimUsd.toFixed(2)})`);
          await this.send(`retiro de $${plan.X.toFixed(2)}: compra cbBTC y repaga Arcadia (trimDebt)`, this.trimTx(r, plan));
          r = await this.read(); bad = check(r);
          if (bad) return { ok: false, why: `tras la compra de cbBTC: ${bad}` };
          plan = this.planFor(r, usd);
          if (!plan.ok || plan.trimUsd > 0) return { ok: false, why: `tras la compra de cbBTC el retiro todavía no cabe${plan.why ? ` · ${plan.why}` : ""} · se reintenta` };
          if (plan.hx < cfg.xlendFloor) return { ok: false, why: `tras la compra de cbBTC: salud de XLend esperada ${plan.hx.toFixed(3)}, bajo su piso ${cfg.xlendFloor}` };
        }
        p = w.pending = { usd, X: plan.X, frac: plan.frac, t: Date.now(), equityBefore: r.equity, lpBefore: r.lp, debtBefore: Number(r.debt), unconfirmed: true };
        await this.save();
        const ok = await this.deleverage(r, plan.frac, `retiro de $${plan.X.toFixed(2)} (${why})`, { forWithdraw: true });
        if (!ok) { w.pending = null; await this.save(); return { ok: false, why: "el desapalancamiento del retiro no simuló" }; }
        this.s.deleverages = Math.max(0, this.s.deleverages - 1); // no fue por salud: no cuenta como desapalancamiento
        p.unconfirmed = false; await this.save();
      }
      const usdc = this.c(NLP.USDC), amt = BigInt(Math.round(p.X * 1e6));
      const before = await usdc.balanceOf(this.me), inMgr = await usdc.balanceOf(m);
      if (inMgr < amt) await this.send(`retiro: $${(Number(amt - inMgr) / 1e6).toFixed(2)} de USDC de XLend`, this.mgr("xlendWithdraw", [NLP.USDC, amt - inMgr]));
      await this.send(`retiro: $${p.X.toFixed(2)} de USDC a la wallet`, this.mgr("sweep", [NLP.USDC, amt]));
      const got = Number((await usdc.balanceOf(this.me)) - before) / 1e6;
      trackCapital(this.s);
      if (this.s.entry) this.s.entry.usd = +(this.s.entry.usd - got).toFixed(2);
      w.n++; w.usd = +(w.usd + got).toFixed(2); w.pending = null; w.last = { t: Date.now(), usd: got };
      await this.save();
      const n = await this.read().catch(() => null);
      await this.note(`retiro ${w.n} hecho: $${got.toFixed(2)} a la wallet (${why}) · antes: capital $${p.equityBefore.toFixed(2)} LP $${p.lpBefore.toFixed(2)}${n ? ` · después: capital $${n.equity.toFixed(2)} LP $${n.lp.toFixed(2)} salud Arcadia ${n.h.arc.toFixed(3)} XLend ${n.h.xlend.toFixed(3)} · neto ETH $${n.net.eth.toFixed(2)} BTC $${n.net.btc.toFixed(2)}` : ""} · depositado en total $${this.s.entry?.usd} (retirado $${w.usd.toFixed(2)} en ${w.n})`);
      return { ok: true, usd: got };
    } catch (e) { return { ok: false, why: (e.shortMessage || e.message || String(e)).slice(0, 160) }; }
    finally { this.busy = false; await this.save().catch(() => {}); }
  }

  /** Reduce todo en proporción `frac`: retira esa parte de la liquidez (el WETH repaga XLend) y del cbBTC de XLend (repaga Arcadia). */
  async deleverage(r, frac, why, { forWithdraw = false } = {}) {
    let last = null;
    for (const { tx } of this.deleverageTxs(r, frac, forWithdraw)) {
      try { await this.sim(tx); } catch (e) { last = e; continue; }
      await this.send(`${why}: desapalanca ${(frac * 100).toFixed(0)} % con flashloan`, tx); this.s.deleverages++; return true;
    }
    await this.note(`${why}: el desapalancamiento no simuló${last ? ` · ${errText(last)}` : ""}`); return false;
  }

  /** Transacciones del desapalancamiento en `frac`, de la preferida a la de respaldo. Retiro (forWithdraw): el cbBTC que sale de
   *  XLend hace que la deuda de Arcadia baje en la misma fracción (btcToWithdraw), con respaldo de un poco más (×1.02, ×1.05; lo que
   *  sobra vuelve a XLend dentro del rebuild) y al final el reparto anterior. Por salud (sin forWithdraw): como siempre, frac × cbBTC
   *  de XLend ×1, ×0.8, ×0.5. */
  deleverageTxs(r, frac, forWithdraw = true) {
    const liq = BigInt(Math.floor(Number(r.pos.liquidity) * frac)), flash = r.debt * 1003n / 1000n + 10n, aB = Number(r.aB);
    const out = [];
    if (forWithdraw) {
      const base = btcToWithdraw(frac, { debt: Number(r.debt), a1: r.am.a1, aB });
      if (base != null) for (const k of [1, 1.02, 1.05]) out.push({ k, wB: Math.min(aB, base * k) });
      out.push({ k: "anterior", wB: aB * frac });
    } else for (const k of [1, 0.8, 0.5]) out.push({ k, wB: aB * frac * k });
    return out.map(({ k, wB }) => ({ k, tx: this.mgr("rebuild", [this.args({ removeLiquidity: liq, repayFirst: true, withdrawBtc: BigInt(Math.floor(wB)) }), flash]) }));
  }

  /** Cierra todo: compra el cbBTC que falte con USDC de XLend, repaga Arcadia con el cbBTC del LP y de XLend, el WETH repaga XLend,
   *  polvo de WETH con USDC, retira el USDC y manda todo a la wallet. */
  async closeAll(tag) {
    const run = (this.s.runs[`close:${tag}`] ??= { tries: 0 });
    if (run.tries >= 3) return; run.tries++;
    try {
      const r = await this.read(), id = this.s.tokenId, m = this.s.manager;
      const fees = await this.pendingFees(id).catch(() => [0n, 0n]);
      const usdcBefore = await this.c(NLP.USDC).balanceOf(this.me);
      const need = Number(r.debt) * 1.003 - (r.am.a1 + Number(fees[1]) + Number(r.aB));
      if (need > 0) await this.send(`cierre ${tag}: compra ${(need / 1e8).toFixed(8)} cbBTC con USDC de XLend y repaga Arcadia`, this.mgr("trimDebt", [NLP.CBBTC, BigInt(Math.ceil((need / 1e8 * r.btc * 1.03 + 0.05) * 1e6)), 0n]));
      const debt = await this.c(NLP3.LENDER).getOpenPosition(this.s.account);
      await this.send(`cierre ${tag}: repaga Arcadia, cierra el LP, el WETH repaga XLend`, this.mgr("rebuild", [this.args({ close: true, withdrawBtc: MAXU }), debt * 1002n / 1000n + 10n]));
      recordCollected(this.s, { from: id, rc: { logs: [] }, eth: r.pr.eth, btc: r.btc });
      run.lpClosed = true; run.equityBefore = r.equity; await this.save();
      await this.finishClose(tag);
    } catch (e) { await this.note(`cierre ${tag} falló (${run.tries}/3) · ${(e.shortMessage || e.message).slice(0, 180)}`); }
  }

  /** Termina un cierre: con el LP ya fuera y Arcadia sin deuda, repaga la deuda WETH de XLend comprando WETH con el USDC del
   *  colateral, por partes (cada retiro deja la salud de XLend ≥ 1.03: con el LP al borde del rango la deuda WETH que queda es
   *  grande y no se puede sacar todo el USDC de una vez), luego saca el colateral, manda los saldos a la wallet y cambia el
   *  cbBTC sobrante por USDC. Se puede repetir: cada vuelta lee el estado real. */
  async finishClose(tag) {
    const run = (this.s.runs[`close:${tag}`] ??= { tries: 0 }), m = this.s.manager, id = this.s.tokenId;
    run.fin = (run.fin ?? 0) + 1;
    if (run.fin > 12) { if (!run.finNoted) { run.finNoted = true; await this.note(`cierre ${tag}: no se pudo terminar en 12 vueltas · hace falta revisarlo a mano`); } return; }
    try {
      for (let i = 0; i < 12; i++) {
        const pr = await this.prices();
        const [dW, aU] = await Promise.all([this.c(NLP3.DEBT_WETH).balanceOf(m), this.c(NLP3.A_USDC).balanceOf(m)]);
        if (dW === 0n) break;
        const d = Number(dW) / 1e18 * pr.eth, U = Number(aU) / 1e6, full = d * 1.02 + 0.05, room = (U - 1.03 * d / NLP3.LT_USDC) * 0.95;
        const u = Math.min(full, room);
        if (!(u >= 0.3)) throw new Error(`deuda WETH $${d.toFixed(2)} con colateral USDC $${U.toFixed(2)}: no hay margen para repagar por partes`);
        await this.send(`cierre ${tag}: compra WETH con $${u.toFixed(2)} de USDC de XLend y repaga (deuda WETH $${d.toFixed(2)}, colateral USDC $${U.toFixed(2)})`, this.mgr("trimDebt", [NLP.WETH, BigInt(Math.ceil(u * 1e6)), 0n]));
      }
      if ((await this.c(NLP3.DEBT_WETH).balanceOf(m)) > 0n) throw new Error("queda deuda WETH en XLend tras 12 pasos");
      if ((await this.c(NLP3.A_CBBTC).balanceOf(m)) > 0n) await this.send(`cierre ${tag}: resto del cbBTC de XLend`, this.mgr("xlendWithdraw", [NLP.CBBTC, MAXU]));
      if ((await this.c(NLP3.A_USDC).balanceOf(m)) > 0n) await this.send(`cierre ${tag}: USDC de XLend`, this.mgr("xlendWithdraw", [NLP.USDC, MAXU]));
      const usdcBefore = await this.c(NLP.USDC).balanceOf(this.me);
      for (const t of [NLP.USDC, NLP.WETH, NLP.CBBTC]) if ((await this.c(t).balanceOf(m)) > 0n) await this.send(`cierre ${tag}: saldo a la wallet`, this.mgr("sweep", [t, 0n]));
      run.done = true; this.s.history = [...(this.s.history ?? []), { t: Date.now(), from: id, to: null, why: "cierre" }].slice(-50); this.s.tokenId = null;
      await this.save();
      const sold = await this.sellLooseBtc(tag).catch(async (e) => { await this.note(`cierre ${tag}: el cbBTC sobrante se queda en la wallet · ${(e.shortMessage || e.message).slice(0, 140)}`); return 0; });
      const ret = Number((await this.c(NLP.USDC).balanceOf(this.me)) - usdcBefore) / 1e6;
      await this.note(`cerrada · USDC devuelto a la wallet $${ret.toFixed(2)}${sold > 0 ? ` (incluye $${sold.toFixed(2)} del cbBTC sobrante)` : ""}${run.equityBefore ? ` · capital antes de cerrar $${run.equityBefore.toFixed(2)}` : ""} · USDC en la wallet $${(Number(await this.c(NLP.USDC).balanceOf(this.me)) / 1e6).toFixed(2)}`);
    } catch (e) { await this.note(`cierre ${tag}: terminar falló (${run.fin}/12) · ${(e.shortMessage || e.message).slice(0, 180)} · reintenta`); }
  }

  /** Cambia por USDC el cbBTC suelto de la wallet (lo que sobra de un cierre con el LP fuera del centro). Devuelve los USD recibidos. */
  async sellLooseBtc(tag) {
    const bal = await this.c(NLP.CBBTC).balanceOf(this.me), pr = await this.prices(), usd = Number(bal) / 1e8 * pr.btc;
    if (usd < 1) return 0;
    const before = await this.c(NLP.USDC).balanceOf(this.me);
    if ((await this.c(NLP.CBBTC).allowance(this.me, NLP.ROUTER)) < bal) await this.send("approve cbBTC → router", { to: NLP.CBBTC, data: I.encodeFunctionData("approve", [NLP.ROUTER, bal]) });
    const R = new ethers.Interface(["function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96)) payable returns (uint256)"]);
    let last;
    for (const fee of [500, 3000]) {
      try {
        await this.send(`cierre ${tag}: ${(Number(bal) / 1e8).toFixed(8)} cbBTC sobrante de la wallet → USDC (≈ $${usd.toFixed(2)}, pool ${fee / 1e4} %)`, { to: NLP.ROUTER, data: R.encodeFunctionData("exactInputSingle", [{ tokenIn: NLP.CBBTC, tokenOut: NLP.USDC, fee, recipient: this.me, amountIn: bal, amountOutMinimum: BigInt(Math.floor(usd * 0.99 * 1e6)), sqrtPriceLimitX96: 0n }]) });
        return Number((await this.c(NLP.USDC).balanceOf(this.me)) - before) / 1e6;
      } catch (e) { last = e; }
    }
    throw last;
  }

  line() {
    const l = this.s.last; if (!l) return `lp-neutral3: ${this.s.tokenId ? `#${this.s.tokenId}` : "sin posición"}`;
    const e = this.s.entry;
    const days = (Date.now() - (this.s.openedAt ?? Date.now())) / 86400_000, avg = avgCapital(this.s);
    const gain = e ? l.equity - e.usd : 0;
    return `lp-neutral3: #${this.s.tokenId} · LP $${l.lp.toFixed(2)} ${l.inRange ? "en rango" : "FUERA de rango"} · Arcadia deuda $${l.debtUsd.toFixed(2)} salud ${l.arc.toFixed(3)} (abrir ${l.arcOpen.toFixed(3)}) · XLend colateral USDC $${l.aU.toFixed(2)} + cbBTC $${l.aBUsd.toFixed(2)} deuda WETH $${l.dWUsd.toFixed(2)} salud ${l.xlend.toFixed(3)} · neto ETH $${l.net.eth.toFixed(2)} BTC $${l.net.btc.toFixed(2)}${l.fees != null ? ` · comisiones por cobrar $${l.fees.toFixed(3)} · cobradas $${(this.s.feesCollectedUsd ?? 0).toFixed(3)}` : ""} · capital $${l.equity.toFixed(2)}${e ? ` (depositado $${e.usd}, ${gain >= 0 ? "+" : "−"}$${Math.abs(gain).toFixed(2)} en ${days.toFixed(1)} d; capital promedio $${avg.toFixed(2)})` : ""}${e && this.s.il && l.fees != null ? ilText(this.s.il, gain - l.fees - (this.s.feesCollectedUsd ?? 0), l.ilOpen ?? null, "precio desde la apertura") : ""} · ETH $${l.eth.toFixed(0)} BTC $${l.btc.toFixed(0)} · re-centrados ${this.s.recenters} traspasos ${this.s.transfers} desapalancamientos ${this.s.deleverages}${this.s.wd?.n ? ` · retiros ${this.s.wd.n} ($${this.s.wd.usd.toFixed(2)})` : ""}`;
  }
  view() { return { ready: true, manager: this.s.manager, account: this.s.account, tokenId: this.s.tokenId, entry: this.s.entry, last: this.s.last, minArc: this.s.minArc, minXlend: this.s.minXlend, recenters: this.s.recenters, transfers: this.s.transfers, deleverages: this.s.deleverages, events: this.s.events.slice(0, 30), line: this.line(), cfg: { ...this.cfg, minEth: this.cfg.minEth.toString() } }; }
}
