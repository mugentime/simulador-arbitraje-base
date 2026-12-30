// LP delta-neutral v2, cobertura completa (Jose, 2026-11-13): espejo de neutrallp.mjs con la cobertura en Extra Finance XLend
// (copia de Aave v3 en Base) en vez de Compound. Colateral USDC en XLend; deuda WETH por la parte de WETH del LP y deuda
// cbBTC por la parte de cbBTC. Contrato NeutralLpManagerV2 (contracts/src/NeutralLpManagerV2.sol). Estado en la clave "nlp2".
//   Apertura (una vez por etiqueta NLP2_OPEN): NLP2_USD USDC de la wallet + flash Morpho → XLend → WETH + cbBTC → LP → Revert → borrow.
//     Tamaño: LP V = a·C / (1 − a·r), a = NLP2_XLEND_LTV (deuda / colateral USDC), r = NLP2_REVERT_LTV (deuda USDC / valor LP).
//   Monitor cada NLP2_EVERY_S (60 s), mismas reglas que la v1:
//     · salud Revert < disparador → saca USDC de XLend y repaga Revert (cripto bajó);
//     · salud XLend (la del protocolo) < disparador → pide USDC en Revert y lo pone en XLend (cripto subió);
//     · si el traspaso no alcanza y una salud < emergencia → desapalanca 25 % con flashloan;
//     · fuera de rango N minutos seguidos → re-centra.
//     · comisiones por cobrar ≥ NLP2_COMPOUND_USD ($10) → las cobra, las pasa a USDC y las re-apalanca con el ciclo de la apertura
//       sobre la misma NFT (solo con el contrato nlm-v2.2 o posterior; NLP2_NEW_MANAGER=<etiqueta> despliega uno nuevo sin posición abierta).
//     · depósito periódico: NLP2_ADD_USD (p. ej. 50) cada NLP2_ADD_EVERY_H (24) horas, del USDC de la wallet (mínimo NLP2_ADD_MIN_USD):
//       compound() lo jala de la wallet (approve + transferFrom) y lo apalanca (de paso cobra y re-apalanca las comisiones que haya).
//       Fondeo (Jose 2026-11-16): el objetivo del día es NLP2_ADD_USD + lo que quedó debiendo de días anteriores (tope
//       NLP2_ADD_OWED_MAX_USD). Si en Base no alcanza, mirrorfund.mjs lo trae de cualquier cadena y el depósito espera hasta
//       NLP2_ADD_WAIT_H horas; pasado ese tiempo entra con lo que haya y el resto queda debiendo. Ese USDC queda apartado: ni el
//       DCA de Beefy ni las recargas a otras cadenas lo usan (reserveUsd).
//   Los umbrales toman NLP2_*; si no existen, los NLP_* de la v1 (para que las dos pruebas sean espejo).
//   Cierre: NLP2_CLOSE=<etiqueta>. Cada transacción se simula con eth_call antes de enviarse.
import fs from "node:fs";
import { ethers } from "ethers";
import { rangeTicks, amountsFor, recenterDue, rebalanceSwap, rangeWidthOff } from "./revertloan.mjs";
import { owedFromLog } from "./mirrorfund.mjs";
import { NLP, openSizing, token0Share, recordCollected, feeTotals, feeText, lpAtPool, baseText, baseResult, compoundSizing, afterCompound, COMPOUND_HAIRCUT, trackCapital, avgCapital } from "./neutrallp.mjs";
import { newIl, stepIl, openIl, trackInterest, ilText, IL_VERSION } from "./ilsplit.mjs";

const ART = JSON.parse(fs.readFileSync(new URL("./artifacts/NeutralLpManagerV2.json", import.meta.url)));

export const NLP2 = {
  XPOOL: "0x09b11746DFD1b5a8325e30943F8B3D5000922E03", // XLend Pool (proxy, Aave v3 rev. 5) · verificado on-chain 2026-11-13
  A_USDC: "0xf17182f6f28Ded63B77A2Bb774c58aDe44612bE4",
  DEBT_WETH: "0xe99Ec9b8EA5322D8B5BDC66dad3D2294dC61b740",
  DEBT_CBBTC: "0x2AF3a2518d0a33907b0647E0654b75939dCA4D8A",
  RATE_ALERT_PCT: 5,
  OPEN_TX: "0xf6231e621a6c041c6374deee8c8031aac8bccc69e4603fea19eeb8b025594e90", // apertura de la espejo = inicio común (13 nov 18:33 UTC)
  OPEN_ID: "6565243", PEER_ID_AT_OPEN: "6543760",
};

const I = new ethers.Interface([
  "function slot0() view returns (uint160 sqrtPriceX96,int24 tick,uint16,uint16,uint16,uint8,bool)",
  "function approve(address,uint256) returns (bool)",
  "function allowance(address,address) view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function positions(uint256) view returns (uint96,address,address token0,address token1,uint24 fee,int24 tickLower,int24 tickUpper,uint128 liquidity,uint256,uint256,uint128 tokensOwed0,uint128 tokensOwed1)",
  "function collect((uint256 tokenId,address recipient,uint128 amount0Max,uint128 amount1Max)) returns (uint256 amount0,uint256 amount1)",
  "function loanInfo(uint256) view returns (uint256 debt, uint256 fullValue, uint256 collateralValue, uint256 liquidationCost, uint256 liquidationValue)",
  "function getUserAccountData(address) view returns (uint256 totalCollateralBase,uint256 totalDebtBase,uint256 availableBorrowsBase,uint256 currentLiquidationThreshold,uint256 ltv,uint256 healthFactor)",
  "function oracle() view returns (address)",
  "function getValue(uint256 tokenId, address token) view returns (uint256 value, uint256 feeValue, uint256 price0X96, uint256 price1X96)",
]);
const M = new ethers.Interface(ART.abi);
const MAX128 = (1n << 128n) - 1n;
const CLOSED_RESERVE_USD = 1e6; // espejo cerrada con depósitos: aparta todo el USDC de la wallet para el depósito del día
const env = (k, d) => process.env[`NLP2_${k}`] ?? process.env[`NLP_${k}`] ?? d;

// ---------------------------------------------------------------- funciones puras (test-local/test_neutrallp2.mjs)
/** Cantidades a pedir en XLend para un LP de valor V (USD): WETH crudo (18 dec) y cbBTC crudo (8 dec) en la proporción del rango. */
export function openBorrows(V, eth, btc, w0) {
  return { borrow0: BigInt(Math.floor(V * w0 / eth * 1e18)), borrow1: BigInt(Math.floor(V * (1 - w0) / btc * 1e8)) };
}
/** USDC a pasar de XLend a Revert para llevar Revert a `target` sin bajar XLend de `floor`. lt = umbral de liquidación (0.85). */
export function xlendToRevertAmount({ rColl, rDebt, xColl, xDebt, lt }, target, floor) {
  const want = rDebt - rColl / target;
  const room = xColl - floor * xDebt / lt;
  return Math.max(0, Math.min(want, room));
}
/** USDC a pasar de Revert a XLend para llevar XLend a `target` sin bajar Revert de `floor`. */
export function revertToXlendAmount({ rColl, rDebt, xColl, xDebt, lt }, target, floor) {
  const want = target * xDebt / lt - xColl;
  const room = rColl / floor - rDebt;
  return Math.max(0, Math.min(want, room));
}
/** Exposición neta por moneda en USD: lo que tiene el LP menos lo que se debe. x0/d0 en wei, x1/d1 en unidades de 8 decimales. */
export function netExposure({ x0, x1, d0, d1, eth, btc }) {
  const n0 = (x0 - d0) / 1e18 * eth, n1 = (x1 - d1) / 1e8 * btc;
  return { eth: n0, btc: n1, sum: n0 + n1 };
}
/** Swap del cierre: tras repagar cada deuda con su moneda, vende el sobrante de una para saldar lo que falta de la otra.
 *  px = cbBTC crudo por WETH crudo. Devuelve {sellToken0, amountIn, minOut} (amountIn 0 = sin swap). */
export function closeSwap({ x0, x1, d0, d1, px }, slipBps = 80) {
  const exc0 = Math.max(0, x0 - d0), rem0 = Math.max(0, d0 - x0), exc1 = Math.max(0, x1 - d1), rem1 = Math.max(0, d1 - x1), k = 1 - slipBps / 1e4;
  if (rem1 > 0 && exc0 > 0) { const amountIn = Math.min(exc0, rem1 / px * 1.004); return { sellToken0: true, amountIn: BigInt(Math.floor(amountIn)), minOut: BigInt(Math.floor(amountIn * px * k)) }; }
  if (rem0 > 0 && exc1 > 0) { const amountIn = Math.min(exc1, rem0 * px * 1.004); return { sellToken0: false, amountIn: BigInt(Math.floor(amountIn)), minOut: BigInt(Math.floor(amountIn / px * k)) }; }
  return { sellToken0: false, amountIn: 0n, minOut: 0n };
}

/** Plan del retiro parcial de la espejo (Jose 2026-12-09: $50 de la espejo al live de bb7; doc 90). El contrato, al terminar el
 *  flashloan de deleverage(), usa todo el USDC sobrante para repagar Revert, así que el retiro va en pasos: 1) desapalanca la fracción
 *  frac sacando de XLend solo lo del flash (frac × deuda Revert × 1.002, modo xlendWeak); 2) xlendWithdraw(X) + sweep(X) a la wallet.
 *  frac = X·1.01 / (colateral XLend − 1.002 × deuda Revert): el colateral queda en ≈ (1 − frac) × colateral y las deudas en
 *  (1 − frac) ×, así ninguna salud baja (la de XLend queda igual o un poco más alta). Entradas en USD (xColl / xDebt al oráculo de XLend). */
export function withdrawPlan2({ equity, rDebt, xColl, xDebt, lt = 0.85 }, usd, { minLeft = 100, maxFrac = 0.5 } = {}) {
  const X = +(usd + 0.05).toFixed(2);
  if (!(equity > 0) || equity - X < minLeft) return { ok: false, fatal: true, why: `la espejo vale $${(equity ?? 0).toFixed(2)}: tras sacar $${X.toFixed(2)} quedaría menos de $${minLeft}` };
  const room = xColl - 1.002 * rDebt;
  if (!(room > X)) return { ok: false, fatal: true, why: `XLend no tiene margen para sacar $${X.toFixed(2)} (colateral $${xColl.toFixed(2)}, deuda Revert $${rDebt.toFixed(2)})` };
  const frac = (X * 1.01) / room;
  if (frac > maxFrac) return { ok: false, fatal: true, why: `habría que desapalancar ${(frac * 100).toFixed(1)} % de la espejo (máximo ${(maxFrac * 100).toFixed(0)} %)` };
  const flash = rDebt * frac, collAfter = xColl - flash * 1.002 - X, debtAfter = xDebt * (1 - frac);
  return { ok: true, X, frac, flash, hx: debtAfter > 0 ? collAfter * lt / debtAfter : Infinity, hxBefore: xDebt > 0 ? xColl * lt / xDebt : Infinity };
}

/** Re-centrado del 2026-11-14 16:44 (hora de México), anterior al registro de comisiones cobradas. Valores exactos del recibo
 *  0xeb8f472c…fe698f90: Collect #6565243 = 0.046578023808680974 WETH + 242 sat; DecreaseLiquidity = 0.046482776686998241 WETH + 0.
 *  Comisiones = la diferencia: 0.000095247121682733 WETH + 0.00000242 cbBTC, a ETH $1,748 y BTC $63,580 ≈ $0.320. */
export function backfillFirstRecenter(s) {
  const h = (s.history ?? []).find((x) => String(x.from) === "6565243" && String(x.to) === "6587053");
  if (!h || (s.feeLog ?? []).some((x) => x.tokenId === "6565243")) return false;
  const usd = 0.000095247121682733 * 1748 + 0.00000242 * 63580;
  s.feeLog = [...(s.feeLog ?? []), { t: h.t, tokenId: "6565243", fee0: "95247121682733", fee1: "242", usd, tx: "0xeb8f472c033897ad5919b179cb1ddddcf08ac44f470adb2377e73e75fe698f90", backfill: true }];
  s.feesCollectedUsd = (s.feesCollectedUsd ?? 0) + usd;
  s.nftSince ??= h.t;
  return true;
}

/** Depósito 1 (15 nov 11:45 hora de México): durante el cierre previo el DCA de NVDAc tomó $10.00 USDC de la wallet, así que la
 *  re-apertura usó $39.59 (no $49.59) y el depósito $49.97. El capital nuevo real de la espejo fue $39.97: corrige una sola vez
 *  lo depositado y la base del resultado (si no, aparecería una pérdida de $10 que no existe). */
export function fixDeposit1115(s) {
  const d = (s.depositLog ?? []).find((x) => x.tx === "0x1b9aabfb7950c98b9fff9137914ab0a81c86d001cca406c5bf8731211f83be28");
  if (!d || d.fixed) return false;
  d.fixed = true; d.usd = +(d.usd - 10).toFixed(6); s.depositedUsd = +((s.depositedUsd ?? 0) - 10).toFixed(6);
  if (s.entry) { s.entry.usd = +(s.entry.usd - 10).toFixed(2); s.baseUsd = s.entry.usd; }
  if (s.base) s.base.equity -= 10;
  return true;
}

/** "bb5:31:0x…@bb5-1220" → { who, usd, dest, tag } o null (pura). */
export function parseLiveOnce(v) {
  const m = String(v ?? "").trim().match(/^([a-z0-9-]+):(\d+(?:\.\d+)?):(0x[0-9a-fA-F]{40})@([A-Za-z0-9_.-]+)$/);
  if (!m) return null;
  const usd = Number(m[2]);
  if (!(usd >= 5 && usd <= 500)) return null;
  return { who: m[1].toLowerCase(), usd, dest: ethers.getAddress(m[3].toLowerCase()), tag: m[4] };
}

export class NeutralLp2 {
  /** peer: instancia de la v1 (NeutralLp); si existe se usa su proveedor, que ya maneja RPC privados y cambio por fallas. */
  constructor({ executor, provider, store, diag, peer, arcadia, beefy, lives }) {
    this.x = executor; this._p = provider; this.store = store; this.diag = diag; this.peer = peer ?? null;
    this._lives = lives ?? null; // fondeo de lives (livefund.mjs): destino del depósito con NLP_ADD_TO=techo-lento|bb7 (Jose 2026-12-10)
    this._beefy = beefy ?? null; // lp-beefy-op (instancia o función): destino del depósito con NLP_ADD_TO=beefy-op (Jose 2026-12-08)
    this._arcadia = arcadia ?? null; // lp-neutral3 (instancia o función que la devuelve): destino del depósito con NLP_ADD_TO=arcadia
    this.cfg = {
      tag: process.env.NLP2_OPEN || null,
      usd: Number(process.env.NLP2_USD ?? 50),
      a: Number(process.env.NLP2_XLEND_LTV ?? process.env.NLP_COMET_LTV ?? 0.78),
      r: Number(env("REVERT_LTV", 0.725)),
      rangePct: Number(env("RANGE_PCT", 2)),
      outMin: Number(env("RECENTER_OUT_MIN", 30)), // 2026-11-14: 60 → 30
      cooldownMin: Number(env("RECENTER_COOLDOWN_MIN", 30)),
      revertTrigger: Number(env("REVERT_TRIGGER", 1.04)),
      xlendTrigger: Number(process.env.NLP2_XLEND_TRIGGER ?? process.env.NLP_COMET_TRIGGER ?? 1.05),
      revertTarget: Number(env("REVERT_TARGET", 1.075)),
      xlendTarget: Number(process.env.NLP2_XLEND_TARGET ?? process.env.NLP_COMET_TARGET ?? 1.09),
      revertFloor: Number(env("REVERT_FLOOR", 1.045)),
      xlendFloor: Number(process.env.NLP2_XLEND_FLOOR ?? process.env.NLP_COMET_FLOOR ?? 1.06),
      emergency: Number(env("EMERGENCY", 1.025)),
      everyS: Math.max(15, Number(env("EVERY_S", 60))),
      slipBps: Number(env("SLIP_BPS", 80)),
      minEth: ethers.parseEther(String(env("MIN_ETH", "0.002"))),
      close: process.env.NLP2_CLOSE || null, // etiqueta: cierra todo y deja USDC/WETH/cbBTC en la wallet
      finishClose: process.env.NLP2_FINISH_CLOSE || null, // etiqueta: termina un cierre que quedó a medias (NFT ya fuera de Revert) y saca todo a la wallet
      compoundUsd: Number(env("COMPOUND_USD", 10)), // comisiones por cobrar que disparan el re-apalancamiento (0 = apagado)
      compoundCooldownMin: Number(env("COMPOUND_COOLDOWN_MIN", 10)),
      addUsd: Number(process.env.NLP2_ADD_USD ?? 0), // depósito periódico de capital (0 = apagado)
      addEveryH: Number(process.env.NLP2_ADD_EVERY_H ?? 24),
      addMinUsd: Number(process.env.NLP2_ADD_MIN_USD ?? 20), // si la wallet tiene menos que el depósito completo, mete lo que haya desde este mínimo
      addWaitH: Number(process.env.NLP2_ADD_WAIT_H ?? 4), // cuánto espera el depósito a que el fondeo complete el objetivo
      addOwedMaxUsd: Number(process.env.NLP2_ADD_OWED_MAX_USD ?? process.env.NLP2_ADD_USD ?? 0), // tope de lo que se arrastra de días anteriores
      addTo: String(process.env.NLP_ADD_TO ?? "espejo").trim().toLowerCase(), // a cuál va el depósito del día: "espejo", "original", "arcadia", "beefy-op", "techo-lento", "bb7" (lives, 2026-12-10) o "todas" (2026-12-14), "bb5" o "agotamiento" (2026-12-27), "tijera-nr" (2026-12-29) (regla de Jose 2026-11-17: a la que vaya ganando; arcadia desde 2026-11-30)
      addFrom: String(process.env.NLP_ADD_FROM ?? "").trim().toLowerCase(), // de dónde sale el dinero del depósito del día: "" = wallet y fondeo; "arcadia" = se retira de la arcadia (Jose 2026-12-09)
      newManager: process.env.NLP2_NEW_MANAGER || null, // etiqueta: sin posición abierta, despliega el contrato de esta versión
    };
    this.busy = false; this.timer = null; this.lastLine = 0; this.lastRates = 0; this.lastRateAlert = 0;
  }
  get provider() { return this.peer?.provider ?? this._p; }
  set provider(p) { this._p = p; }
  get me() { return this.x?.wallet?.address; }
  get canCompound() { return !!this.s?.canCompound && this.s.managerVer === ART.version; }
  get live() { return this.x?.mode === "live" && !!this.me; }
  /** Objetivo del próximo depósito: el monto diario + lo que quedó debiendo. */
  get addTarget() { return +(this.cfg.addUsd + (this.s?.addOwedUsd ?? 0)).toFixed(2); }
  /** USDC de la wallet apartado para el próximo depósito (0 si no hay depósitos periódicos o la posición no los recibe). */
  reserveUsd() {
    if (this.closedDeposits) return CLOSED_RESERVE_USD; // espejo cerrada: lo que devolvió queda para los depósitos del día (nadie más lo gasta)
    return this.cfg.addUsd > 0 && this.s?.tokenId && !this.s.closed && this.canCompound ? this.addTarget : 0;
  }
  /** Espejo cerrada pero el calendario del depósito sigue (Jose, 19 dic 2026: "cerrarlo y que empiece a depositar $50 diarios al que
   *  esté en primer lugar"): el USDC que devolvió el cierre se queda en la wallet y sale de ahí $50 al día al destino NLP_ADD_TO. */
  get closedDeposits() { return !!(this.s?.closed && this.cfg.addUsd > 0 && this.cfg.addTo !== "espejo" && this.canCompound); }

  async init() {
    this.s = (await this.store.get("nlp2")) ?? { runs: {}, tokenId: null, events: [], actions: 0, recenters: 0, transfers: 0, deleverages: 0 };
    if (process.env.NLP2_MANAGER_ADDRESS && !this.s.oldManagers?.length) this.s.manager = process.env.NLP2_MANAGER_ADDRESS;
    backfillFirstRecenter(this.s);
    if (this.cfg.addUsd > 0 && this.s.addOwedUsd === undefined) {
      this.s.addOwedUsd = owedFromLog(this.s.depositLog, this.cfg.addUsd, this.cfg.addOwedMaxUsd);
      if (this.s.addOwedUsd > 0) await this.diag(`lp-neutral2: depósitos anteriores quedaron $${this.s.addOwedUsd.toFixed(2)} por debajo de $${this.cfg.addUsd} al día · se reponen en el siguiente depósito (objetivo $${this.addTarget})`);
    }
    if (fixDeposit1115(this.s)) await this.diag(`lp-neutral2: corrección del depósito 1 · el DCA de NVDAc tomó $10.00 de la wallet durante el cierre, así que el capital nuevo real fue $${this.s.depositLog[0].usd.toFixed(2)} · depositado en total $${this.s.entry?.usd}`);
  }
  /** Contrato nuevo (una vez por etiqueta y solo sin posición abierta): olvida el anterior para que ensureManager despliegue esta versión. */
  async renewManager() {
    const tag = this.cfg.newManager, run = `mgr:${tag}`;
    if (!tag || this.s.runs[run]?.done || (this.s.tokenId && !this.s.closed)) return;
    if (this.s.manager) this.s.oldManagers = [...(this.s.oldManagers ?? []), this.s.manager];
    this.s.oldManagers ??= ["-"]; // desde aquí manda el contrato desplegado, no la variable *_MANAGER_ADDRESS
    this.s.manager = null; this.s.managerTries = 0; this.s.canCompound = false; this.s.runs[run] = { done: true };
    await this.note(`NLP2_NEW_MANAGER=${tag}: se despliega el contrato nuevo (${ART.version}, re-apalanca comisiones)${this.s.oldManagers.at(-1) !== "-" ? ` · anterior ${this.s.oldManagers.at(-1)}` : ""}`);
    await this.ensureManager();
  }
  async save() { this.s.updatedAt = Date.now(); await this.store.set("nlp2", this.s); }
  async note(m) { this.s.events.unshift({ t: Date.now(), m }); this.s.events.length = Math.min(this.s.events.length, 80); await this.diag(`lp-neutral2: ${m}`); }
  start() {
    if (this.timer) return;
    const run = () => this.tick().catch((e) => this.note(`error ${(e.shortMessage || e.message || String(e)).slice(0, 180)}`).catch(() => {}));
    this.timer = setInterval(run, this.cfg.everyS * 1000);
    setTimeout(run, 20_000); // después del primer ciclo de la v1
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

  async tick() {
    if (this.busy || !this.live) return;
    this.busy = true;
    try {
      await this.ensureManager();
      if (this.cfg.finishClose && this.s.tokenId && !this.s.closed && !this.s.runs[`finish:${this.cfg.finishClose}`]?.done) { await this.finishClose(this.cfg.finishClose); if (!this.s.closed) return; }
      if (this.cfg.close && this.s.tokenId && !this.s.closed && !this.s.runs[`close:${this.cfg.close}`]?.done) { await this.closeAll(this.cfg.close); if (!this.s.closed) return; }
      await this.renewManager();
      if (this.s.closed && this.cfg.tag && !this.s.runs[this.cfg.tag]?.done) {
        this.s.baseUsd ??= this.s.entry?.usd ?? this.cfg.usd;
        this.s.history = [...(this.s.history ?? []), { t: Date.now(), from: this.s.tokenId, to: null, why: "cierre para reabrir" }].slice(-50);
        this.s.tokenId = null; this.s.closed = false; this.s.outSince = null; this.s.minRevert = undefined; this.s.minXlend = undefined; this.s.last = null; this.s.reopen = true;
      }
      if (this.cfg.tag && !this.s.runs[this.cfg.tag]?.done && !this.s.tokenId) await this.open(this.cfg.tag);
      if (this.s.tokenId && !this.s.closed) await this.monitor();
      else if (this.s.closed) await this.depositWhileClosed();
    } finally { this.busy = false; await this.save().catch(() => {}); }
  }

  // ---------------------------------------------------------------- lecturas
  async prices(bt, p) {
    const o = bt != null ? { blockTag: bt } : {};
    const e = await this.c(NLP.ETHUSD_POOL, p).slot0(o), s = await this.c(NLP.POOL, p).slot0(o);
    const se = Number(e.sqrtPriceX96) / 2 ** 96, sp = Number(s.sqrtPriceX96) / 2 ** 96;
    const eth = se * se * 1e12, px = sp * sp; // px = cbBTC crudo por WETH crudo
    return { eth, btc: eth / (px * 1e10), px, sqrtP: sp, tick: Number(s.tick) };
  }
  /** Tasas de préstamo variables de XLend en % anual (palabra 4 de getReserveData, en ray). */
  async rates() {
    const one = async (asset) => {
      const d = await this.provider.call({ to: NLP2.XPOOL, data: "0x35ea6a75" + asset.slice(2).toLowerCase().padStart(64, "0") });
      return Number(BigInt("0x" + d.slice(2 + 64 * 4, 2 + 64 * 5))) / 1e25;
    };
    return { weth: await one(NLP.WETH), btc: await one(NLP.CBBTC) };
  }
  /** Lee la posición (opcional: otra NFT, un bloque pasado y otro proveedor). El capital se valúa todo a precio del pool:
   *  LP (rango + comisiones por cobrar) − deuda Revert + colateral XLend − deudas WETH y cbBTC. Revert y XLend solo dan las saludes. */
  async read(id = this.s.tokenId, bt, p) {
    const o = bt != null ? { blockTag: bt } : {}, m = this.s.manager, pr = await this.prices(bt, p);
    const li = await this.c(NLP.VAULT, p).loanInfo(id, o);
    const pos = await this.c(NLP.NPM, p).positions(id, o);
    const acct = await this.c(NLP2.XPOOL, p).getUserAccountData(m, o);
    const aUsdc = Number(await this.c(NLP2.A_USDC, p).balanceOf(m, o)) / 1e6;
    const d0 = await this.c(NLP2.DEBT_WETH, p).balanceOf(m, o), d1 = await this.c(NLP2.DEBT_CBBTC, p).balanceOf(m, o);
    const f = await this.pendingFees(id, bt, p).catch(() => null);
    const debtUsd = Number(d0) / 1e18 * pr.eth + Number(d1) / 1e8 * pr.btc; // a precio del pool, como la v1
    const x = {
      rColl: Number(li.collateralValue) / 1e6, rDebt: Number(li.debt) / 1e6, rValue: Number(li.fullValue) / 1e6,
      xColl: Number(acct.totalCollateralBase) / 1e8, xDebt: Number(acct.totalDebtBase) / 1e8, lt: Number(acct.currentLiquidationThreshold) / 1e4 || 0.85, // a precio del oráculo de XLend
      aUsdc, d0, d1, debtUsd,
    };
    const h = { revert: x.rDebt > 0 ? x.rColl / x.rDebt : Infinity, xlend: acct.totalDebtBase > 0n ? Number(acct.healthFactor) / 1e18 : Infinity };
    const inRange = pr.tick >= Number(pos.tickLower) && pr.tick < Number(pos.tickUpper);
    const am = amountsFor(Number(pos.liquidity), pr.sqrtP, Number(pos.tickLower), Number(pos.tickUpper));
    const net = netExposure({ x0: am.a0, x1: am.a1, d0: Number(d0), d1: Number(d1), eth: pr.eth, btc: pr.btc });
    const lp = lpAtPool(am, f, pr), lpValue = lp.fees != null ? lp.value : x.rValue; // sin lectura de comisiones: el valor de Revert (ya las incluye)
    return { ...x, h, pr, pos, li, am, net, inRange, lpValue, feesUsd: lp.fees, equity: lpValue - x.rDebt + aUsdc - debtUsd, equityRevert: x.rValue - x.rDebt + aUsdc - debtUsd };
  }
  async pendingFees(id, bt, p = this.provider) {
    return p.call({ from: NLP.VAULT, to: NLP.NPM, data: I.encodeFunctionData("collect", [{ tokenId: id, recipient: NLP.VAULT, amount0Max: MAX128, amount1Max: MAX128 }]), ...(bt != null ? { blockTag: bt } : {}) }).then((d) => I.decodeFunctionResult("collect", d));
  }

  // ---------------------------------------------------------------- contrato
  async ensureManager() {
    if (this.s.manager || (this.s.managerTries ?? 0) >= 3 || !this.cfg.tag) return;
    try {
      const args = [this.me, NLP.VAULT, NLP.NPM, NLP.MORPHO, NLP.ROUTER, NLP2.XPOOL, NLP.USDC, NLP.WETH, NLP.CBBTC, NLP.FEE, NLP2.DEBT_WETH, NLP2.DEBT_CBBTC];
      const rc = await this.send("despliegue NeutralLpManagerV2", { data: ART.bytecode + M.encodeDeploy(args).slice(2) });
      this.s.manager = rc.contractAddress; this.s.canCompound = !!M.getFunction("compound"); this.s.managerVer = ART.version; await this.save();
      await this.note(`contrato NeutralLpManagerV2 (${ART.version}) en ${rc.contractAddress}`);
    } catch (e) { this.s.managerTries = (this.s.managerTries ?? 0) + 1; await this.note(`despliegue falló (${this.s.managerTries}/3) · ${(e.shortMessage || e.message).slice(0, 160)}`); }
  }

  async open(tag) {
    const run = (this.s.runs[tag] ??= { tries: 0 });
    if (!this.s.manager || run.tries >= 3) return;
    const have = Number(await this.c(NLP.USDC).balanceOf(this.me)) / 1e6;
    let C = have >= this.cfg.usd ? this.cfg.usd : have >= this.cfg.usd * 0.97 ? Math.floor(have * 100) / 100 : this.cfg.usd;
    if (have < C) { if (!run.waitNoted) { run.waitNoted = true; await this.note(`apertura ${tag}: esperando fondeo · USDC en wallet $${have.toFixed(2)} de $${C}`); } return; }
    run.tries++;
    try {
      const pr = await this.prices();
      // re-apertura tras un cierre: usa solo lo que devolvió el cierre; el USDC extra de la wallet es de los depósitos periódicos
      if (this.s.reopen && this.s.closeReturned > 0 && this.s.closeReturned < C) C = Math.floor(this.s.closeReturned * 100) / 100;
      const { V, F, A } = openSizing(C, this.cfg.a, this.cfg.r);
      const { lower, upper } = rangeTicks(pr.tick, this.cfg.rangePct, NLP.SPACING);
      const w0 = token0Share(pr.sqrtP, lower, upper);
      const { borrow0, borrow1 } = openBorrows(V, pr.eth, pr.btc, w0);
      const usdcIn = BigInt(Math.round(C * 1e6)), flash = BigInt(Math.floor(F * 1e6));
      const allow = await this.c(NLP.USDC).allowance(this.me, this.s.manager);
      if (allow < usdcIn) await this.send("approve USDC → NeutralLpManagerV2", { to: NLP.USDC, data: I.encodeFunctionData("approve", [this.s.manager, usdcIn]) });
      await this.note(`apertura ${tag}: $${C} propios · LP $${V.toFixed(2)} (WETH ${(w0 * 100).toFixed(0)} % / cbBTC) rango ticks [${lower}, ${upper}] ±${this.cfg.rangePct} % · XLend: colateral $${A.toFixed(2)}, deuda ${ethers.formatEther(borrow0)} WETH + ${ethers.formatUnits(borrow1, 8)} cbBTC · Revert: deuda $${F.toFixed(2)}`);
      await this.send(`apertura ${tag}: flash $${F.toFixed(2)} → XLend → WETH + cbBTC → LP → Revert → préstamo`, this.mgr("open", [{ usdcIn, borrow0, borrow1, tickLower: lower, tickUpper: upper, deadline: this.dl() }, flash]));
      this.s.tokenId = (await new ethers.Contract(this.s.manager, ART.abi, this.provider).tokenId()).toString();
      run.done = true; this.s.openedAt = this.s.reopen && this.s.openedAt ? this.s.openedAt : Date.now(); this.s.reopen = false; this.s.nftSince = Date.now();
      this.s.entry = { usd: this.s.baseUsd ?? C, put: C, eth: pr.eth, btc: pr.btc, V, F, A, t: Date.now() };
      await this.save();
      const r = await this.read();
      await this.note(`abierta #${this.s.tokenId} · LP $${r.lpValue.toFixed(2)} · Revert deuda $${r.rDebt.toFixed(2)} salud ${r.h.revert.toFixed(3)} · XLend colateral $${r.aUsdc.toFixed(2)} deuda ${(Number(r.d0) / 1e18).toFixed(6)} WETH + ${(Number(r.d1) / 1e8).toFixed(6)} cbBTC salud ${r.h.xlend.toFixed(3)} · capital $${r.equity.toFixed(2)}`);
    } catch (e) { await this.note(`apertura ${tag} falló (${run.tries}/3) · ${(e.shortMessage || e.message).slice(0, 200)}`); }
  }

  /** Pérdida impermanente medida desde el inicio común (ilsplit.mjs): solo lee eventos y precios, nunca envía nada. */
  async ilStep() {
    if (!this.s.base?.block) return;
    if (!(this.s.il?.v >= 2)) this.s.il = newIl(this.s.base.block); // la v3 solo cambia el bloque de inicio de la arcadia: la espejo conserva su lectura verificada
    const st = this.s.il, hist = this.s.history ?? [];
    const ids = [NLP2.OPEN_ID, this.s.tokenId, ...hist.flatMap((h) => [h.from, h.to])];
    if (await stepIl(st, this.provider, ids, hist.map((h) => h.from))) await this.note(st.incomplete ? `pérdida impermanente: SIN DATO · no se leyeron los cierres de ${st.incomplete.join(", ")} tras 3 lecturas` : `pérdida impermanente medida desde el inicio común (bloque ${st.from}): fija en ${st.closes} cierres de NFT $${st.fixed.toFixed(2)} · todos los re-centrados leídos · la abierta sale en cada línea`);
  }

  async monitor() {
    await this.ilStep();
    const r = await this.read(), id = this.s.tokenId, cfg = this.cfg;
    trackCapital(this.s);
    if (this.s.il) trackInterest(this.s.il, { t: Date.now(), actions: this.s.actions, id, parts: { d0: [Number(r.d0), r.pr.eth / 1e18, -1], d1: [Number(r.d1), r.pr.btc / 1e8, -1], rDebt: [r.rDebt, 1, -1], aUsdc: [r.aUsdc, 1, 1] } });
    const ilOpen = openIl(this.s.il, id, r.am, r.pr, Number(r.pos.liquidity));
    this.s.last = { ...(this.s.last?.rates ? { rates: this.s.last.rates } : {}), t: Date.now(), revert: r.h.revert, xlend: r.h.xlend, lp: r.lpValue, rDebt: r.rDebt, xColl: r.aUsdc, d0: Number(r.d0) / 1e18, d1: Number(r.d1) / 1e8, debtUsd: r.debtUsd, net: r.net, equity: r.equity, eth: r.pr.eth, btc: r.pr.btc, inRange: r.inRange, ticks: [Number(r.pos.tickLower), Number(r.pos.tickUpper)], tick: r.pr.tick, ilOpen, ilFixed: this.s.il?.fixed ?? null };
    // comisiones puras: lo que el LP tiene por cobrar (lectura on-chain), sin efecto de precio
    if (r.feesUsd != null) Object.assign(this.s.last, feeTotals(this.s, r.feesUsd, r.lpValue), { compounds: this.s.compounds ?? 0, deposits: this.s.deposits ?? 0, depositedUsd: this.s.depositedUsd ?? 0, avgCap: avgCapital(this.s) }); // por cobrar + cobradas, desde la apertura
    if (Date.now() - this.lastRates > 10 * 60_000) {
      try {
        this.s.last.rates = await this.rates(); this.lastRates = Date.now();
        const hi = Math.max(this.s.last.rates.weth, this.s.last.rates.btc);
        if (hi > NLP2.RATE_ALERT_PCT && Date.now() - this.lastRateAlert > 6 * 3600_000) { this.lastRateAlert = Date.now(); await this.note(`AVISO tasa de préstamo alta en XLend · WETH ${this.s.last.rates.weth.toFixed(2)} % · cbBTC ${this.s.last.rates.btc.toFixed(2)} % anual`); }
      } catch {}
    }
    this.s.minRevert = Math.min(this.s.minRevert ?? Infinity, r.h.revert); this.s.minXlend = Math.min(this.s.minXlend ?? Infinity, r.h.xlend);
    if (Date.now() - this.lastLine > 30 * 60_000) { this.lastLine = Date.now(); console.log(`${new Date().toISOString()} ${this.line()}`); }

    // 1) salud: traspasos entre los dos lados
    if (r.h.revert < cfg.revertTrigger) {
      const amt = xlendToRevertAmount(r, cfg.revertTarget, cfg.xlendFloor);
      if (amt >= 0.5) { await this.send(`salud Revert ${r.h.revert.toFixed(3)} (cripto bajó) → $${amt.toFixed(2)} de XLend a Revert`, this.mgr("xlendToRevert", [id, BigInt(Math.floor(amt * 1e6))])); this.s.transfers++; return; }
    }
    if (r.h.xlend < cfg.xlendTrigger) {
      const amt = revertToXlendAmount(r, cfg.xlendTarget, cfg.revertFloor);
      if (amt >= 0.5) { await this.send(`salud XLend ${r.h.xlend.toFixed(3)} (cripto subió) → $${amt.toFixed(2)} de Revert a XLend`, this.mgr("revertToXlend", [id, BigInt(Math.floor(amt * 1e6))])); this.s.transfers++; return; }
    }
    if (Math.min(r.h.revert, r.h.xlend) < cfg.emergency) { await this.deleverage(r, 0.25, `salud baja (Revert ${r.h.revert.toFixed(3)}, XLend ${r.h.xlend.toFixed(3)})`, r.h.xlend < r.h.revert); return; }

    // 2) rango
    if (!r.inRange) {
      if (!this.s.outSince) { this.s.outSince = Date.now(); await this.note(`fuera de rango (tick ${r.pr.tick}, rango [${r.pos.tickLower}, ${r.pos.tickUpper}]) · espera ${cfg.outMin} min`); }
    } else if (this.s.outSince) { await this.note(`volvió al rango tras ${((Date.now() - this.s.outSince) / 60_000).toFixed(0)} min · sin re-centrar`); this.s.outSince = null; }
    const due = !r.inRange && recenterDue(false, this.s.outSince, Date.now(), cfg.outMin);
    if (due && Date.now() - (this.s.lastRecenter ?? 0) > cfg.cooldownMin * 60_000) await this.recenter(r);
    // 2b) ancho del rango distinto del pedido (cambió NLP2_RANGE_PCT): re-centra al ancho nuevo, en rango y con el mismo enfriamiento
    else if (r.inRange && rangeWidthOff(Number(r.pos.tickLower), Number(r.pos.tickUpper), cfg.rangePct) && Date.now() - (this.s.lastRecenter ?? 0) > cfg.cooldownMin * 60_000) {
      const lo = Number(r.pos.tickLower), hi = Number(r.pos.tickUpper);
      await this.note(`ancho del rango [${lo}, ${hi}] (≈ ±${((1.0001 ** ((hi - lo) / 2) - 1) * 100).toFixed(1)} %) distinto del pedido ±${cfg.rangePct} % → re-centra al ancho nuevo`);
      await this.recenter(r);
    }
    // 3) depósito del día. Solo exige la espejo en rango (y sus comisiones leídas) cuando el dinero entra a la espejo;
    //    a cualquier otro destino (arcadia, beefy-op, live, todas) sale a su hora aunque la espejo esté fuera de rango
    //    (Jose, 17 dic 2026: "¿qué tiene que ver que la espejo esté dentro o fuera de rango si el depósito no va a la espejo?")
    else if (cfg.addUsd > 0 && (cfg.addTo !== "espejo" || (r.inRange && r.feesUsd != null)) && Date.now() - (this.s.addAt ?? 0) >= cfg.addEveryH * 3600_000) await this.addCapital(r);
    // 3b) ganancia realizada: comisiones por cobrar ≥ umbral → cobra y re-apalanca
    else if (cfg.compoundUsd > 0 && r.inRange && r.feesUsd != null && r.feesUsd >= cfg.compoundUsd) await this.compound(r);
    // envío a un live por la ruta barata ya empezado (quema hecha): sigue cada vuelta aunque la espejo esté fuera de rango
    if (this.liveInFlight()) await this.addToPeer(this.addTarget, 0, this.cheap.s.cur.who).catch((e) => this.note(`depósito a ${this.cheap.s.cur?.who}: error ${(e.shortMessage || e.message || String(e)).slice(0, 160)}`));
    if (!this.revertChecked) { this.revertChecked = true; await this.checkRevertValue(r.pr).catch((e) => this.note(`chequeo Revert falló · ${(e.shortMessage || e.message).slice(0, 120)}`)); }
    if (!this.s.base && !this.baseTried) { this.baseTried = true; await this.computeBase().catch((e) => this.note(`base del inicio común falló · ${(e.shortMessage || e.message).slice(0, 300)}`)); }
  }

  /** Base del inicio común: estado de las DOS posiciones en el bloque de la apertura de la espejo (13 nov 18:33 UTC), valuado igual
   *  que ahora (todo a precio del pool). Se calcula una vez en la cadena (requiere estado histórico) y queda guardada. */
  async computeBase() {
    const rpcs = [["en uso", this.provider], ...NLP.RPCS.map((u) => [new URL(u).host, new ethers.JsonRpcProvider(u, 8453, { staticNetwork: true })])];
    const errs = [];
    for (const [name, p] of rpcs) {
      try {
        const rc = await p.getTransactionReceipt(NLP2.OPEN_TX);
        if (!rc) throw new Error("sin recibo de la apertura");
        const B = rc.blockNumber, blk = await p.getBlock(B);
        const pack = (r) => ({ block: B, t: blk.timestamp * 1000, equity: r.equity, feesTotal: r.feesUsd ?? 0, equityRevert: r.equityRevert, lp: r.lpValue, eth: r.pr.eth, btc: r.pr.btc, rpc: name });
        const me = await this.read(NLP2.OPEN_ID, B, p);
        if (me.feesUsd == null) throw new Error("sin comisiones en el bloque histórico");
        const base = pack(me);
        let peerBase = null;
        if (this.peer?.s?.manager) { const po = await this.peer.read(NLP2.PEER_ID_AT_OPEN, B, p); if (po.feesUsd == null) throw new Error("sin comisiones de la original en el bloque histórico"); peerBase = pack(po); }
        this.s.base = base; await this.save();
        if (peerBase) { this.peer.s.base = peerBase; await this.peer.save?.(); }
        const d = new Date(base.t).toISOString().slice(0, 16).replace("T", " ");
        await this.note(`base del inicio común recalculada en la cadena (bloque ${B}, ${d} UTC, RPC ${name}) · ETH $${base.eth.toFixed(2)} BTC $${base.btc.toFixed(0)} · espejo: capital $${base.equity.toFixed(3)} a precio del pool (con el oráculo de Revert $${base.equityRevert.toFixed(3)}), comisiones $${base.feesTotal.toFixed(3)}${peerBase ? ` · original: capital $${peerBase.equity.toFixed(3)} a precio del pool (con el oráculo de Revert $${peerBase.equityRevert.toFixed(3)}), comisiones ganadas $${peerBase.feesTotal.toFixed(3)}` : " · original: sin dato"}`);
        return;
      } catch (e) { errs.push(`${name}: ${(e.shortMessage || e.message).slice(0, 70)}`); }
    }
    throw new Error(errs.join(" | "));
  }

  /** Una vez por arranque: ¿el valor del LP que da Revert (y que entra en el "capital") ya incluye las comisiones por cobrar?
   *  Compara el valor del oráculo de Revert con el capital del LP y con las comisiones, las dos a precio de ese oráculo. */
  async checkRevertValue(pr) {
    const vault = this.c(NLP.VAULT), oracle = this.c(await vault.oracle());
    const ids = [["espejo", this.s.tokenId], ["original", this.peer?.s?.tokenId]].filter(([, id]) => id);
    for (const [who, id] of ids) {
      const [li, gv, pos, f] = await Promise.all([vault.loanInfo(id), oracle.getValue(id, NLP.USDC), this.c(NLP.NPM).positions(id), this.pendingFees(id)]);
      const Q = 2 ** 96, p0 = Number(gv.price0X96) / Q, p1 = Number(gv.price1X96) / Q;
      const am = amountsFor(Number(pos.liquidity), pr.sqrtP, Number(pos.tickLower), Number(pos.tickUpper));
      const V = Number(gv.value) / 1e6, P = (am.a0 * p0 + am.a1 * p1) / 1e6, F = (Number(f[0]) * p0 + Number(f[1]) * p1) / 1e6, Fo = Number(gv.feeValue) / 1e6;
      const incl = Math.abs(V - (P + F)) < Math.abs(V - P);
      await this.note(`chequeo Revert ${who} #${id}: valor del LP $${V.toFixed(3)} (préstamo $${(Number(li.fullValue) / 1e6).toFixed(3)}) · capital del LP $${P.toFixed(3)} · comisiones por cobrar $${F.toFixed(3)} (oráculo $${Fo.toFixed(3)}) · valor − capital = $${(V - P).toFixed(3)} → el valor ${incl ? "SÍ" : "NO"} incluye las comisiones`);
    }
  }

  /** Re-apalanca la ganancia realizada: cobra las comisiones, las pasa a USDC y repite con ellas el ciclo de la apertura sobre la
   *  misma NFT (USDC + flash → XLend → WETH + cbBTC → más liquidez → Revert presta el flash). Prueba el apalancamiento máximo
   *  (k = 1) y, si las saludes esperadas quedan bajo su piso o no simula, una fracción menor. */
  /** Depósito periódico: USDC de la wallet (más lo que haya quedado en el contrato de un intento anterior) → contrato → compound(). */
  /** ¿Hay un envío a un live por la ruta barata a medio camino? Entonces no se pide fondeo ni se empieza otro: se sigue ese. */
  liveInFlight() { const c = this.cheap?.s?.cur; return !!(c && c.step !== "parado" && process.env.LIVE_DEP_RELAY !== "1"); }
  async addCapital(r) {
    if (this.liveInFlight()) return false; // lo avanza la vuelta (sin fondeo extra: la wallet ya no tiene lo quemado)
    const cfg = this.cfg, now = Date.now(), m = this.s.manager;
    if (now - (this.s.lastCompoundTry ?? 0) < cfg.compoundCooldownMin * 60_000) return false;
    if (!this.canCompound) { this.s.lastCompoundTry = now; if (now - (this.s.compoundNoteAt ?? 0) > 24 * 3600_000) { this.s.compoundNoteAt = now; await this.note(`depósito de $${cfg.addUsd}: este contrato es de la versión anterior y no puede agregar capital`); } return false; }
    const usdc = this.c(NLP.USDC), inMgr = Number(await usdc.balanceOf(m)) / 1e6;
    let inWallet = Number(await usdc.balanceOf(this.me)) / 1e6;
    const target = this.addTarget, dueAt = (this.s.addAt ?? 0) + cfg.addEveryH * 3600_000;
    // el dinero del depósito sale de otra posición (NLP_ADD_FROM): se retira una vez por depósito y luego sigue como siempre
    if (cfg.addFrom && cfg.addFrom !== cfg.addTo && this.s.addFromFor !== dueAt) {
      const took = await this.takeFrom(cfg.addFrom, Math.max(0, target - inMgr), dueAt);
      if (took === false) return false;
      if (took === true) inWallet = Number(await usdc.balanceOf(this.me)) / 1e6;
    }
    const have = inMgr + inWallet;
    // falta USDC en Base: el fondeo lo trae de otras cadenas (una acción por vuelta) y el depósito espera a que llegue
    if (have < target - 0.5 && this.fund) {
      if (this.s.addDueAt !== dueAt) { this.s.addDueAt = dueAt; this.s.addDueSeen = now; }
      const waited = now - (this.s.addDueSeen ?? now);
      if (waited < cfg.addWaitH * 3600_000) {
        // 10 min de gracia: el puente diario de Robinhood puede venir en camino
        const st = waited < 10 * 60_000 ? { pending: true } : await this.fund.step(dueAt, target - have).catch(async (e) => { await this.note(`fondeo: error ${(e.shortMessage || e.message || String(e)).slice(0, 160)}`); return { pending: true }; });
        if (st.pending) return false;
      } else if (!this.s.addWaitOverNoted || this.s.addWaitOverNoted !== dueAt) { this.s.addWaitOverNoted = dueAt; await this.note(`depósito: el fondeo no completó $${target} en ${cfg.addWaitH} h · entra con lo que hay ($${have.toFixed(2)})`); }
    }
    const amount = Math.min(target, have);
    if (amount < Math.min(cfg.addMinUsd, cfg.addUsd)) {
      if (now - (this.s.addWaitNoteAt ?? 0) > 6 * 3600_000) { this.s.addWaitNoteAt = now; await this.note(`depósito de $${target}: esperando fondeo · USDC en la wallet $${inWallet.toFixed(2)}${inMgr > 0.005 ? ` + $${inMgr.toFixed(2)} en el contrato` : ""} (mínimo $${cfg.addMinUsd})`); }
      return false;
    }
    // depósito del día dirigido a la original, a la arcadia o a la beefy-op: mismo calendario, mismo fondeo y misma cuenta de lo que queda debiendo
    if (cfg.addTo === "original" || cfg.addTo === "arcadia" || cfg.addTo === "beefy-op" || cfg.addTo === "techo-lento" || cfg.addTo === "bb7" || cfg.addTo === "todas" || cfg.addTo === "bb5" || cfg.addTo === "agotamiento" || cfg.addTo === "tijera-nr") {
      const done = await this.addToPeer(target, inWallet, cfg.addTo);
      if (done !== null) return done;
      // el destino no puede recibir y el depósito cae a la espejo: eso sí necesita la espejo en rango
      if (!r || this.s.closed || !r.inRange || r.feesUsd == null) { this.s.lastCompoundTry = now; return false; }
    }
    this.addTargetNow = target;
    // saludes esperadas con el apalancamiento más bajo de la lista: si ni así pasan, no mueve el dinero
    const z = compoundSizing(amount, cfg.a, cfg.r, 0.33), h = afterCompound({ rColl: r.rColl, rDebt: r.rDebt, rValue: r.rValue, hColl: r.xColl, hDebt: r.xDebt, lt: r.lt }, z, r.feesUsd);
    if (h.revert < cfg.revertFloor || h.hedge < cfg.xlendFloor) { this.s.lastCompoundTry = now; await this.note(`depósito de $${amount.toFixed(2)} pospuesto · las saludes esperadas quedan bajo su piso (Revert ${h.revert.toFixed(3)}, XLend ${h.hedge.toFixed(3)}) · reintenta en ${cfg.compoundCooldownMin} min`); return false; }
    // el contrato jala el USDC de la wallet dentro de compound() (approve + transferFrom, como en la apertura): la guardia de
    // retiros bloquea los transfer directos y así debe seguir
    const usdcIn = BigInt(Math.floor(Math.max(0, Math.min(inWallet, amount - inMgr)) * 1e6));
    if (usdcIn > 0n && (await usdc.allowance(this.me, m)) < usdcIn) await this.send("approve USDC → NeutralLpManagerV2", { to: NLP.USDC, data: I.encodeFunctionData("approve", [m, usdcIn]) });
    return this.compound(r, { extraUsd: inMgr + Number(usdcIn) / 1e6, usdcIn, force: true });
  }

  /** Toma `usd` de la posición `who` (NLP_ADD_FROM) y lo deja en la wallet para el depósito del día. true = tomado; false =
   *  pospuesto (reintenta tras el enfriamiento); null = no se pudo (sin retiro programado, sin capital o NLP2_ADD_WAIT_H horas
   *  sin lograrlo): el depósito sigue con la wallet y el fondeo de siempre. */
  async takeFrom(who, usd, dueAt) {
    const cfg = this.cfg, now = Date.now();
    if (this.s.addFromDue !== dueAt) { this.s.addFromDue = dueAt; this.s.addFromSeen = now; }
    const src = who === "arcadia" ? this.arcadia : null;
    if (!src?.withdrawToWallet || !(usd >= 1)) {
      this.s.addFromFor = dueAt;
      if (!(usd >= 1)) return null;
      if (now - (this.s.addFromNoteAt ?? 0) > 20 * 3600_000) { this.s.addFromNoteAt = now; await this.note(`depósito del día: NLP_ADD_FROM=${who} no puede retirar (solo está programada la arcadia) · se fondea con la wallet como siempre`); }
      return null;
    }
    this.s.lastCompoundTry = now;
    const res = await src.withdrawToWallet(usd, `depósito del día → ${cfg.addTo}`);
    if (res.ok) {
      this.s.addFromFor = dueAt; this.s.takenN = (this.s.takenN ?? 0) + 1; this.s.takenUsd = +((this.s.takenUsd ?? 0) + res.usd).toFixed(2);
      await this.save();
      await this.note(`depósito del día: $${res.usd.toFixed(2)} tomados de la ${who} (NLP_ADD_FROM=${who}) · tomados en total $${this.s.takenUsd.toFixed(2)} en ${this.s.takenN}`);
      this.s.lastCompoundTry = 0; // el depósito sigue en esta misma vuelta
      return true;
    }
    if (res.fatal || now - (this.s.addFromSeen ?? now) >= cfg.addWaitH * 3600_000) {
      this.s.addFromFor = dueAt;
      await this.note(`depósito del día: no se pudo tomar de la ${who} · ${res.why} · se fondea con la wallet como siempre`);
      return null;
    }
    await this.note(`depósito del día: tomar $${usd.toFixed(2)} de la ${who} pospuesto · ${res.why} · reintenta en ${cfg.compoundCooldownMin} min`);
    return false;
  }

  get beefy() { return typeof this._beefy === "function" ? this._beefy() : this._beefy; }
  get lives() { return typeof this._lives === "function" ? this._lives() : this._lives; }
  /** Destino live de perpetuos como "par" del depósito: manda el USDC de la wallet por Relay a su cuenta de Hyperliquid. */
  livePeer(who) {
    const lf = this.lives;
    // ruta barata (Jose 2026-12-10: Relay cobra ~$1.23 fijos por envío, "es demasiado"): CCTP de Circle a Arbitrum + Bridge2 + usdSend
    if (this.cheap && process.env.LIVE_DEP_RELAY !== "1") {
      const dest = lf?.liveDest?.(who);
      if (!dest) return { depositFromWallet: async () => ({ ok: false, why: `no sé la cuenta de Hyperliquid de ${who} (falta FUND_LIVES en el worker)`, fatal: true }) };
      return { depositFromWallet: async (usd) => { const r = await this.cheap.deposit(who, dest, usd); return r.hold ? { ...r, sent: true, fatal: true } : r; } };
    }
    if (!lf?.depositToLive) return { depositFromWallet: async () => ({ ok: false, why: "el fondeo de lives no está activo (falta FUND_LIVES en el worker)", fatal: true }) };
    return { depositFromWallet: (usd) => lf.depositToLive(who, usd) };
  }
  get arcadia() { return typeof this._arcadia === "function" ? this._arcadia() : this._arcadia; }
  set arcadia(v) { this._arcadia = v; }

  /** Manda el depósito del día a la original, a la arcadia o a la beefy-op (`who`). true = hecho; false = pospuesto (reintenta); null = esa
   *  posición no puede recibir (contrato anterior o sin posición) y el depósito entra a la espejo, con aviso. */
  async addToPeer(target, inWallet, who = "original") {
    const live = who === "techo-lento" || who === "bb7" || who === "todas" || who === "bb5" || who === "agotamiento" || who === "tijera-nr";
    const cfg = this.cfg, now = Date.now(), p = live ? this.livePeer(who) : who === "arcadia" ? this.arcadia : who === "beefy-op" ? this.beefy : this.peer;
    this.s.lastCompoundTry = now;
    const res = p?.depositFromWallet ? await p.depositFromWallet(Math.min(target, inWallet)) : { ok: false, why: `la ${who} no está activa`, fatal: true };
    if (!res.ok && res.sent) {
      // pudo haber salido dinero por el puente: nunca se repite ni se manda a otra posición; se da por hecho el día y se avisa
      this.s.addAt = Date.now(); await this.save();
      await this.note(`ALERTA depósito del día → ${who}: el puente falló después de enviar · ${res.why} · NO se repite: revisar a mano la cuenta de Hyperliquid`);
      return true;
    }
    if (res.ok) {
      // un envío retomado (el depósito de un día anterior que quedó parado) no reinicia el calendario del depósito del día
      if (!res.rescued) this.s.addAt = Date.now();
      const kN = who === "arcadia" ? "routed3" : who === "beefy-op" ? "routedOp" : live ? `routedL_${who}` : "routed", kU = who === "arcadia" ? "routedUsd3" : who === "beefy-op" ? "routedUsdOp" : live ? `routedUsdL_${who}` : "routedUsd";
      this.s[kN] = (this.s[kN] ?? 0) + 1; this.s[kU] = (this.s[kU] ?? 0) + res.usd;
      const short = target - res.usd;
      this.s.addOwedUsd = short >= 0.5 ? +Math.min(cfg.addOwedMaxUsd, short).toFixed(2) : 0;
      await this.save();
      await this.note(`depósito del día → ${who}: $${res.usd.toFixed(2)} (NLP_ADD_TO=${who}) · enviados a la ${who} en total $${this.s[kU].toFixed(2)} en ${this.s[kN]}${this.s.addOwedUsd > 0 ? ` · quedan $${this.s.addOwedUsd.toFixed(2)} por reponer en el siguiente` : ""}`);
      return true;
    }
    if (res.fatal || /no tiene posición/.test(res.why)) {
      if (now - (this.s.routeNoteAt ?? 0) > 20 * 3600_000) { this.s.routeNoteAt = now; await this.note(`depósito del día: le tocaba a la ${who}, pero ${res.why} · entra a la espejo`); }
      return null;
    }
    if (res.inFlight) {
      // ya salió de la wallet (quemado en Base): va en camino; se avisa una vez por paso, no cada minuto
      const k = `${who}:${res.why}`;
      if (this.s.inFlightNote !== k) { this.s.inFlightNote = k; await this.save(); await this.note(`depósito del día → ${who} en camino (ya salió de la wallet) · ${res.why}`); }
      return false;
    }
    await this.note(`depósito del día → ${who} pospuesto (el USDC sigue en la wallet) · ${res.why} · reintenta en ${cfg.compoundCooldownMin} min`);
    return false;
  }

  async compound(r, { extraUsd = 0, usdcIn = 0n, force = false } = {}) {
    const id = this.s.tokenId, cfg = this.cfg, now = Date.now();
    if (!force && now - (this.s.lastCompoundTry ?? 0) < cfg.compoundCooldownMin * 60_000) return false;
    this.s.lastCompoundTry = now;
    if (!this.canCompound) {
      if (now - (this.s.compoundNoteAt ?? 0) > 24 * 3600_000) { this.s.compoundNoteAt = now; await this.note(`comisiones por cobrar $${r.feesUsd.toFixed(2)} ≥ $${cfg.compoundUsd}: este contrato es de la versión anterior y no puede re-apalancar · hace falta abrir la posición con el contrato nuevo (NLP2_NEW_MANAGER)`); }
      return false;
    }
    try {
      const C = extraUsd + r.feesUsd * (1 - COMPOUND_HAIRCUT); // el USDC que ya está en el contrato (depósito) entra completo
      const minUsdcOut = BigInt(Math.max(0, Math.floor((extraUsd + r.feesUsd * (1 - cfg.slipBps / 1e4 - COMPOUND_HAIRCUT)) * 1e6) - 2));
      const w0 = token0Share(r.pr.sqrtP, Number(r.pos.tickLower), Number(r.pos.tickUpper));
      let why = "las saludes esperadas quedan bajo su piso";
      for (const k of [1, 0.66, 0.33]) {
        const z = compoundSizing(C, cfg.a, cfg.r, k);
        const h = afterCompound({ rColl: r.rColl, rDebt: r.rDebt, rValue: r.rValue, hColl: r.xColl, hDebt: r.xDebt, lt: r.lt }, z, r.feesUsd);
        if (h.revert < cfg.revertFloor || h.hedge < cfg.xlendFloor) continue;
        const { borrow0, borrow1 } = openBorrows(z.V, r.pr.eth, r.pr.btc, w0);
        const tx = this.mgr("compound", [{ tokenId: id, usdcIn, borrow0, borrow1, minUsdcOut, deadline: this.dl() }, BigInt(Math.floor(z.F * 1e6))]);
        try { await this.sim(tx); } catch (e) { why = `no simuló (${(e.shortMessage || e.message || String(e)).slice(0, 100)})`; continue; }
        const rc = await this.send(`${extraUsd > 0 ? `depósito de $${extraUsd.toFixed(2)} + ` : ""}re-apalanca: cobra $${r.feesUsd.toFixed(2)} de comisiones → LP +$${z.V.toFixed(2)} · Revert +$${z.F.toFixed(2)} · XLend colateral +$${z.A.toFixed(2)} (apalancamiento ${(k * 100).toFixed(0)} % del máximo)`, tx);
        const got = recordCollected(this.s, { from: id, rc, eth: r.pr.eth, btc: r.pr.btc });
        this.s.compoundedUsd = (this.s.compoundedUsd ?? 0) + (got ? this.s.feeLog.at(-1).usd : r.feesUsd);
        if (extraUsd > 0) {
          // el depósito es capital nuevo: sube lo depositado y la base del resultado; no es ganancia
          trackCapital(this.s);
          this.s.deposits = (this.s.deposits ?? 0) + 1; this.s.depositedUsd = (this.s.depositedUsd ?? 0) + extraUsd; this.s.addAt = Date.now();
          if (this.s.entry) { this.s.entry.usd = +(this.s.entry.usd + extraUsd).toFixed(2); this.s.baseUsd = this.s.entry.usd; }
          if (this.s.base) this.s.base.equity += extraUsd;
          (this.s.depositLog ??= []).push({ t: Date.now(), usd: extraUsd, tx: rc.hash }); this.s.depositLog = this.s.depositLog.slice(-60);
          // lo que faltó contra el objetivo del día se arrastra al siguiente depósito (con tope); menos de $0.50 no se persigue
          const short = (this.addTargetNow ?? cfg.addUsd) - extraUsd;
          this.s.addOwedUsd = short >= 0.5 ? +Math.min(cfg.addOwedMaxUsd, short).toFixed(2) : 0; this.addTargetNow = null;
        } else this.s.compounds = (this.s.compounds ?? 0) + 1;
        await this.save();
        const n = await this.read();
        await this.note(`${extraUsd > 0 ? `depósito ${this.s.deposits} hecho: $${extraUsd.toFixed(2)} · depositado en total $${this.s.entry?.usd}${this.s.addOwedUsd > 0 ? ` · quedan $${this.s.addOwedUsd.toFixed(2)} por reponer en el siguiente` : ""}` : `re-apalancado (${this.s.compounds})`} · antes: LP $${r.lpValue.toFixed(2)} salud Revert ${r.h.revert.toFixed(3)} XLend ${r.h.xlend.toFixed(3)} capital $${r.equity.toFixed(2)} · después: LP $${n.lpValue.toFixed(2)} salud Revert ${n.h.revert.toFixed(3)} XLend ${n.h.xlend.toFixed(3)} capital $${n.equity.toFixed(2)} · neto ETH $${n.net.eth.toFixed(2)} BTC $${n.net.btc.toFixed(2)} · re-apalancado en total $${this.s.compoundedUsd.toFixed(2)}`);
        return true;
      }
      await this.note(`${extraUsd > 0 ? `depósito de $${extraUsd.toFixed(2)} pospuesto (el USDC sigue en la wallet)` : "re-apalancamiento pospuesto"} · ${why} · reintenta en ${cfg.compoundCooldownMin} min`);
    } catch (e) { await this.note(`${extraUsd > 0 ? `depósito de $${extraUsd.toFixed(2)} falló (el USDC sigue en la wallet)` : "re-apalancamiento falló"} · ${(e.shortMessage || e.message).slice(0, 180)} · reintenta en ${cfg.compoundCooldownMin} min`); }
    return false;
  }

  async recenter(r) {
    const id = this.s.tokenId, cfg = this.cfg;
    this.s.lastRecenter = Date.now();
    try {
      const fees = await this.pendingFees(id).catch(() => [0n, 0n]);
      const x0 = r.am.a0 + Number(fees[0]), x1 = r.am.a1 + Number(fees[1]);
      const { lower, upper } = rangeTicks(r.pr.tick, cfg.rangePct, NLP.SPACING);
      const sw = rebalanceSwap(x0, x1, r.pr.sqrtP, lower, upper, cfg.slipBps);
      const flash = r.li.debt * 1003n / 1000n + 10n;
      const args = { tokenId: id, tickLower: lower, tickUpper: upper, sellToken0: sw.sellToken0, swapAmountIn: sw.amountIn, swapMinOut: sw.minOut, deadline: this.dl() };
      const rc = await this.send(`re-centra #${id} → ticks [${lower}, ${upper}] (WETH en BTC ${(r.pr.px * 1e10).toFixed(6)})`, this.mgr("recenter", [args, flash]));
      const nid = (await new ethers.Contract(this.s.manager, ART.abi, this.provider).tokenId()).toString();
      this.s.history = [...(this.s.history ?? []), { t: Date.now(), from: id, to: nid }].slice(-50);
      const got = recordCollected(this.s, { from: id, rc, eth: r.pr.eth, btc: r.pr.btc });
      this.s.tokenId = nid; this.s.recenters++; this.s.outSince = null;
      await this.save();
      const n = await this.read();
      await this.note(`re-centrado: nueva #${nid} · salud Revert ${n.h.revert.toFixed(3)} XLend ${n.h.xlend.toFixed(3)} · capital $${n.equity.toFixed(2)}${got ? ` · comisiones cobradas ${ethers.formatEther(got.fee0)} WETH + ${ethers.formatUnits(got.fee1, 8)} cbBTC ($${this.s.feeLog.at(-1).usd.toFixed(3)}), reinvertidas en la NFT nueva · cobradas en total $${this.s.feesCollectedUsd.toFixed(3)}` : " · comisiones cobradas: no se encontraron en el recibo"}`);
    } catch (e) { await this.note(`re-centrado falló · ${(e.shortMessage || e.message).slice(0, 180)} · reintenta tras el enfriamiento`); }
  }

  /** Reduce todo en proporción `frac` (LP, deuda Revert, deudas de XLend con las monedas retiradas, colateral XLend).
   *  xlendWeak: retira de XLend solo lo del flash (baja la deuda más que el colateral → sube la salud de XLend);
   *  si no, retira la fracción del colateral y el sobrante repaga Revert (sube la salud de Revert). */
  async deleverage(r, frac, why, xlendWeak = false) {
    const id = this.s.tokenId;
    const liq = BigInt(Math.floor(Number(r.pos.liquidity) * frac));
    const flash = BigInt(Math.floor(r.rDebt * frac * 1e6));
    const withdraw = xlendWeak ? flash * 1002n / 1000n + 1n : BigInt(Math.floor(r.aUsdc * frac * 1e6));
    for (const k of xlendWeak ? [1, 1.05, 1.1] : [1, 0.9, 0.8]) {
      const tx = this.mgr("deleverage", [{ tokenId: id, liquidity: liq, withdrawUsdc: BigInt(Math.floor(Number(withdraw) * k)), sellToken0: false, swapAmountIn: 0n, swapMinOut: 0n, close: false, deadline: this.dl() }, flash]);
      try { await this.sim(tx); } catch { continue; }
      await this.send(`${why}: desapalanca ${(frac * 100).toFixed(0)} % con flashloan`, tx); this.s.deleverages++; return true;
    }
    await this.note(`${why}: el desapalancamiento no simuló`); return false;
  }

  // ---------------------------------------------------------------- retiro parcial a la wallet (fondeo de los live, 2026-12-09)
  /** Desapalancamiento del retiro: fracción `frac` de la liquidez, flash = esa fracción de la deuda de Revert, y de XLend sale solo
   *  lo del flash (×1.002 + 1: lo que sobra repaga Revert dentro del contrato). Respaldo: un poco más de USDC de XLend. */
  withdrawDeleverageTxs(r, frac) {
    const id = this.s.tokenId, liq = BigInt(Math.floor(Number(r.pos.liquidity) * frac));
    const flash = r.li.debt * BigInt(Math.round(frac * 1e9)) / 1_000_000_000n;
    return [1.002, 1.05, 1.1].map((k) => ({ k, flash, tx: this.mgr("deleverage", [{ tokenId: id, liquidity: liq, withdrawUsdc: flash * BigInt(Math.round(k * 1000)) / 1000n + 1n, sellToken0: false, swapAmountIn: 0n, swapMinOut: 0n, close: false, deadline: this.dl() }, flash]) }));
  }
  planFor(r, usd) { return withdrawPlan2({ equity: r.equity, rDebt: r.rDebt, xColl: r.xColl, xDebt: r.xDebt, lt: r.lt }, usd); }
  /** Revisa (sin tocar nada) si se puede retirar `usd` ahora: condiciones, plan y eth_call del desapalancamiento. */
  async rehearseWithdraw(usd) {
    if (!this.live || !this.s?.tokenId || !this.s?.manager || this.s.closed) return { ok: false, fatal: true, why: "la espejo no tiene posición abierta" };
    const r = await this.read(), cfg = this.cfg;
    if (!r.inRange) return { ok: false, why: "la espejo está fuera de rango" };
    if (r.h.revert < cfg.revertTrigger || r.h.xlend < cfg.xlendTrigger) return { ok: false, why: `las saludes de la espejo están bajo su disparador (Revert ${r.h.revert.toFixed(3)}, XLend ${r.h.xlend.toFixed(3)})` };
    const plan = this.planFor(r, usd);
    if (!plan.ok) return plan;
    if (plan.hx < cfg.xlendFloor) return { ok: false, why: `salud de XLend esperada ${plan.hx.toFixed(3)}, bajo su piso ${cfg.xlendFloor}` };
    let last = null;
    for (const t of this.withdrawDeleverageTxs(r, plan.frac)) {
      try { await this.sim(t.tx); return { ok: true, r, plan, k: t.k, tx: t.tx, text: `reduce ${(plan.frac * 100).toFixed(2)} % de todo (flash $${plan.flash.toFixed(2)}, XLend ×${t.k}) y luego saca $${plan.X.toFixed(2)} de USDC de XLend; salud XLend esperada ${plan.hx.toFixed(3)} (ahora ${r.h.xlend.toFixed(3)}), Revert ${r.h.revert.toFixed(3)}; capital $${r.equity.toFixed(2)}` }; }
      catch (e) { last = e; }
    }
    return { ok: false, why: `el desapalancamiento no simula · ${(last?.shortMessage || last?.message || String(last)).slice(0, 140)}` };
  }
  /** Retiro de `usd` USDC a la wallet. Paso 1: desapalanca la fracción del plan. Paso 2: saca el USDC de XLend (xlendWithdraw) y lo
   *  manda a la wallet (sweep). Si el paso 2 falla, la siguiente llamada sigue desde ahí (no desapalanca dos veces). Lo depositado y la
   *  base del inicio común bajan exactamente lo que llegó a la wallet, así el resultado no cambia por el retiro.
   *  { ok, usd } | { ok: false, why, fatal? }. */
  async withdrawToWallet(usd, why = "retiro") {
    if (!this.live || !this.s?.tokenId || !this.s?.manager || this.s.closed) return { ok: false, fatal: true, why: "la espejo no tiene posición abierta" };
    if (this.busy) return { ok: false, why: "la espejo está ocupada" };
    this.busy = true;
    try {
      const m = this.s.manager, w = (this.s.wd ??= { n: 0, usd: 0, pending: null });
      let p = w.pending;
      if (p?.unconfirmed) {
        // el envío del paso 1 no confirmó: se decide por la deuda de Revert si de verdad se desapalancó (nunca se repite a ciegas)
        const r = await this.read();
        if (r.rDebt < p.rDebtBefore * (1 - p.frac / 2)) { p.unconfirmed = false; await this.save(); await this.note(`retiro: el desapalancamiento sí entró (deuda Revert $${p.rDebtBefore.toFixed(2)} → $${r.rDebt.toFixed(2)}) · sigue el paso 2`); }
        else { w.pending = null; await this.save(); return { ok: false, why: `el desapalancamiento del retiro no entró (deuda Revert sigue en $${r.rDebt.toFixed(2)}) · se reintenta desde el principio` }; }
      }
      if (!p) {
        this.busy = false; const h = await this.rehearseWithdraw(usd); this.busy = true; // rehearse no toma el candado
        if (!h.ok) return h;
        await this.note(`retiro de $${h.plan.X.toFixed(2)} (${why}): ensayo OK · ${h.text} · se envía`);
        p = w.pending = { usd, X: h.plan.X, frac: h.plan.frac, t: Date.now(), equityBefore: h.r.equity, lpBefore: h.r.lpValue, rDebtBefore: h.r.rDebt, unconfirmed: true };
        await this.save();
        await this.send(`retiro de $${h.plan.X.toFixed(2)} (${why}): desapalanca ${(h.plan.frac * 100).toFixed(2)} % con flashloan`, h.tx);
        p.unconfirmed = false; await this.save();
      }
      const usdc = this.c(NLP.USDC), amt = BigInt(Math.round(p.X * 1e6));
      const before = await usdc.balanceOf(this.me), inMgr = await usdc.balanceOf(m);
      if (inMgr < amt) await this.send(`retiro: $${(Number(amt - inMgr) / 1e6).toFixed(2)} de USDC de XLend`, this.mgr("xlendWithdraw", [NLP.USDC, amt - inMgr]));
      await this.send(`retiro: $${p.X.toFixed(2)} de USDC a la wallet`, this.mgr("sweep", [NLP.USDC, amt]));
      const got = Number((await usdc.balanceOf(this.me)) - before) / 1e6;
      trackCapital(this.s);
      if (this.s.entry) { this.s.entry.usd = +(this.s.entry.usd - got).toFixed(2); this.s.baseUsd = this.s.entry.usd; }
      if (this.s.base) this.s.base.equity -= got;
      w.n++; w.usd = +(w.usd + got).toFixed(2); w.pending = null; w.last = { t: Date.now(), usd: got, why };
      (w.log ??= []).push({ t: Date.now(), usd: got, why }); w.log = w.log.slice(-30);
      await this.save();
      const n = await this.read().catch(() => null);
      await this.note(`retiro ${w.n} hecho: $${got.toFixed(2)} a la wallet (${why}) · antes: capital $${p.equityBefore.toFixed(2)} LP $${p.lpBefore.toFixed(2)}${n ? ` · después: capital $${n.equity.toFixed(2)} LP $${n.lpValue.toFixed(2)} salud Revert ${n.h.revert.toFixed(3)} XLend ${n.h.xlend.toFixed(3)} · neto ETH $${n.net.eth.toFixed(2)} BTC $${n.net.btc.toFixed(2)}` : ""} · depositado en total $${this.s.entry?.usd} (retirado $${w.usd.toFixed(2)} en ${w.n})`);
      return { ok: true, usd: got };
    } catch (e) { return { ok: false, why: (e.shortMessage || e.message || String(e)).slice(0, 160) }; }
    finally { this.busy = false; await this.save().catch(() => {}); }
  }

  /** Espejo cerrada: sigue el depósito del día (mismo calendario, fondeo y cuenta de lo que queda debiendo) hacia NLP_ADD_TO,
   *  y avanza un envío a un live ya empezado. Con NLP_ADD_TO=espejo no hay a dónde mandarlo: lo avisa una vez al día. */
  async depositWhileClosed() {
    const cfg = this.cfg, now = Date.now();
    if (await this.liveOnce().catch((e) => { this.note(`envío único: error ${(e.shortMessage || e.message || String(e)).slice(0, 160)}`); return true; })) return;
    if (this.liveInFlight()) { await this.addToPeer(this.addTarget, 0, this.cheap.s.cur.who).catch((e) => this.note(`depósito a ${this.cheap.s.cur?.who}: error ${(e.shortMessage || e.message || String(e)).slice(0, 160)}`)); return; }
    if (!(cfg.addUsd > 0)) return;
    if (!this.closedDeposits) {
      if (now - (this.s.closedNoteAt ?? 0) > 20 * 3600_000) { this.s.closedNoteAt = now; await this.note(`cerrada · el depósito del día no sale: NLP_ADD_TO=${cfg.addTo} es la espejo (pon otro destino)`); }
      return;
    }
    const dueAt = (this.s.addAt ?? 0) + cfg.addEveryH * 3600_000;
    if (now - (this.s.closedLineAt ?? 0) > 3600_000) {
      this.s.closedLineAt = now;
      const usdc = Number(await this.c(NLP.USDC).balanceOf(this.me).catch(() => 0n)) / 1e6;
      await this.note(`cerrada${this.s.closeReturned != null ? ` · devolvió $${this.s.closeReturned.toFixed(2)}` : ""} · depósito del día → ${cfg.addTo} ($${this.addTarget} cada ${cfg.addEveryH} h) · próximo ${new Date(Math.max(now, dueAt)).toISOString().slice(0, 16).replace("T", " ")} UTC · USDC en la wallet $${usdc.toFixed(2)} (≈ ${Math.floor(usdc / Math.max(1, cfg.addUsd))} depósitos)`);
    }
    if (now >= dueAt) await this.addCapital(null);
  }

  /** Envío único del USDC de la wallet a la cuenta de Hyperliquid de un live (Jose 2026-12-20: "Inicia un live del bollinger 5m arb
   *  toma el minimo necesario de espejo"; con la espejo cerrada, su dinero está en la wallet). LIVE_ONCE="quién:usd:cuenta@etiqueta"
   *  (p. ej. "bb5:31:0x…@bb5-1220"); LIVE_ONCE_KEEP_USD (1) se queda en la cuenta HL del bot para la activación de la cuenta nueva.
   *  Va por la ruta barata (CCTP) y una sola vez por etiqueta; no toca el calendario ni el contador del depósito del día.
   *  true = está trabajando (el depósito del día espera esta vuelta); false = nada que hacer. */
  async liveOnce() {
    const spec = parseLiveOnce(process.env.LIVE_ONCE);
    if (!spec) return false;
    const done = (this.s.liveOnce ??= {});
    if (done[spec.tag]?.done || done[spec.tag]?.parado) return false;
    const cur = this.cheap?.s?.cur;
    if (cur && cur.who !== spec.who) return false; // otro envío (el depósito del día) va en camino: espera a que termine
    if (!this.cheap) return false;
    const keep = Number(process.env.LIVE_ONCE_KEEP_USD ?? 1);
    const r = await this.cheap.deposit(spec.who, spec.dest, spec.usd, { keepUsd: keep > 0 ? keep : 0 });
    if (r.ok) {
      done[spec.tag] = { done: Date.now(), usd: r.usd, dest: spec.dest }; await this.save();
      await this.note(`envío único ${spec.tag}: HECHO · $${r.usd.toFixed(2)} a la cuenta de Hyperliquid de ${spec.who} ${spec.dest}${keep > 0 ? ` · $${keep.toFixed(2)} se quedan en la cuenta HL del bot (activación)` : ""}`);
      return false;
    }
    if (r.hold) { done[spec.tag] = { parado: Date.now(), why: r.why }; await this.save(); await this.note(`envío único ${spec.tag}: PARADO · ${r.why} · revisar a mano`); return false; }
    if (r.fatal) { if (Date.now() - (this.s.liveOnceNoteAt ?? 0) > 3600_000) { this.s.liveOnceNoteAt = Date.now(); await this.note(`envío único ${spec.tag}: no sale · ${r.why}`); } return false; }
    if (this.s.liveOnceWhy !== r.why) { this.s.liveOnceWhy = r.why; await this.save(); await this.note(`envío único ${spec.tag} → ${spec.who}: ${r.why}`); }
    return true;
  }

  /** Termina un cierre que quedó a medias (Jose, 20 dic 2026: "Retira todo de espejo"). El 19 dic el primer paso de closeAll sí
   *  entró (repagó Revert, sacó la NFT y su liquidez, retiró 90 % del USDC de XLend), pero la compra de la deuda residual falló
   *  ("35": salud de XLend bajo su umbral, porque retiraba USDC con deuda viva) y los reintentos ya no simulaban el primer paso.
   *  Aquí, sin flashloan: (1) repaga con el WETH/cbBTC que quedó en el contrato; (2) vuelve a poner en XLend el USDC del contrato,
   *  así comprar la deuda no baja la salud; (3) compra cada deuda residual con USDC (trimDebt, mínimo = la deuda); (4) retira todo
   *  el colateral de XLend y (5) manda USDC, WETH y cbBTC a la wallet. Cada transacción se simula antes de enviarse. */
  async finishClose(tag) {
    const run = (this.s.runs[`finish:${tag}`] ??= { tries: 0 });
    if (run.tries >= 3) return; run.tries++;
    const m = this.s.manager, id = this.s.tokenId;
    const TOK = { usdc: NLP.USDC, weth: NLP.WETH, cbbtc: NLP.CBBTC, d0: NLP2.DEBT_WETH, d1: NLP2.DEBT_CBBTC, a: NLP2.A_USDC };
    const state = async () => {
      const pr = await this.prices();
      const v = await Promise.all(Object.values(TOK).map((t) => this.c(t).balanceOf(m)));
      const s = Object.fromEntries(Object.keys(TOK).map((k, i) => [k, v[i]]));
      return { ...s, pr };
    };
    const usd = (s) => ({ d0: Number(s.d0) / 1e18 * s.pr.eth, d1: Number(s.d1) / 1e8 * s.pr.btc, a: Number(s.a) / 1e6, usdc: Number(s.usdc) / 1e6, weth: Number(s.weth) / 1e18 * s.pr.eth, cbbtc: Number(s.cbbtc) / 1e8 * s.pr.btc });
    const txt = (s) => { const u = usd(s); return `deuda XLend ${ethers.formatEther(s.d0)} WETH ($${u.d0.toFixed(2)}) + ${ethers.formatUnits(s.d1, 8)} cbBTC ($${u.d1.toFixed(2)}) · colateral XLend $${u.a.toFixed(2)} · en el contrato USDC $${u.usdc.toFixed(2)}, WETH $${u.weth.toFixed(2)}, cbBTC $${u.cbbtc.toFixed(2)}`; };
    try {
      const li = await this.c(NLP.VAULT).loanInfo(id).catch(() => null);
      if (li && li.debt > 0n) throw new Error(`la NFT #${id} sigue con deuda en Revert ($${(Number(li.debt) / 1e6).toFixed(2)}): el primer paso del cierre no entró (usa NLP2_CLOSE con otra etiqueta)`);
      const wallet0 = await Promise.all([TOK.usdc, TOK.weth, TOK.cbbtc].map((t) => this.c(t).balanceOf(this.me)));
      let s = await state();
      await this.note(`terminar cierre ${tag} (${run.tries}/3): estado · ${txt(s)}`);
      if ((s.d0 > 0n && s.weth > 0n) || (s.d1 > 0n && s.cbbtc > 0n)) {
        await this.send(`terminar cierre ${tag}: repaga deuda con el WETH/cbBTC del contrato`, this.mgr("xlendRepayLeftovers", []));
        s = await state();
      }
      for (let i = 0; i < 3 && (s.d0 > 0n || s.d1 > 0n); i++) {
        if (s.usdc > 0n) { await this.send(`terminar cierre ${tag}: pone en XLend $${usd(s).usdc.toFixed(2)} de USDC del contrato`, this.mgr("xlendSupply", [TOK.usdc, 0n])); s = await state(); }
        for (const [tok, d, dec, px, sym] of [[TOK.weth, s.d0, 18, s.pr.eth, "WETH"], [TOK.cbbtc, s.d1, 8, s.pr.btc, "cbBTC"]]) {
          if (d <= 0n) continue;
          const pay = (Number(d) / 10 ** dec) * px * 1.02 + 0.05;
          await this.send(`terminar cierre ${tag}: compra ${ethers.formatUnits(d, dec)} ${sym} con $${pay.toFixed(2)} del colateral y repaga`, this.mgr("trimDebt", [tok, BigInt(Math.ceil(pay * 1e6)), i === 0 ? d : 0n]));
        }
        s = await state();
      }
      if (s.d0 > 0n || s.d1 > 0n) throw new Error(`queda deuda · ${txt(s)}`);
      if (s.a > 0n) await this.send(`terminar cierre ${tag}: retira todo el colateral de XLend ($${usd(s).a.toFixed(2)})`, this.mgr("xlendWithdraw", [TOK.usdc, ethers.MaxUint256]));
      for (const t of [TOK.usdc, TOK.weth, TOK.cbbtc]) if ((await this.c(t).balanceOf(m)) > 0n) await this.send(`terminar cierre ${tag}: saldo a la wallet`, this.mgr("sweep", [t, 0n]));
      const pr = await this.prices();
      const w1 = await Promise.all([TOK.usdc, TOK.weth, TOK.cbbtc].map((t) => this.c(t).balanceOf(this.me)));
      const gotUsdc = Number(w1[0] - wallet0[0]) / 1e6, gotEth = Number(w1[1] - wallet0[1]) / 1e18 * pr.eth, gotBtc = Number(w1[2] - wallet0[2]) / 1e8 * pr.btc;
      run.done = true; this.s.closed = true;
      if (this.cfg.close) (this.s.runs[`close:${this.cfg.close}`] ??= {}).done = true;
      this.s.closeReturned = +(gotUsdc + gotEth + gotBtc).toFixed(2);
      await this.note(`cerrada · devolvió $${this.s.closeReturned.toFixed(2)} (USDC $${gotUsdc.toFixed(2)} + WETH $${gotEth.toFixed(2)} + cbBTC $${gotBtc.toFixed(2)}) · sin deuda en XLend ni en Revert`);
      await this.save();
    } catch (e) { await this.note(`terminar cierre ${tag} falló (${run.tries}/3) · ${(e.shortMessage || e.message || String(e)).slice(0, 220)}`); }
  }

  /** Cierra todo: repaga Revert, saca el NFT, cada moneda repaga su deuda (swap del sobrante hacia la otra), retira el USDC; saldos al dueño. */
  async closeAll(tag) {
    const run = (this.s.runs[`close:${tag}`] ??= { tries: 0 });
    if (run.tries >= 3) return; run.tries++;
    try {
      const r = await this.read(), id = this.s.tokenId, m = this.s.manager;
      const usdcBefore = await this.c(NLP.USDC).balanceOf(this.me);
      const fees = await this.pendingFees(id).catch(() => [0n, 0n]);
      const sw = closeSwap({ x0: r.am.a0 + Number(fees[0]), x1: r.am.a1 + Number(fees[1]), d0: Number(r.d0), d1: Number(r.d1), px: r.pr.px }, this.cfg.slipBps);
      const flash = r.li.debt * 1003n / 1000n + 10n;
      let sent = false;
      for (const k of [1, 0.98, 0.95, 0.9, 0.8]) {
        const tx = this.mgr("deleverage", [{ tokenId: id, liquidity: 0n, withdrawUsdc: BigInt(Math.floor(r.aUsdc * k * 1e6)), sellToken0: sw.sellToken0, swapAmountIn: sw.amountIn, swapMinOut: sw.minOut, close: true, deadline: this.dl() }, flash]);
        try { await this.sim(tx); } catch { continue; }
        const rc = await this.send(`cierre ${tag}: repaga todo y retira ${(k * 100).toFixed(0)} % del colateral de XLend`, tx); sent = true;
        const got = recordCollected(this.s, { from: id, rc, eth: r.pr.eth, btc: r.pr.btc }); // las comisiones cobradas al cerrar siguen contando
        await this.note(`cierre ${tag}: capital antes de cerrar $${r.equity.toFixed(2)}${got ? ` · comisiones cobradas $${this.s.feeLog.at(-1).usd.toFixed(3)} · cobradas en total $${this.s.feesCollectedUsd.toFixed(3)}` : ""}`);
        await this.save(); break;
      }
      if (!sent) throw new Error("ninguna variante de cierre simuló");
      // deuda residual (polvo): se compra con USDC del colateral
      for (let i = 0; i < 2; i++) {
        const pr = await this.prices();
        for (const [tok, debtTok, dec, px, sym] of [[NLP.WETH, NLP2.DEBT_WETH, 18, pr.eth, "WETH"], [NLP.CBBTC, NLP2.DEBT_CBBTC, 8, pr.btc, "cbBTC"]]) {
          const d = Number(await this.c(debtTok).balanceOf(m)) / 10 ** dec;
          if (d <= 0) continue;
          const usd = d * px * 1.02 + 0.05;
          await this.send(`cierre ${tag}: compra ${d.toFixed(8)} ${sym} con $${usd.toFixed(2)} del colateral y repaga`, this.mgr("trimDebt", [tok, BigInt(Math.ceil(usd * 1e6)), 0n]));
        }
      }
      const debt0 = await this.c(NLP2.DEBT_WETH).balanceOf(m), debt1 = await this.c(NLP2.DEBT_CBBTC).balanceOf(m);
      if (debt0 === 0n && debt1 === 0n && (await this.c(NLP2.A_USDC).balanceOf(m)) > 0n) await this.send(`cierre ${tag}: resto del colateral de XLend`, this.mgr("xlendWithdraw", [NLP.USDC, ethers.MaxUint256]));
      for (const t of [NLP.USDC, NLP.WETH, NLP.CBBTC]) if ((await this.c(t).balanceOf(m)) > 0n) await this.send(`cierre ${tag}: saldo a la wallet`, this.mgr("sweep", [t, 0n]));
      run.done = true; this.s.closed = true;
      // lo que devolvió el cierre: diferencia de saldo, salvo que otro módulo haya movido USDC de la wallet en esos segundos
      // (15 nov: el DCA tomó $10 a medio cierre); en ese caso vale el capital que tenía la posición
      const ret = Number((await this.c(NLP.USDC).balanceOf(this.me)) - usdcBefore) / 1e6;
      this.s.closeReturned = ret > r.equity * 0.98 && ret < r.equity * 1.005 ? ret : r.equity;
      await this.note(`cerrada · devolvió $${this.s.closeReturned.toFixed(2)} · wallet USDC ${ethers.formatUnits(await this.c(NLP.USDC).balanceOf(this.me), 6)} · deuda restante ${ethers.formatEther(debt0)} WETH + ${ethers.formatUnits(debt1, 8)} cbBTC`);
    } catch (e) { await this.note(`cierre ${tag} falló (${run.tries}/3) · ${(e.shortMessage || e.message).slice(0, 180)}`); }
  }

  line() {
    const l = this.s.last; if (!l) return `lp-neutral2: ${this.s.tokenId ? `#${this.s.tokenId}` : "sin posición"}`;
    const e = this.s.entry;
    return `lp-neutral2: #${this.s.tokenId} · LP $${l.lp.toFixed(2)} ${l.inRange ? "en rango" : "FUERA de rango"} · Revert deuda $${l.rDebt.toFixed(2)} salud ${l.revert.toFixed(3)} · XLend colateral $${l.xColl.toFixed(2)} deuda ${l.d0.toFixed(6)} WETH + ${l.d1.toFixed(6)} cbBTC ($${l.debtUsd.toFixed(2)}) salud ${l.xlend.toFixed(3)}${l.rates ? ` · tasas WETH ${l.rates.weth.toFixed(2)} % cbBTC ${l.rates.btc.toFixed(2)} %` : ""} · neto ETH $${l.net.eth.toFixed(2)} BTC $${l.net.btc.toFixed(2)}${feeText(l)} · capital $${l.equity.toFixed(2)}${e ? ` (inicio $${e.usd}, ${((l.equity / e.usd - 1) * 100).toFixed(2)} %)` : ""}${baseText(l, this.s.base)}${this.s.il ? ilText(this.s.il, baseResult(l, this.s.base)?.price ?? null, l.ilOpen ?? null) : ""} · ETH $${l.eth.toFixed(0)} BTC $${l.btc.toFixed(0)} · re-centrados ${this.s.recenters} traspasos ${this.s.transfers} desapalancamientos ${this.s.deleverages}${this.s.compounds ? ` re-apalancamientos ${this.s.compounds}` : ""}${this.s.deposits ? ` · depósitos ${this.s.deposits} ($${(this.s.depositedUsd ?? 0).toFixed(2)}; capital promedio $${avgCapital(this.s).toFixed(2)})` : ""}`;
  }
  view() { return { ready: true, manager: this.s.manager, tokenId: this.s.tokenId, entry: this.s.entry, last: this.s.last, minRevert: this.s.minRevert, minXlend: this.s.minXlend, recenters: this.s.recenters, transfers: this.s.transfers, deleverages: this.s.deleverages, compounds: this.s.compounds ?? 0, canCompound: this.canCompound, events: this.s.events.slice(0, 30), line: this.line(), cfg: { ...this.cfg, minEth: this.cfg.minEth.toString() } }; }
}
