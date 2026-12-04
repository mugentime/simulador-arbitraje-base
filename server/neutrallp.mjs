// LP delta-neutral WETH/cbBTC (Jose, 2026-11-10): Uniswap v3 0.05 % (Base) como colateral en Revert Lend (deuda USDC) +
// cobertura en Compound v3 (colateral USDC, deuda WETH). Contrato NeutralLpManager (contracts/src/NeutralLpManager.sol).
//   Apertura (una vez por etiqueta NLP_OPEN): NLP_USD USDC de la wallet + flash Morpho → Compound → WETH → cbBTC → LP → Revert → borrow.
//     Tamaño: LP V = a·C / (1 − a·r), a = NLP_COMET_LTV (deuda WETH / colateral USDC), r = NLP_REVERT_LTV (deuda USDC / valor LP).
//   Monitor cada NLP_EVERY_S (60 s):
//     · salud Revert (colateral/deuda) < NLP_REVERT_TRIGGER → saca USDC de Compound y repaga Revert (cripto bajó);
//     · salud Compound (0.85·colateral / deuda) < NLP_COMET_TRIGGER → pide USDC en Revert y lo pone en Compound (cripto subió);
//     · si el traspaso no alcanza y una salud < NLP_EMERGENCY → desapalanca 25 % con flashloan (proporcional, sigue neutral);
//     · fuera de rango NLP_RECENTER_OUT_MIN minutos seguidos → re-centra (flash → repaga → cierra → reequilibra → mint → borrow).
//     · comisiones por cobrar ≥ NLP_COMPOUND_USD ($10) → las cobra, las pasa a USDC y las re-apalanca con el ciclo de la apertura
//       sobre la misma NFT (solo con el contrato nlm-v1.2 o posterior; NLP_NEW_MANAGER=<etiqueta> despliega uno nuevo sin posición abierta).
//       Con NLP_COMPOUND_GAIN=1 (Jose 2026-11-21: "un take profit; como el cobro de comisiones, se suma a los 10 usd necesarios
//       para la reinversión") al umbral también suma la ganancia que ya está dentro del capital sin re-apalancar: el resultado por
//       precio (la apuesta ETH/BTC) y las comisiones cobradas en re-centrados. Al llegar a $10 entre todo, se re-apalanca todo
//       (mismo ciclo; la parte que no es USDC nuevo la presta Revert contra el capital que ya creció). No protege lo ganado
//       de un regreso del precio: lo pone a trabajar (más LP, más comisiones y una apuesta proporcionalmente mayor).
//   Cierre de la posición anterior (RevertLoanManager WETH/USDC) con NLP_CLOSE_OLD=<etiqueta>: desapalanca todo, saca el NFT, USDC a la wallet.
//   Cada transacción se simula con eth_call antes de enviarse.
import fs from "node:fs";
import { ethers } from "ethers";
import { rangeTicks, amountsFor, recenterDue, rebalanceSwap, rangeWidthOff } from "./revertloan.mjs";

const ART = JSON.parse(fs.readFileSync(new URL("./artifacts/NeutralLpManager.json", import.meta.url)));
const OLD = JSON.parse(fs.readFileSync(new URL("./artifacts/RevertLoanManager.json", import.meta.url)));

export const NLP = {
  VAULT: "0x36AEAe0E411a1E28372e0d66f02E57744EbE7599",
  NPM: "0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1",
  MORPHO: "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb",
  ROUTER: "0x2626664c2603336E57B271c5C0b26F421741e481",
  COMET: "0x46e6b214b524310239732D51387075E0e70970bf", // Compound v3 WETH (Base)
  POOL: "0x7aea2e8a3843516afa07293a10ac8e49906dabd1", // WETH/cbBTC 0.05 %
  ETHUSD_POOL: "0xd0b53D9277642d899DF5C87A3966A349A798F224", // WETH/USDC 0.05 % (precio)
  USDC: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  WETH: "0x4200000000000000000000000000000000000006",
  CBBTC: "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf",
  FEE: 500, SPACING: 10,
  COMET_LIQ_CF: 0.85, REVERT_CF: 0.775,
  OLD_MANAGER: "0xC4bD7851E5Dffe0c222f0943Bd7ec0C50625AF98",
  RPCS: ["https://mainnet.base.org", "https://base-rpc.publicnode.com", "https://1rpc.io/base", "https://base.drpc.org", "https://base.llamarpc.com"],
};

const I = new ethers.Interface([
  "function slot0() view returns (uint160 sqrtPriceX96,int24 tick,uint16,uint16,uint16,uint8,bool)",
  "function approve(address,uint256) returns (bool)",
  "function allowance(address,address) view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function positions(uint256) view returns (uint96,address,address token0,address token1,uint24 fee,int24 tickLower,int24 tickUpper,uint128 liquidity,uint256,uint256,uint128 tokensOwed0,uint128 tokensOwed1)",
  "function collect((uint256 tokenId,address recipient,uint128 amount0Max,uint128 amount1Max)) returns (uint256 amount0,uint256 amount1)",
  "function loanInfo(uint256) view returns (uint256 debt, uint256 fullValue, uint256 collateralValue, uint256 liquidationCost, uint256 liquidationValue)",
  "function loans(uint256) view returns (uint256)",
  "function ownerOf(uint256) view returns (address)",
  "function borrowBalanceOf(address) view returns (uint256)",
  "function collateralBalanceOf(address,address) view returns (uint128)",
  "function isLiquidatable(address) view returns (bool)",
  "function lastTokenId() view returns (uint256)",
]);
const M = new ethers.Interface(ART.abi);
const MO = new ethers.Interface(OLD.abi);
const MAX128 = (1n << 128n) - 1n;

// ---------------------------------------------------------------- comisiones cobradas en re-centrados
const NPM_EV = new ethers.Interface([
  "event DecreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
  "event Collect(uint256 indexed tokenId, address recipient, uint256 amount0, uint256 amount1)",
]);
/** Comisiones cobradas de `tokenId` en un recibo: Collect (capital + comisiones) − DecreaseLiquidity (solo capital), por moneda (crudo). */
export function feesFromReceipt(rc, tokenId, npm = NLP.NPM) {
  let dec0 = 0n, dec1 = 0n, col0 = 0n, col1 = 0n, seen = false;
  for (const lg of rc?.logs ?? []) {
    if (String(lg.address).toLowerCase() !== npm.toLowerCase()) continue;
    let ev; try { ev = NPM_EV.parseLog(lg); } catch { continue; }
    if (!ev || ev.args.tokenId.toString() !== String(tokenId)) continue;
    if (ev.name === "DecreaseLiquidity") { dec0 += ev.args.amount0; dec1 += ev.args.amount1; }
    if (ev.name === "Collect") { col0 += ev.args.amount0; col1 += ev.args.amount1; seen = true; }
  }
  if (!seen) return null;
  return { fee0: col0 > dec0 ? col0 - dec0 : 0n, fee1: col1 > dec1 ? col1 - dec1 : 0n, principal0: dec0, principal1: dec1 };
}
/** Registra lo cobrado en un re-centrado y arranca el reloj de la NFT nueva. `s` es el estado del bot. */
export function recordCollected(s, { from, rc, eth, btc, now = Date.now() }) {
  const f = feesFromReceipt(rc, from);
  if (f) {
    const usd = Number(f.fee0) / 1e18 * eth + Number(f.fee1) / 1e8 * btc;
    s.feeLog = [...(s.feeLog ?? []), { t: now, tokenId: String(from), fee0: f.fee0.toString(), fee1: f.fee1.toString(), usd, tx: rc.hash }].slice(-50);
    s.feesCollectedUsd = (s.feesCollectedUsd ?? 0) + usd;
  }
  s.nftSince = now;
  return f;
}
/** Capital depositado promedio en el tiempo desde la apertura (con depósitos diarios el capital crece; sin ellos es entry.usd). */
export function avgCapital(s, now = Date.now()) {
  const days = (now - (s.openedAt ?? now)) / 86400_000, cur = s.entry?.usd ?? 0;
  if (!(s.capUsdDays > 0) || !(days > 0)) return cur;
  return (s.capUsdDays + cur * Math.max(0, now - (s.capT ?? now)) / 86400_000) / days;
}
/** Acumula capital × tiempo; se llama en cada revisión y justo antes de cambiar entry.usd. */
export function trackCapital(s, now = Date.now()) {
  if (!s.entry?.usd || !s.openedAt) return;
  if (s.capT == null) { s.capUsdDays = s.entry.usd * (now - s.openedAt) / 86400_000; s.capT = now; return; }
  s.capUsdDays = (s.capUsdDays ?? 0) + s.entry.usd * Math.max(0, now - s.capT) / 86400_000; s.capT = now;
}
/** Comisiones de toda la posición: por cobrar en la NFT actual + cobradas en re-centrados. Horas de la NFT y desde la apertura. */
export function feeTotals(s, pendingUsd, lpUsd, now = Date.now()) {
  const collected = s.feesCollectedUsd ?? 0, total = collected + pendingUsd;
  const days = (now - (s.openedAt ?? now)) / 86400_000, nftDays = (now - (s.nftSince ?? s.openedAt ?? now)) / 86400_000;
  return {
    fees: pendingUsd, collected, total, feeDays: days, nftDays,
    feeAprLp: days > 0.02 && lpUsd > 0 ? total / lpUsd / days * 365 * 100 : null,
    feeAprCap: days > 0.02 && s.entry?.usd ? total / avgCapital(s, now) / days * 365 * 100 : null,
  };
}
/** Valor del LP a precio del pool (el mismo con el que se valúan las deudas): capital del rango + comisiones por cobrar.
 *  am = cantidades crudas del rango (amountsFor), fees = [fee0, fee1] crudas o null. */
export function lpAtPool(am, fees, pr) {
  const principal = am.a0 / 1e18 * pr.eth + am.a1 / 1e8 * pr.btc;
  const f = fees ? Number(fees[0]) / 1e18 * pr.eth + Number(fees[1]) / 1e8 * pr.btc : null;
  return { principal, fees: f, value: principal + (f ?? 0) };
}
/** Resultado desde el inicio común (13 nov 12:33 hora de México, recalculado en la cadena): total = comisiones + precio. */
export function baseResult(l, base) {
  if (!base || l?.equity == null) return null;
  const total = l.equity - base.equity, fees = (l.total ?? l.fees ?? 0) - (base.feesTotal ?? 0);
  return { total, fees, price: total - fees };
}
/** Ganancia que ya está en el capital y todavía no se re-apalanca: resultado total desde la base − la marca del último
 *  re-apalancamiento − las comisiones por cobrar (esas se cuentan aparte). Nunca negativa: una pérdida no resta al umbral. */
export function unleveredGain(l, base, mark = 0, pendingFees = 0) {
  const b = baseResult(l, base); if (!b || !Number.isFinite(b.total)) return 0;
  return Math.max(0, b.total - (mark ?? 0) - (pendingFees ?? 0));
}
export function baseText(l, base) {
  const b = baseResult(l, base); if (!b) return "";
  const sg = (v) => `${v < 0 ? "−" : "+"}$${Math.abs(v).toFixed(2)}`;
  return ` · desde el inicio común (base $${base.equity.toFixed(2)}): resultado ${sg(b.total)} = comisiones ${sg(b.fees)} + precio ${sg(b.price)}`;
}
/** Texto de comisiones para la línea de estado. Sin re-centrados queda igual que antes. */
export function feeText(l) {
  if (l.fees == null) return "";
  const apr = l.feeAprCap != null ? ` = ${l.feeAprCap.toFixed(0)} % anual sobre el capital (${l.feeAprLp.toFixed(0)} % sobre el LP)` : "";
  const where = l.compounds > 0 ? "re-centrados y re-apalancamientos" : "re-centrados";
  if (!(l.collected > 0)) return ` · comisiones por cobrar $${l.fees.toFixed(3)} en ${(l.feeDays * 24).toFixed(1)} h${apr}`;
  return ` · comisiones por cobrar $${l.fees.toFixed(3)} en ${(l.nftDays * 24).toFixed(1)} h (NFT actual) · cobradas en ${where} $${l.collected.toFixed(3)} · total $${l.total.toFixed(3)} en ${(l.feeDays * 24).toFixed(1)} h${apr}`;
}

// ---------------------------------------------------------------- funciones puras (test-local/test_neutrallp.mjs)
/** Tamaño de apertura: C USDC propios → LP V, flash F (= deuda Revert), colateral Compound A, deuda WETH (USD) = V. */
export function openSizing(C, a, r) {
  const V = a * C / (1 - a * r);
  return { V, F: r * V, A: C + r * V, wethUsd: V };
}
/** Re-apalancamiento de una ganancia realizada C (USDC): el mismo ciclo de la apertura con una fracción k del flash
 *  (k = 1: apalancamiento máximo, igual que openSizing). LP añadido V, flash F (= deuda Revert nueva), colateral de cobertura añadido A. */
export const COMPOUND_HAIRCUT = 0.004; // comisión de los dos cambios (0.05 % c/u) + margen
export function compoundSizing(C, a, r, k = 1) {
  const V = a * C / (1 - a * r * k);
  return { V, F: r * k * V, A: C + r * k * V, k };
}
/** Saludes esperadas tras re-apalancar. x: rColl/rDebt/rValue de Revert (rValue incluye las comisiones), hColl/hDebt de la cobertura
 *  en USD y lt su umbral de liquidación. z = compoundSizing. feesUsd = comisiones que salen del LP. */
export function afterCompound({ rColl, rDebt, rValue, hColl, hDebt, lt }, z, feesUsd) {
  const cf = rValue > 0 ? rColl / rValue : 0;
  return { revert: cf * (rValue - feesUsd + z.V) / (rDebt + z.F), hedge: lt * (hColl + z.A) / (hDebt + z.V) };
}
/** Fracción del valor en token0 para un rango (unidades crudas: P = token1 crudo por token0 crudo). */
export function token0Share(sqrtP, lower, upper) {
  const u = amountsFor(1e18, sqrtP, lower, upper), P = sqrtP * sqrtP;
  return u.a0 * P / (u.a0 * P + u.a1);
}
/** Saludes: Revert = colateral/deuda (liquidable < 1); Compound = 0.85·colateral USDC / deuda WETH en USD (liquidable < 1). */
export function healths({ rColl, rDebt, cColl, cDebtUsd }) {
  return { revert: rDebt > 0 ? rColl / rDebt : Infinity, comet: cDebtUsd > 0 ? NLP.COMET_LIQ_CF * cColl / cDebtUsd : Infinity };
}
/** USDC a pasar de Compound a Revert para llevar Revert a `target` sin bajar Compound de `floor`. */
export function cometToRevertAmount({ rColl, rDebt, cColl, cDebtUsd }, target, floor) {
  const want = rDebt - rColl / target;
  const room = cColl - floor * cDebtUsd / NLP.COMET_LIQ_CF;
  return Math.max(0, Math.min(want, room));
}
/** USDC a pasar de Revert a Compound para llevar Compound a `target` sin bajar Revert de `floor`. */
export function revertToCometAmount({ rColl, rDebt, cColl, cDebtUsd }, target, floor) {
  const want = target * cDebtUsd / NLP.COMET_LIQ_CF - cColl;
  const room = rColl / floor - rDebt;
  return Math.max(0, Math.min(want, room));
}

export class NeutralLp {
  constructor({ executor, provider, store, diag }) {
    this.x = executor; this.provider = provider; this.store = store; this.diag = diag;
    this.cfg = {
      tag: process.env.NLP_OPEN || null,
      usd: Number(process.env.NLP_USD ?? 50),
      a: Number(process.env.NLP_COMET_LTV ?? 0.65),
      r: Number(process.env.NLP_REVERT_LTV ?? 0.65),
      rangePct: Number(process.env.NLP_RANGE_PCT ?? 2),
      outMin: Number(process.env.NLP_RECENTER_OUT_MIN ?? 30), // 2026-11-14: 60 → 30 (la espejo pasó 1 h 45 min fuera de rango sin ganar)
      cooldownMin: Number(process.env.NLP_RECENTER_COOLDOWN_MIN ?? 30),
      revertTrigger: Number(process.env.NLP_REVERT_TRIGGER ?? 1.10),
      cometTrigger: Number(process.env.NLP_COMET_TRIGGER ?? 1.15),
      revertTarget: Number(process.env.NLP_REVERT_TARGET ?? 1.19),
      cometTarget: Number(process.env.NLP_COMET_TARGET ?? 1.30),
      revertFloor: Number(process.env.NLP_REVERT_FLOOR ?? 1.12),
      cometFloor: Number(process.env.NLP_COMET_FLOOR ?? 1.18),
      emergency: Number(process.env.NLP_EMERGENCY ?? 1.06),
      everyS: Math.max(15, Number(process.env.NLP_EVERY_S ?? 60)),
      slipBps: Number(process.env.NLP_SLIP_BPS ?? 80),
      minEth: ethers.parseEther(process.env.NLP_MIN_ETH ?? "0.002"),
      closeOld: process.env.NLP_CLOSE_OLD || null,
      close: process.env.NLP_CLOSE || null, // etiqueta: cierra todo y deja USDC/WETH en la wallet
      closeRest: process.env.NLP_CLOSE_REST || null, // etiqueta (2026-12-04): tras el cierre, liquida la deuda WETH que quedó en Compound y retira el colateral
      compoundUsd: Number(process.env.NLP_COMPOUND_USD ?? 10), // comisiones por cobrar que disparan el re-apalancamiento (0 = apagado)
      compoundCooldownMin: Number(process.env.NLP_COMPOUND_COOLDOWN_MIN ?? 10),
      compoundGain: process.env.NLP_COMPOUND_GAIN === "1", // la ganancia por precio y las comisiones ya cobradas también suman al umbral y se re-apalancan
      gainRetryMin: Number(process.env.NLP_GAIN_RETRY_MIN ?? 60), // si el re-apalancamiento de la ganancia no cabe en las saludes, reintenta cada tanto (no cada 10 min)
      newManager: process.env.NLP_NEW_MANAGER || null, // etiqueta: sin posición abierta, despliega el contrato de esta versión
    };
    this.busy = false; this.timer = null; this.lastLine = 0;
  }
  get me() { return this.x?.wallet?.address; }
  get live() { return this.x?.mode === "live" && !!this.me; }
  get canCompound() { return !!this.s?.canCompound && this.s.managerVer === ART.version; }

  async init() {
    this.s = (await this.store.get("nlp")) ?? { runs: {}, tokenId: null, events: [], actions: 0, recenters: 0, transfers: 0, deleverages: 0 };
    if (process.env.NLP_MANAGER_ADDRESS && !this.s.oldManagers?.length) this.s.manager = process.env.NLP_MANAGER_ADDRESS;
  }
  /** Contrato nuevo (una vez por etiqueta y solo sin posición abierta): olvida el anterior para que ensureManager despliegue esta versión. */
  async renewManager(key = "NLP_NEW_MANAGER") {
    const tag = this.cfg.newManager, run = `mgr:${tag}`;
    if (!tag || this.s.runs[run]?.done || (this.s.tokenId && !this.s.closed)) return;
    if (this.s.manager) this.s.oldManagers = [...(this.s.oldManagers ?? []), this.s.manager];
    this.s.oldManagers ??= ["-"]; // desde aquí manda el contrato desplegado, no la variable *_MANAGER_ADDRESS
    this.s.manager = null; this.s.managerTries = 0; this.s.canCompound = false; this.s.runs[run] = { done: true };
    await this.note(`${key}=${tag}: se despliega el contrato nuevo (${ART.version}, re-apalanca comisiones)${this.s.oldManagers.at(-1) !== "-" ? ` · anterior ${this.s.oldManagers.at(-1)}` : ""}`);
    await this.ensureManager();
  }
  async save() { this.s.updatedAt = Date.now(); await this.store.set("nlp", this.s); }
  async note(m) { this.s.events.unshift({ t: Date.now(), m }); this.s.events.length = Math.min(this.s.events.length, 80); await this.diag(`lp-neutral: ${m}`); }
  /** RPC privados (Alchemy, NodeReal) de Base: se prueban y, si responden, van primero en la lista. Nunca se registra la URL. */
  async probePrivate() {
    // NODEREAL_KEY: admite la clave sola o la URL completa pegada (se toma lo que va tras /v1/)
    const nrRaw = String(process.env.NODEREAL_KEY ?? "").trim(), nrKey = nrRaw.includes("/v1/") ? nrRaw.split("/v1/")[1].replace(/\/+$/, "") : nrRaw;
    const nrUrl = nrKey ? `https://open-platform.nodereal.io/${nrKey}/base/` : null;
    const cands = [["alchemy", process.env.ALCHEMY_KEY && `https://base-mainnet.g.alchemy.com/v2/${process.env.ALCHEMY_KEY}`], ["nodereal", nrUrl]];
    // Coinbase CDP: CDP_RPC_URL admite la URL completa o solo la clave. dRPC: DRPC_KEY.
    const cdpRaw = String(process.env.CDP_RPC_URL ?? "").trim(), drpc = String(process.env.DRPC_KEY ?? "").trim();
    cands.unshift(["coinbase", cdpRaw ? (/^https?:\/\//.test(cdpRaw) ? cdpRaw : `https://api.developer.coinbase.com/rpc/v1/base/${cdpRaw}`) : null]);
    cands.splice(1, 0, ["drpc", drpc ? `https://lb.drpc.org/ogrpc?network=base&dkey=${drpc}` : null]);
    const out = [], ok = [];
    for (const [name, url] of cands) {
      if (!url) { out.push(`${name}: sin clave`); continue; }
      try {
        const t0 = Date.now();
        const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }), signal: AbortSignal.timeout(8000) });
        const j = await res.json().catch(() => ({}));
        if (j.result) { ok.push(url); out.push(`${name}: OK (${Date.now() - t0} ms, bloque ${parseInt(j.result, 16)})`); }
        else out.push(`${name}: NO responde · HTTP ${res.status} · ${String(j.error?.message ?? "sin detalle").slice(0, 90)}`);
      } catch (e) { out.push(`${name}: NO responde · ${String(e.name || "error")} ${String(e.cause?.code ?? e.code ?? "")}${name === "coinbase" ? ` · valor de ${cdpRaw.length} caracteres${/^https?:\/\//.test(cdpRaw) ? " (URL)" : " (solo clave)"}${/\s/.test(cdpRaw) ? " con espacios" : ""}` : ""}${name === "nodereal" ? ` · clave de ${nrKey.length} caracteres${/^[0-9a-f]+$/i.test(nrKey) ? "" : " con caracteres raros"}${nrRaw !== nrKey ? " (venía con URL o espacios)" : ""}` : ""}`); }
    }
    this.rpcs = [...ok, ...NLP.RPCS];
    if (ok.length) { this.provider = new ethers.JsonRpcProvider(ok[0], 8453, { staticNetwork: true }); this.rpcIdx = 0; }
    await this.diag(`lp-neutral: RPC privados en Base · ${out.join(" | ")} · en uso: ${ok.length ? "privado" : "públicos"} (${this.rpcs.length} en la lista)`);
  }
  start() {
    if (this.timer) return;
    this.probePrivate().catch(() => {});
    setInterval(() => this.probePrivate().catch(() => {}), 6 * 3600_000).unref?.();
    const run = () => this.tick().then(() => { this.errs = 0; }).catch((e) => this.onError(e));
    this.timer = setInterval(run, this.cfg.everyS * 1000);
    setTimeout(run, 8_000);
  }
  /** Errores de RPC (410, sin respuesta, timeout): tras 2 seguidos cambia a otro RPC público de Base (2026-11-11: 1 h ciego por un RPC caído). */
  async onError(e) {
    const msg = (e.shortMessage || e.message || String(e)).slice(0, 180);
    this.errs = (this.errs ?? 0) + 1;
    if (this.errs >= 2 && /410|missing response|timeout|ECONN|network|503|502|429|rate/i.test(msg)) {
      const L = this.rpcs ?? NLP.RPCS;
      this.rpcIdx = ((this.rpcIdx ?? -1) + 1) % L.length;
      this.provider = new ethers.JsonRpcProvider(L[this.rpcIdx], 8453, { staticNetwork: true });
      this.errs = 0;
      await this.note(`RPC con fallas → cambia a ${new URL(L[this.rpcIdx]).host}`).catch(() => {});
      return;
    }
    await this.note(`error ${msg}`).catch(() => {});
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
      if (this.cfg.closeOld && !this.s.runs[`old:${this.cfg.closeOld}`]?.done) await this.closeOld(this.cfg.closeOld);
      await this.ensureManager();
      if (this.cfg.close && this.s.tokenId && !this.s.runs[`close:${this.cfg.close}`]?.done) { await this.closeAll(this.cfg.close); if (!this.s.closed) return; }
      if (this.cfg.closeRest && this.s.closed && !this.s.runs[`rest:${this.cfg.closeRest}`]?.done) await this.closeRest(this.cfg.closeRest);
      await this.renewManager();
      // re-apertura con otro apalancamiento: posición cerrada + etiqueta de apertura nueva → abre de nuevo en la misma vuelta
      if (this.s.closed && this.cfg.tag && !this.s.runs[this.cfg.tag]?.done) {
        this.s.baseUsd ??= this.s.entry?.usd ?? this.cfg.usd;
        // el WETH que el cierre dejó en la wallet es capital retirado: baja lo depositado y la base del resultado (no es pérdida)
        if (this.s.closeWethUsd > 0.005) {
          trackCapital(this.s);
          const w = this.s.closeWethUsd; this.s.closeWethUsd = 0;
          this.s.baseUsd = +(this.s.baseUsd - w).toFixed(2); if (this.s.entry) this.s.entry.usd = this.s.baseUsd;
          if (this.s.base) this.s.base.equity -= w;
          this.s.withdrawnUsd = (this.s.withdrawnUsd ?? 0) + w;
          await this.note(`re-apertura: $${w.toFixed(2)} de ganancia quedaron en la wallet como WETH · capital de la posición $${this.s.baseUsd}`);
        }
        this.s.history = [...(this.s.history ?? []), { t: Date.now(), from: this.s.tokenId, to: null, why: "cierre para reabrir" }].slice(-50);
        this.s.tokenId = null; this.s.closed = false; this.s.outSince = null; this.s.minRevert = undefined; this.s.minComet = undefined; this.s.last = null; this.s.reopen = true;
      }
      if (this.cfg.tag && !this.s.runs[this.cfg.tag]?.done && !this.s.tokenId) await this.open(this.cfg.tag);
      if (this.s.tokenId && !this.s.closed) await this.monitor();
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
  async pendingFees(id, bt, p = this.provider) {
    return p.call({ from: NLP.VAULT, to: NLP.NPM, data: I.encodeFunctionData("collect", [{ tokenId: id, recipient: NLP.VAULT, amount0Max: MAX128, amount1Max: MAX128 }]), ...(bt != null ? { blockTag: bt } : {}) }).then((d) => I.decodeFunctionResult("collect", d));
  }
  /** Lee la posición (opcional: otra NFT, un bloque pasado y otro proveedor). El capital se valúa todo a precio del pool:
   *  LP (rango + comisiones por cobrar) − deuda Revert + colateral Compound − deuda WETH. Revert solo da las saludes. */
  async read(id = this.s.tokenId, bt, p) {
    const o = bt != null ? { blockTag: bt } : {}, m = this.s.manager, pr = await this.prices(bt, p);
    const li = await this.c(NLP.VAULT, p).loanInfo(id, o);
    const pos = await this.c(NLP.NPM, p).positions(id, o);
    const cColl = Number(await this.c(NLP.COMET, p).collateralBalanceOf(m, NLP.USDC, o)) / 1e6;
    const cDebt = Number(await this.c(NLP.COMET, p).borrowBalanceOf(m, o)) / 1e18;
    const f = await this.pendingFees(id, bt, p).catch(() => null);
    const am = amountsFor(Number(pos.liquidity), pr.sqrtP, Number(pos.tickLower), Number(pos.tickUpper));
    const lp = lpAtPool(am, f, pr);
    const x = { rColl: Number(li.collateralValue) / 1e6, rDebt: Number(li.debt) / 1e6, rValue: Number(li.fullValue) / 1e6, cColl, cDebt, cDebtUsd: cDebt * pr.eth };
    const h = healths(x);
    const inRange = pr.tick >= Number(pos.tickLower) && pr.tick < Number(pos.tickUpper);
    const lpValue = lp.fees != null ? lp.value : x.rValue; // sin lectura de comisiones: el valor de Revert (ya las incluye)
    return { ...x, h, pr, pos, li, am, inRange, lpValue, feesUsd: lp.fees, equity: lpValue - x.rDebt + x.cColl - x.cDebtUsd, equityRevert: x.rValue - x.rDebt + x.cColl - x.cDebtUsd };
  }

  // ---------------------------------------------------------------- contrato
  async ensureManager() {
    if (this.s.manager || (this.s.managerTries ?? 0) >= 3) return;
    try {
      const args = [this.me, NLP.VAULT, NLP.NPM, NLP.MORPHO, NLP.ROUTER, NLP.COMET, NLP.USDC, NLP.WETH, NLP.CBBTC, NLP.FEE];
      const rc = await this.send("despliegue NeutralLpManager", { data: ART.bytecode + M.encodeDeploy(args).slice(2) });
      this.s.manager = rc.contractAddress; this.s.canCompound = !!M.getFunction("compound"); this.s.managerVer = ART.version; await this.save();
      await this.note(`contrato NeutralLpManager (${ART.version}) en ${rc.contractAddress}`);
    } catch (e) { this.s.managerTries = (this.s.managerTries ?? 0) + 1; await this.note(`despliegue falló (${this.s.managerTries}/3) · ${(e.shortMessage || e.message).slice(0, 160)}`); }
  }

  /** Cierra la posición WETH/USDC del RevertLoanManager anterior: todo a USDC en la wallet. */
  async closeOld(tag) {
    const run = (this.s.runs[`old:${tag}`] ??= { tries: 0 });
    if (run.tries >= 3) return; run.tries++;
    try {
      const om = NLP.OLD_MANAGER, id = await this.c(om).lastTokenId();
      const vault = this.c(NLP.VAULT), owner = (await vault.ownerOf(id).catch(() => ethers.ZeroAddress)).toLowerCase();
      const tx = (fn, a) => ({ to: om, data: MO.encodeFunctionData(fn, a) });
      if (owner === om.toLowerCase()) {
        const li = await vault.loanInfo(id);
        if (li.debt > 0n) {
          const pos = await this.c(NLP.NPM).positions(id);
          await this.send(`cierre posición anterior #${id}: desapalanca todo (deuda $${ethers.formatUnits(li.debt, 6)})`, tx("deleverage", [{ tokenId: id, liquidity: pos.liquidity, minUsdcOut: 0n, deadline: this.dl() }, li.debt * 1003n / 1000n]));
        }
        await this.send(`cierre posición anterior #${id}: NFT vacío a la wallet`, tx("removeTo", [id, this.me]));
      }
      for (const t of [NLP.USDC, NLP.WETH]) {
        const b = await this.c(t).balanceOf(om);
        if (b > 0n) await this.send(`cierre posición anterior: ${t === NLP.USDC ? `${ethers.formatUnits(b, 6)} USDC` : `${ethers.formatEther(b)} WETH`} a la wallet`, tx("sweep", [t, this.me, 0n]));
      }
      run.done = true; await this.note(`posición anterior #${id} cerrada · USDC en wallet ${ethers.formatUnits(await this.c(NLP.USDC).balanceOf(this.me), 6)}`);
    } catch (e) { await this.note(`cierre posición anterior falló (${run.tries}/3) · ${(e.shortMessage || e.message).slice(0, 180)}`); }
  }

  async open(tag) {
    const run = (this.s.runs[tag] ??= { tries: 0 });
    if (!this.s.manager || run.tries >= 3) return;
    const have = Number(await this.c(NLP.USDC).balanceOf(this.me)) / 1e6;
    // tras un cierre puede faltar algo de centavos: abre con lo que hay si es ≥ 97 % de lo pedido
    let C = have >= this.cfg.usd ? this.cfg.usd : have >= this.cfg.usd * 0.97 ? Math.floor(have * 100) / 100 : this.cfg.usd;
    // re-apertura tras un cierre: entra exactamente lo que devolvió el cierre (ni más ni menos), para que el resultado siga la cuenta
    if (this.s.reopen && this.s.closeReturned > 0) C = Math.floor(Math.min(this.s.closeReturned, have) * 100) / 100;
    if (have < C || C < 1) { if (!run.waitNoted) { run.waitNoted = true; await this.note(`apertura ${tag}: esperando fondeo · USDC en wallet $${have.toFixed(2)} de $${C}`); } return; }
    run.tries++;
    try {
      const pr = await this.prices();
      const { V, F, A } = openSizing(C, this.cfg.a, this.cfg.r);
      const { lower, upper } = rangeTicks(pr.tick, this.cfg.rangePct, NLP.SPACING);
      const w0 = token0Share(pr.sqrtP, lower, upper);
      const borrowWeth = BigInt(Math.floor(V / pr.eth * 1e18));
      const sellWeth = BigInt(Math.floor(Number(borrowWeth) * (1 - w0) * 0.999));
      const minBtcOut = BigInt(Math.floor(Number(sellWeth) * pr.px * (1 - this.cfg.slipBps / 1e4)));
      const usdcIn = BigInt(Math.round(C * 1e6)), flash = BigInt(Math.floor(F * 1e6));
      const allow = await this.c(NLP.USDC).allowance(this.me, this.s.manager);
      if (allow < usdcIn) await this.send("approve USDC → NeutralLpManager", { to: NLP.USDC, data: I.encodeFunctionData("approve", [this.s.manager, usdcIn]) });
      await this.note(`apertura ${tag}: $${C} propios · LP $${V.toFixed(2)} (WETH ${(w0 * 100).toFixed(0)} % / cbBTC) rango ticks [${lower}, ${upper}] ±${this.cfg.rangePct} % · Compound: colateral $${A.toFixed(2)}, deuda ${ethers.formatEther(borrowWeth)} WETH · Revert: deuda $${F.toFixed(2)}`);
      await this.send(`apertura ${tag}: flash $${F.toFixed(2)} → Compound → WETH → cbBTC → LP → Revert → préstamo`, this.mgr("open", [{ usdcIn, borrowWeth, sellWeth, minBtcOut, tickLower: lower, tickUpper: upper, deadline: this.dl() }, flash]));
      this.s.tokenId = (await new ethers.Contract(this.s.manager, ART.abi, this.provider).tokenId()).toString();
      run.done = true; this.s.openedAt = this.s.reopen && this.s.openedAt ? this.s.openedAt : Date.now(); this.s.reopen = false; this.s.closeReturned = 0; this.s.nftSince = Date.now();
      this.s.entry = { usd: this.s.baseUsd ?? C, put: C, eth: pr.eth, btc: pr.btc, V, F, A, t: Date.now() };
      await this.save();
      const r = await this.read();
      await this.note(`abierta #${this.s.tokenId} · LP $${r.lpValue.toFixed(2)} · Revert deuda $${r.rDebt.toFixed(2)} salud ${r.h.revert.toFixed(3)} · Compound colateral $${r.cColl.toFixed(2)} deuda ${r.cDebt.toFixed(6)} WETH salud ${r.h.comet.toFixed(3)} · capital $${r.equity.toFixed(2)}`);
    } catch (e) { await this.note(`apertura ${tag} falló (${run.tries}/3) · ${(e.shortMessage || e.message).slice(0, 200)}`); }
  }

  async monitor() {
    const r = await this.read(), id = this.s.tokenId, cfg = this.cfg;
    this.s.last = { t: Date.now(), revert: r.h.revert, comet: r.h.comet, lp: r.lpValue, rDebt: r.rDebt, cColl: r.cColl, cDebt: r.cDebt, cDebtUsd: r.cDebtUsd, equity: r.equity, eth: r.pr.eth, btc: r.pr.btc, inRange: r.inRange, ticks: [Number(r.pos.tickLower), Number(r.pos.tickUpper)], tick: r.pr.tick };
    // comisiones puras: lo que el LP tiene por cobrar (lectura on-chain), sin efecto de precio
    trackCapital(this.s);
    if (r.feesUsd != null) Object.assign(this.s.last, feeTotals(this.s, r.feesUsd, r.lpValue), { compounds: this.s.compounds ?? 0, deposits: this.s.deposits ?? 0, depositedUsd: this.s.depositedUsd ?? 0, avgCap: avgCapital(this.s) }); // por cobrar + cobradas, desde la apertura
    this.s.minRevert = Math.min(this.s.minRevert ?? Infinity, r.h.revert); this.s.minComet = Math.min(this.s.minComet ?? Infinity, r.h.comet);
    // ganancia ya dentro del capital que falta re-apalancar (se calcula antes de imprimir la línea, para que el contador salga en ella)
    const gain = cfg.compoundGain && r.feesUsd != null ? unleveredGain(this.s.last, this.s.base, this.s.gainMark, r.feesUsd) : 0;
    if (cfg.compoundGain) this.s.last.gainPending = gain;
    if (Date.now() - this.lastLine > 30 * 60_000) { this.lastLine = Date.now(); console.log(`${new Date().toISOString()} ${this.line()}`); }

    // 1) salud: traspasos entre los dos lados
    if (r.h.revert < cfg.revertTrigger) {
      const amt = cometToRevertAmount(r, cfg.revertTarget, cfg.cometFloor);
      if (amt >= 0.5) { await this.send(`salud Revert ${r.h.revert.toFixed(3)} (cripto bajó) → $${amt.toFixed(2)} de Compound a Revert`, this.mgr("cometToRevert", [id, BigInt(Math.floor(amt * 1e6))])); this.s.transfers++; return; }
    }
    if (r.h.comet < cfg.cometTrigger) {
      const amt = revertToCometAmount(r, cfg.cometTarget, cfg.revertFloor);
      if (amt >= 0.5) { await this.send(`salud Compound ${r.h.comet.toFixed(3)} (cripto subió) → $${amt.toFixed(2)} de Revert a Compound`, this.mgr("revertToComet", [id, BigInt(Math.floor(amt * 1e6))])); this.s.transfers++; return; }
    }
    if (Math.min(r.h.revert, r.h.comet) < cfg.emergency) { await this.deleverage(r, 0.25, `salud baja (Revert ${r.h.revert.toFixed(3)}, Compound ${r.h.comet.toFixed(3)})`, r.h.comet < r.h.revert); return; }

    // 2) rango
    if (!r.inRange) {
      if (!this.s.outSince) { this.s.outSince = Date.now(); await this.note(`fuera de rango (tick ${r.pr.tick}, rango [${r.pos.tickLower}, ${r.pos.tickUpper}]) · espera ${cfg.outMin} min`); }
    } else if (this.s.outSince) { await this.note(`volvió al rango tras ${((Date.now() - this.s.outSince) / 60_000).toFixed(0)} min · sin re-centrar`); this.s.outSince = null; }
    const due = !r.inRange && recenterDue(false, this.s.outSince, Date.now(), cfg.outMin);
    if (due && Date.now() - (this.s.lastRecenter ?? 0) > cfg.cooldownMin * 60_000) { await this.recenter(r); return; }
    // 2b) ancho del rango distinto del pedido (cambió NLP_RANGE_PCT): re-centra al ancho nuevo, en rango y con el mismo enfriamiento
    const lo = Number(r.pos.tickLower), hi = Number(r.pos.tickUpper);
    if (r.inRange && rangeWidthOff(lo, hi, cfg.rangePct) && Date.now() - (this.s.lastRecenter ?? 0) > cfg.cooldownMin * 60_000) {
      await this.note(`ancho del rango [${lo}, ${hi}] (≈ ±${((1.0001 ** ((hi - lo) / 2) - 1) * 100).toFixed(1)} %) distinto del pedido ±${cfg.rangePct} % → re-centra al ancho nuevo`);
      await this.recenter(r); return;
    }
    // 3) ganancia realizada: comisiones por cobrar ≥ umbral → cobra y re-apalanca
    if (cfg.compoundUsd > 0 && r.inRange && r.feesUsd != null && r.feesUsd + gain >= cfg.compoundUsd) await this.compound(r, { gainUsd: gain });
  }

  /** Re-apalanca la ganancia realizada: cobra las comisiones, las pasa a USDC y repite con ellas el ciclo de la apertura sobre la
   *  misma NFT (USDC + flash → Compound → WETH → cbBTC → más liquidez → Revert presta el flash). Prueba el apalancamiento máximo
   *  (k = 1) y, si las saludes esperadas quedan bajo su piso o no simula, una fracción menor. */
  async compound(r, { extraUsd = 0, usdcIn = 0n, force = false, gainUsd = 0 } = {}) {
    const id = this.s.tokenId, cfg = this.cfg, now = Date.now();
    gainUsd = Number.isFinite(gainUsd) && gainUsd > 0 ? gainUsd : 0; // ganancia ya dentro del capital: no llega como USDC, la presta Revert
    const retryMin = gainUsd > 0 ? Math.max(cfg.gainRetryMin ?? 60, cfg.compoundCooldownMin) : cfg.compoundCooldownMin;
    const later = () => { if (gainUsd > 0) this.s.lastCompoundTry = now + (retryMin - cfg.compoundCooldownMin) * 60_000; };
    if (!force && now - (this.s.lastCompoundTry ?? 0) < cfg.compoundCooldownMin * 60_000) return false;
    this.s.lastCompoundTry = now;
    if (!this.canCompound) {
      if (now - (this.s.compoundNoteAt ?? 0) > 24 * 3600_000) { this.s.compoundNoteAt = now; await this.note(`comisiones por cobrar $${r.feesUsd.toFixed(2)} ≥ $${cfg.compoundUsd}: este contrato es de la versión anterior y no puede re-apalancar · hace falta abrir la posición con el contrato nuevo (NLP_NEW_MANAGER)`); }
      return false;
    }
    try {
      const C = extraUsd + r.feesUsd * (1 - COMPOUND_HAIRCUT) + gainUsd; // el capital nuevo (depósito) entra completo
      const minUsdcOut = BigInt(Math.max(0, Math.floor((extraUsd + r.feesUsd * (1 - cfg.slipBps / 1e4 - COMPOUND_HAIRCUT)) * 1e6) - 2));
      const w0 = token0Share(r.pr.sqrtP, Number(r.pos.tickLower), Number(r.pos.tickUpper));
      let why = "las saludes esperadas quedan bajo su piso";
      for (const k of [1, 0.66, 0.33]) {
        const z = compoundSizing(C, cfg.a, cfg.r, k);
        // la ganancia no entra como USDC: el colateral de la cobertura sube solo por lo que sí llega (comisiones, depósito y flash)
        const h = afterCompound({ rColl: r.rColl, rDebt: r.rDebt, rValue: r.rValue, hColl: r.cColl, hDebt: r.cDebtUsd, lt: NLP.COMET_LIQ_CF }, { ...z, A: z.A - gainUsd }, r.feesUsd);
        if (h.revert < cfg.revertFloor || h.hedge < cfg.cometFloor) continue;
        const borrowWeth = BigInt(Math.floor(z.V / r.pr.eth * 1e18));
        const sellWeth = BigInt(Math.floor(Number(borrowWeth) * (1 - w0) * 0.999));
        const minBtcOut = BigInt(Math.floor(Number(sellWeth) * r.pr.px * (1 - cfg.slipBps / 1e4)));
        const tx = this.mgr("compound", [{ tokenId: id, usdcIn, borrowWeth, sellWeth, minBtcOut, minUsdcOut, deadline: this.dl() }, BigInt(Math.floor(z.F * 1e6))]);
        try { await this.sim(tx); } catch (e) { why = `no simuló (${(e.shortMessage || e.message || String(e)).slice(0, 100)})`; continue; }
        const rc = await this.send(`${extraUsd > 0 ? `depósito de $${extraUsd.toFixed(2)} + ` : ""}re-apalanca: cobra $${r.feesUsd.toFixed(2)} de comisiones${gainUsd > 0 ? ` + $${gainUsd.toFixed(2)} de ganancia que ya estaba en el capital` : ""} → LP +$${z.V.toFixed(2)} · Revert +$${z.F.toFixed(2)} · Compound colateral +$${z.A.toFixed(2)} (apalancamiento ${(k * 100).toFixed(0)} % del máximo)`, tx);
        const got = recordCollected(this.s, { from: id, rc, eth: r.pr.eth, btc: r.pr.btc });
        this.s.compoundedUsd = (this.s.compoundedUsd ?? 0) + (got ? this.s.feeLog.at(-1).usd : r.feesUsd);
        if (extraUsd > 0) {
          // el depósito es capital nuevo: sube lo depositado y la base del resultado; no es ganancia
          trackCapital(this.s);
          this.s.deposits = (this.s.deposits ?? 0) + 1; this.s.depositedUsd = (this.s.depositedUsd ?? 0) + extraUsd;
          if (this.s.entry) { this.s.entry.usd = +(this.s.entry.usd + extraUsd).toFixed(2); this.s.baseUsd = this.s.entry.usd; }
          if (this.s.base) this.s.base.equity += extraUsd;
          (this.s.depositLog ??= []).push({ t: Date.now(), usd: extraUsd, tx: rc.hash }); this.s.depositLog = this.s.depositLog.slice(-60);
        } else this.s.compounds = (this.s.compounds ?? 0) + 1;
        if (gainUsd > 0) this.s.gainCompoundedUsd = (this.s.gainCompoundedUsd ?? 0) + gainUsd;
        await this.save();
        const n = await this.read();
        if (cfg.compoundGain && extraUsd === 0 && this.s.base && n?.equity != null) {
          // marca: todo lo ganado hasta aquí ya quedó re-apalancado; el contador hacia los $10 vuelve a empezar
          const b = baseResult({ equity: n.equity, total: (this.s.feesCollectedUsd ?? 0) + (n.feesUsd ?? 0) }, this.s.base);
          if (b && Number.isFinite(b.total)) { this.s.gainMark = +(b.total - (n.feesUsd ?? 0)).toFixed(4); await this.save(); }
        }
        await this.note(`${extraUsd > 0 ? `depósito ${this.s.deposits} hecho: $${extraUsd.toFixed(2)} · depositado en total $${this.s.entry?.usd}` : `re-apalancado (${this.s.compounds})`} · antes: LP $${r.lpValue.toFixed(2)} salud Revert ${r.h.revert.toFixed(3)} Compound ${r.h.comet.toFixed(3)} capital $${r.equity.toFixed(2)} · después: LP $${n.lpValue.toFixed(2)} salud Revert ${n.h.revert.toFixed(3)} Compound ${n.h.comet.toFixed(3)} capital $${n.equity.toFixed(2)} · re-apalancado en total $${this.s.compoundedUsd.toFixed(2)}`);
        return true;
      }
      await this.note(`${extraUsd > 0 ? `depósito de $${extraUsd.toFixed(2)} pospuesto (el USDC sigue en la wallet)` : "re-apalancamiento pospuesto"} · ${why} · reintenta en ${retryMin} min`); later();
    } catch (e) { later(); await this.note(`${extraUsd > 0 ? `depósito de $${extraUsd.toFixed(2)} falló (el USDC sigue en la wallet)` : "re-apalancamiento falló"} · ${(e.shortMessage || e.message).slice(0, 180)} · reintenta en ${retryMin} min`); }
    return false;
  }

  /** Depósito del día dirigido a la original (regla de Jose 2026-11-17: el depósito va a la que vaya ganando). Lo llama la espejo,
   *  que lleva el calendario y el fondeo: `usd` USDC de la wallet → compound() con apalancamiento completo sobre la misma NFT.
   *  Devuelve { ok, usd } o { ok: false, why } sin mover dinero. */
  async depositFromWallet(usd) {
    if (!this.live || !this.s?.tokenId || this.s.closed) return { ok: false, why: "la original no tiene posición abierta" };
    if (!this.canCompound) return { ok: false, why: "el contrato de la original es de la versión anterior", fatal: true };
    if (this.busy) return { ok: false, why: "la original está ocupada" };
    this.busy = true;
    try {
      const r = await this.read(), cfg = this.cfg;
      if (!r.inRange || r.feesUsd == null) return { ok: false, why: r.inRange ? "sin lectura de comisiones de la original" : "la original está fuera de rango" };
      const inWallet = Number(await this.c(NLP.USDC).balanceOf(this.me)) / 1e6, amount = Math.floor(Math.min(usd, inWallet) * 1e6) / 1e6;
      if (!(amount >= 1)) return { ok: false, why: `USDC en la wallet $${inWallet.toFixed(2)}` };
      // saludes esperadas con el apalancamiento más bajo de la lista: si ni así pasan, no mueve el dinero
      const z = compoundSizing(amount, cfg.a, cfg.r, 0.33), h = afterCompound({ rColl: r.rColl, rDebt: r.rDebt, rValue: r.rValue, hColl: r.cColl, hDebt: r.cDebtUsd, lt: NLP.COMET_LIQ_CF }, z, r.feesUsd);
      if (h.revert < cfg.revertFloor || h.hedge < cfg.cometFloor) return { ok: false, why: `las saludes esperadas de la original quedan bajo su piso (Revert ${h.revert.toFixed(3)}, Compound ${h.hedge.toFixed(3)})` };
      const usdcIn = BigInt(Math.round(amount * 1e6));
      if ((await this.c(NLP.USDC).allowance(this.me, this.s.manager)) < usdcIn) await this.send("approve USDC → NeutralLpManager", { to: NLP.USDC, data: I.encodeFunctionData("approve", [this.s.manager, usdcIn]) });
      const ok = await this.compound(r, { extraUsd: amount, usdcIn, force: true });
      return ok ? { ok: true, usd: amount } : { ok: false, why: "el depósito a la original no simuló o falló" };
    } catch (e) { return { ok: false, why: (e.shortMessage || e.message || String(e)).slice(0, 160) }; }
    finally { this.busy = false; await this.save().catch(() => {}); }
  }

  async recenter(r) {
    const id = this.s.tokenId, cfg = this.cfg;
    this.s.lastRecenter = Date.now();
    try {
      const L = Number(r.pos.liquidity), am = amountsFor(L, r.pr.sqrtP, Number(r.pos.tickLower), Number(r.pos.tickUpper));
      const fees = await this.provider.call({ from: NLP.VAULT, to: NLP.NPM, data: I.encodeFunctionData("collect", [{ tokenId: id, recipient: NLP.VAULT, amount0Max: MAX128, amount1Max: MAX128 }]) }).then((d) => I.decodeFunctionResult("collect", d)).catch(() => [0n, 0n]);
      const x0 = am.a0 + Number(fees[0]), x1 = am.a1 + Number(fees[1]);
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
      await this.note(`re-centrado: nueva #${nid} · salud Revert ${n.h.revert.toFixed(3)} Compound ${n.h.comet.toFixed(3)} · capital $${n.equity.toFixed(2)}${got ? ` · comisiones cobradas ${ethers.formatEther(got.fee0)} WETH + ${ethers.formatUnits(got.fee1, 8)} cbBTC ($${this.s.feeLog.at(-1).usd.toFixed(3)}), reinvertidas en la NFT nueva · cobradas en total $${this.s.feesCollectedUsd.toFixed(3)}` : " · comisiones cobradas: no se encontraron en el recibo"}`);
    } catch (e) { await this.note(`re-centrado falló · ${(e.shortMessage || e.message).slice(0, 180)} · reintenta tras el enfriamiento`); }
  }

  /** Reduce todo en proporción `frac` (LP, deuda Revert, deuda WETH, colateral Compound). */
  /** cometWeak: retira de Compound solo lo del flash (baja la deuda WETH más que el colateral → sube la salud de Compound);
   *  si no, retira la fracción del colateral y el sobrante repaga Revert (sube la salud de Revert). */
  async deleverage(r, frac, why, cometWeak = false) {
    const id = this.s.tokenId;
    const liq = BigInt(Math.floor(Number(r.pos.liquidity) * frac));
    const flash = BigInt(Math.floor(r.rDebt * frac * 1e6));
    const withdraw = cometWeak ? flash * 1002n / 1000n + 1n : BigInt(Math.floor(r.cColl * frac * 1e6));
    const minWethOut = 0n;
    for (const k of cometWeak ? [1, 1.05, 1.1] : [1, 0.9, 0.8]) {
      const tx = this.mgr("deleverage", [{ tokenId: id, liquidity: liq, withdrawUsdc: BigInt(Math.floor(Number(withdraw) * k)), minWethOut, close: false, deadline: this.dl() }, flash]);
      try { await this.sim(tx); } catch { continue; }
      await this.send(`${why}: desapalanca ${(frac * 100).toFixed(0)} % con flashloan`, tx); this.s.deleverages++; return true;
    }
    await this.note(`${why}: el desapalancamiento no simuló`); return false;
  }

  /** Cierra todo: repaga Revert, saca el NFT, cbBTC→WETH, repaga Compound, retira el USDC; saldos al dueño. */
  async closeAll(tag) {
    const run = (this.s.runs[`close:${tag}`] ??= { tries: 0 });
    if (run.tries >= 3) return; run.tries++;
    try {
      const r = await this.read(), id = this.s.tokenId;
      const usdcBefore = await this.c(NLP.USDC).balanceOf(this.me), wethBefore = await this.c(NLP.WETH).balanceOf(this.me);
      const flash = r.li.debt * 1003n / 1000n + 10n;
      let sent = false;
      for (const k of [1, 0.98, 0.95, 0.9, 0.8]) {
        const tx = this.mgr("deleverage", [{ tokenId: id, liquidity: 0n, withdrawUsdc: BigInt(Math.floor(r.cColl * k * 1e6)), minWethOut: 0n, close: true, deadline: this.dl() }, flash]);
        try { await this.sim(tx); } catch { continue; }
        const rc = await this.send(`cierre ${tag}: repaga todo y retira ${(k * 100).toFixed(0)} % del colateral de Compound`, tx); sent = true;
        const got = recordCollected(this.s, { from: id, rc, eth: r.pr.eth, btc: r.pr.btc }); // las comisiones cobradas al cerrar siguen contando
        await this.note(`cierre ${tag}: capital antes de cerrar $${r.equity.toFixed(2)}${got ? ` · comisiones cobradas $${this.s.feeLog.at(-1).usd.toFixed(3)} · cobradas en total $${this.s.feesCollectedUsd.toFixed(3)}` : ""}`);
        await this.save(); break;
      }
      if (!sent) throw new Error("ninguna variante de cierre simuló");
      const rest = Number(await this.c(NLP.COMET).collateralBalanceOf(this.s.manager, NLP.USDC));
      const debt = await this.c(NLP.COMET).borrowBalanceOf(this.s.manager);
      if (rest > 0 && debt === 0n) await this.send(`cierre ${tag}: resto del colateral de Compound`, this.mgr("cometWithdraw", [NLP.USDC, BigInt(rest)]));
      for (const t of [NLP.USDC, NLP.WETH, NLP.CBBTC]) if ((await this.c(t).balanceOf(this.s.manager)) > 0n) await this.send(`cierre ${tag}: saldo a la wallet`, this.mgr("sweep", [t, 0n]));
      run.done = true; this.s.closed = true;
      // lo que devolvió el cierre: el USDC que llegó a la wallet. El WETH sobrante (la ganancia: comisiones y precio) llega aparte,
      // como WETH, y se queda en la wallet: cuenta como retiro de capital, no como pérdida. Si otro módulo movió la wallet en esos
      // segundos y la diferencia no cuadra, vale el capital que tenía la posición menos ese WETH.
      const ret = Number((await this.c(NLP.USDC).balanceOf(this.me)) - usdcBefore) / 1e6;
      const wethGot = Number((await this.c(NLP.WETH).balanceOf(this.me)) - wethBefore) / 1e18;
      this.s.closeWethUsd = wethGot > 0 ? wethGot * r.pr.eth : 0;
      const expected = r.equity - this.s.closeWethUsd;
      this.s.closeReturned = ret > expected * 0.98 && ret < expected * 1.005 ? ret : Math.floor(expected * 0.99 * 100) / 100;
      await this.note(`cerrada · devolvió $${this.s.closeReturned.toFixed(2)} en USDC${this.s.closeWethUsd > 0.005 ? ` + ${wethGot.toFixed(6)} WETH ($${this.s.closeWethUsd.toFixed(2)}) que se quedan en la wallet` : ""} · wallet USDC ${ethers.formatUnits(await this.c(NLP.USDC).balanceOf(this.me), 6)} · deuda WETH restante ${ethers.formatEther(debt)}`);
    } catch (e) { await this.note(`cierre ${tag} falló (${run.tries}/3) · ${(e.shortMessage || e.message).slice(0, 180)}`); }
  }

  /** Resto del cierre (2026-12-04, cierre fin-1204): la deuda WETH de Compound era mayor que el WETH del LP (la cobertura cubría todo
   *  el LP con WETH), así que el cierre dejó deuda y 10 % del colateral. Compra el WETH exacto con USDC de la wallet (Uniswap v3
   *  0.05 %, directo al contrato), lo suministra a Compound (repaga), retira el colateral USDC y lo que sobre, y barre a la wallet. */
  async closeRest(tag) {
    const run = (this.s.runs[`rest:${tag}`] ??= { tries: 0 });
    if (run.done || run.tries >= 3) return; run.tries++;
    try {
      const comet = this.c(NLP.COMET), mg = this.s.manager;
      let debt = await comet.borrowBalanceOf(mg);
      if (debt > 0n) {
        const need = debt * 1003n / 1000n + 1000n;
        const px = this.s.last?.eth ?? 1700;
        const maxIn = BigInt(Math.ceil(Number(ethers.formatEther(need)) * px * 1.04 * 1e6));
        const R = new ethers.Interface(["function exactOutputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountOut,uint256 amountInMaximum,uint160 sqrtPriceLimitX96)) payable returns (uint256 amountIn)"]);
        if ((await this.c(NLP.USDC).allowance(this.me, NLP.ROUTER)) < maxIn) await this.send(`cierre ${tag}: approve USDC→router`, { to: NLP.USDC, data: I.encodeFunctionData("approve", [NLP.ROUTER, maxIn]) });
        await this.send(`cierre ${tag}: compra ${ethers.formatEther(need)} WETH (máx. $${(Number(maxIn) / 1e6).toFixed(2)} USDC) para la deuda de Compound`, { to: NLP.ROUTER, data: R.encodeFunctionData("exactOutputSingle", [{ tokenIn: NLP.USDC, tokenOut: NLP.WETH, fee: 500, recipient: mg, amountOut: need, amountInMaximum: maxIn, sqrtPriceLimitX96: 0n }]) });
        await this.send(`cierre ${tag}: repaga la deuda WETH de Compound`, this.mgr("cometSupply", [NLP.WETH, 0n]));
      }
      debt = await comet.borrowBalanceOf(mg);
      if (debt > 0n) throw new Error(`queda deuda ${ethers.formatEther(debt)} WETH`);
      const coll = await comet.collateralBalanceOf(mg, NLP.USDC);
      if (coll > 0n) await this.send(`cierre ${tag}: retira el colateral USDC de Compound ($${(Number(coll) / 1e6).toFixed(2)})`, this.mgr("cometWithdraw", [NLP.USDC, coll]));
      if ((await comet.balanceOf(mg)) > 0n) await this.send(`cierre ${tag}: retira el WETH sobrante de Compound`, this.mgr("cometWithdraw", [NLP.WETH, ethers.MaxUint256]));
      for (const t of [NLP.USDC, NLP.WETH, NLP.CBBTC]) if ((await this.c(t).balanceOf(mg)) > 0n) await this.send(`cierre ${tag}: saldo a la wallet`, this.mgr("sweep", [t, 0n]));
      run.done = true;
      await this.note(`cierre ${tag} completo: Compound sin deuda ni colateral · wallet USDC ${ethers.formatUnits(await this.c(NLP.USDC).balanceOf(this.me), 6)} · WETH ${ethers.formatEther(await this.c(NLP.WETH).balanceOf(this.me))}`);
    } catch (e) { await this.note(`cierre ${tag} (resto) falló (${run.tries}/3) · ${(e.shortMessage || e.message).slice(0, 180)}`); }
  }

  line() {
    const l = this.s.last; if (!l) return `lp-neutral: ${this.s.tokenId ? `#${this.s.tokenId}` : "sin posición"}`;
    const e = this.s.entry;
    return `lp-neutral: #${this.s.tokenId} · LP $${l.lp.toFixed(2)} ${l.inRange ? "en rango" : "FUERA de rango"} · Revert deuda $${l.rDebt.toFixed(2)} salud ${l.revert.toFixed(3)} · Compound colateral $${l.cColl.toFixed(2)} deuda ${l.cDebt.toFixed(6)} WETH ($${l.cDebtUsd.toFixed(2)}) salud ${l.comet.toFixed(3)}${feeText(l)} · capital $${l.equity.toFixed(2)}${e ? ` (inicio $${e.usd}, ${((l.equity / e.usd - 1) * 100).toFixed(2)} %)` : ""}${baseText(l, this.s.base)}${l.gainPending != null ? ` · por re-apalancar $${(l.gainPending + (l.fees ?? 0)).toFixed(2)} de $${this.cfg.compoundUsd}` : ""} · ETH $${l.eth.toFixed(0)} BTC $${l.btc.toFixed(0)} · re-centrados ${this.s.recenters} traspasos ${this.s.transfers} desapalancamientos ${this.s.deleverages}${this.s.compounds ? ` re-apalancamientos ${this.s.compounds}` : ""}${this.s.deposits ? ` · depósitos ${this.s.deposits} ($${(this.s.depositedUsd ?? 0).toFixed(2)}; capital promedio $${avgCapital(this.s).toFixed(2)})` : ""}`;
  }
  view() { return { ready: true, manager: this.s.manager, tokenId: this.s.tokenId, entry: this.s.entry, last: this.s.last, minRevert: this.s.minRevert, minComet: this.s.minComet, recenters: this.s.recenters, transfers: this.s.transfers, deleverages: this.s.deleverages, compounds: this.s.compounds ?? 0, canCompound: !!this.s.canCompound && this.s.managerVer === ART.version, events: this.s.events.slice(0, 30), line: this.line(), cfg: this.cfg }; }
}
