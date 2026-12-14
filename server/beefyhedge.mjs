// lp-beefy-op (Jose 2026-12-04, doc 68): vault de Beefy CLM WETH-USDC (Aerodrome Slipstream, Optimism) con el ETH del LP cubierto
// por un corto de ETH en Hyperliquid (dex principal, margen cruzado). Corre en el worker de Base: el fondeo sale de Base con Relay
// y las transacciones de Optimism las firma la misma llave con un proveedor propio de Optimism.
//   Apertura (una vez por etiqueta BH_OPEN):
//     1) fondeo desde Base vía Relay, un tramo por vuelta: ETH de gas a Optimism (solo si hace falta, BH_GAS_USD), USDC a Optimism
//        (BH_LP_USD) y USDC a Hyperliquid (BH_HL_USD);
//     2) en Optimism: USDC → proporción del CLM → deposit CLM → deposit en el vault (enterClm de beefyclm.mjs, ya probado);
//     3) corto de ETH = WETH que nos toca en el CLM.
//   Cada BH_EVERY_S (60 s): lee nuestra parte del CLM (vault → participaciones del CLM → balances()/totalSupply) y reajusta el corto
//   si el desfase pasa BH_REBAL_PCT % del objetivo y la orden mínima de Hyperliquid (~$10.5). Línea de reporte cada 30 min.
//   Cierre (BH_CLOSE=<etiqueta>): retira del vault y del CLM a USDC en Optimism (exitClm) y cierra el corto. Los fondos se quedan
//   en Optimism y Hyperliquid. BH=0 apaga el módulo.
//   Depósito del día (Jose 2026-12-08, NLP_ADD_TO=beefy-op; lo llama lp-neutral2, que lleva el calendario y el fondeo):
//     depositFromWallet() manda el USDC de Base por Relay, repartido como en la apertura (vault / margen, BH_ADD_HL_PCT para
//     fijarlo); el ciclo espera los fondos, los mete al CLM y al vault (enterClm con un run propio) y reajusta el corto.
//     Lo depositado sube exactamente lo que salió de Base (las comisiones del puente quedan dentro del resultado).
//   Cada transacción se simula (estimateGas) antes de enviarse. Las reglas de salida del doc 68 se AVISAN en la línea; no cierran solas.
import { ethers } from "ethers";
import { enterClm, exitClm } from "./beefyclm.mjs";
import { Hl, hedgeOrder, hlAccount } from "./hl.mjs";
import { parseQuote, BASE_ID, BASE_USDC } from "./bridge.mjs";
import { SymbolConverter } from "@nktkas/hyperliquid/utils";

export const BH = {
  VAULT_ID: "aero-cow-optimism-usdc-weth-vault",
  OP_ID: 10,
  USDC: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
  WETH: "0x4200000000000000000000000000000000000006",
  COIN: "ETH",
  // Uniswap v3 en Optimism (docs.uniswap.org/contracts/v3/reference/deployments/optimism-deployments); se verifica en la cadena
  NET: { beefy: "optimism", stable: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85", stableSym: "USDC", stableDec: 6, wnative: "0x4200000000000000000000000000000000000006", router: "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45", quoter: "0x61fFE014bA17989E743c5F6cB21bF9697530B21e", uniFactory: "0x1F98431c8aD98523631AE4a59f267346ea31F984", nativeFee: 500 },
  RPCS: ["https://optimism-rpc.publicnode.com", "https://mainnet.optimism.io", "https://optimism.drpc.org", "https://1rpc.io/op"],
  DEST: { gas: { id: 10, currency: "0x0000000000000000000000000000000000000000" }, op: { id: 10, currency: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85" }, hl: { id: 1337, currency: "0x00000000000000000000000000000000" } },
};
// Depósito a un live (cctphl.mjs, store "livedep"): el USDC pasa por la cuenta de Hyperliquid del bot, la misma que lleva el corto
// de la beefy-op. Jose (12 dic): mientras está ahí NO es de la beefy-op ("su máximo incluía los $50 de TECHO LENTO que pasaron por
// su cuenta de Hyperliquid"). Ya acreditado (paso "enviar", o parado en ese paso) se resta; en "credito" (o parado antes de saber
// si llegó) no se sabe si ya está en la cuenta: unsure, y el ciclo no mueve el máximo, ni avisa, ni imprime línea.
export function liveTransit(ld) {
  const c = ld?.cur; if (!c || !c.b2Tx || !(c.usd > 0)) return { usd: 0, unsure: false };
  // con la transferencia rápida de CCTP lo acreditado es el monto menos la comisión de Circle (c.net, 6 decimales)
  if (c.step === "enviar" || (c.step === "parado" && /^envío/.test(c.stopAt ?? ""))) return { usd: c.net ? Number(BigInt(c.net)) / 1e6 : c.usd, unsure: false };
  if (c.step === "credito" || c.step === "parado") return { usd: 0, unsure: true };
  return { usd: 0, unsure: false };
}
// máximo y caída sobre el RESULTADO (capital − base con depósitos), no sobre el capital: un depósito no es un nuevo máximo
export function drawdown(peakRes, res, capAvg) {
  const peak = Math.max(peakRes ?? res, res);
  return { peak, pct: capAvg > 0 ? ((peak - res) / capAvg) * 100 : 0 };
}
const I = new ethers.Interface([
  "function balanceOf(address) view returns (uint256)",
  "function getPricePerFullShare() view returns (uint256)",
  "function balances() view returns (uint256 amount0, uint256 amount1)",
  "function totalSupply() view returns (uint256)",
  "function want() view returns (address)",
  "function strategy() view returns (address)",
  "function range() view returns (uint256 lowerPrice, uint256 upperPrice)",
  "function price() view returns (uint256 _price)",
  "function factory() view returns (address)",
]);
const num = (x) => { const v = Number(x); return Number.isFinite(v) ? v : 0; };

// ---------------------------------------------------------------- funciones puras (test-local/test_beefyhedge.mjs)
/** Nuestra parte del CLM: participaciones del vault × precio por acción → participaciones del CLM → montos. Crudos (bigint). */
export function clmShare({ vaultShares, ppfs, clmLoose = 0n, bal0, bal1, supply }) {
  const sh = vaultShares * ppfs / 10n ** 18n + clmLoose;
  if (supply === 0n || sh === 0n) return { sh, a0: 0n, a1: 0n };
  return { sh, a0: bal0 * sh / supply, a1: bal1 * sh / supply };
}
/** ¿Hay que reajustar el corto? target y cur en ETH (corto negativo). Umbral = máx(pct % del objetivo, orden mínima). */
export function hedgeNeed(target, cur, px, szDec, { pct = 10, minUsd = 10.5 } = {}) {
  const thr = Math.max(Math.abs(target) * px * pct / 100, minUsd);
  return hedgeOrder(target, cur, px, szDec, { minUsd, minDiffUsd: thr });
}
/** Base y capital promedio con depósitos: base al abrir + cada depósito desde su hora; promedio ponderado por tiempo. */
export function capitalBase(base0, since, adds = [], now = Date.now()) {
  let base = base0, area = 0, t = since;
  for (const a of [...adds].filter((x) => x.t > since && x.t <= now).sort((x, y) => x.t - y.t)) { area += base * (a.t - t); base += a.usd; t = a.t; }
  area += base * (now - t);
  const addUsd = adds.filter((x) => x.t > since && x.t <= now).reduce((z, x) => z + x.usd, 0);
  return { base, avg: now > since ? area / (now - since) : base, addUsd, n: adds.filter((x) => x.t > since && x.t <= now).length };
}
/** Resultado y ritmo: capital − depositado; % por día sobre lo depositado. */
export function perf(capital, deposited, sinceMs, now = Date.now(), avg = deposited) {
  const res = capital - deposited, days = (now - sinceMs) / 86400_000;
  return { res, pct: avg > 0 ? res / avg * 100 : 0, perDay: days > 0.02 && avg > 0 ? res / avg * 100 / days : null, days };
}
/** Pérdida impermanente abierta, como fracción del valor del LP, de una posición concentrada [pa, pb] acuñada en su centro
 *  geométrico y vista al precio p (las tres en las mismas unidades; la fracción no depende de cuál moneda es la base). */
export function openIlFrac(p, pa, pb) {
  if (!(pa > 0 && pb > pa && p > 0)) return 0;
  const a = Math.sqrt(pa), b = Math.sqrt(pb), c = Math.sqrt(a * b), s = Math.min(b, Math.max(a, Math.sqrt(p)));
  const x = 1 / s - 1 / b, y = s - a, P = p; // montos con L = 1 al precio p (limitados al rango)
  const V = x * P + y, H = (1 / c - 1 / b) * P + (c - a);
  return V > 0 ? (V - H) / V : 0;
}
/** Separa el resultado de la beefy-op (Jose 2026-12-09: "Cómo que sin dato. Arregla eso"). Todo en USD.
 *  comisiones = participaciones del CLM que el vault agregó al componer sus recompensas (vault × ppfs − lo que metimos) × valor
 *  por participación; pérdida impermanente = (lo que metimos al CLM, valuado hoy) − (las monedas de cada entrada, valuadas hoy);
 *  abierta = la del rango actual de Beefy (estimada con su rango principal); fijada = el resto (lo que Beefy fijó al re-centrar);
 *  lo demás = resultado − comisiones − pérdida impermanente (corto, funding, reajustes, puentes, margen y desfase de cobertura). */
export function splitOp({ ourSh, tranches, vpsUsd, px, lpUsd, openFrac, result }) {
  const baseSh = tranches.reduce((z, t) => z + t.sh, 0);
  const fees = Math.max(0, ourSh - baseSh) * vpsUsd;
  const hold = tranches.reduce((z, t) => z + t.eth * px + t.usdc, 0);
  const il = baseSh * vpsUsd - hold, open = openFrac * lpUsd, fixed = il - open;
  return { fees, il, open, fixed, rest: result - fees - il, price: result - fees };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// campos de una entrada al CLM (los demás del run son direcciones ya resueltas del vault/CLM y se reusan en los depósitos)
const ENTRY_KEYS = ["ethIn", "usdcIn", "xIn", "usdcForClm", "ratio", "clmShares", "used", "leftover", "cleanup", "mooShares", "txs", "clmOut", "usdcOut", "partial", "claimedStable"];

/** Hyperliquid en el dex principal (ETH). El cliente base está hecho para HIP-3 ("xyz"); aquí se usa el dex "" y la cuenta
 *  se lee una sola vez (en el dex principal el estado del dex y el "main" son el mismo). */
class HlMain extends Hl {
  constructor(o) { super({ ...o, dex: "" }); }
  async init() {
    this.conv = await SymbolConverter.create({ transport: this.t });
    const sm = await this.info.spotMeta(); const u = sm.tokens.find((x) => x.name === "USDC"); this.usdcToken = u ? `${u.name}:${u.tokenId}` : "USDC";
    return this;
  }
  async mark(coin) {
    const [meta, ctxs] = await this.info.metaAndAssetCtxs();
    const i = meta.universe.findIndex((x) => x.name === coin);
    if (i < 0) throw new Error(`Hyperliquid: ${coin} sin contexto`);
    return { px: Number(ctxs[i].markPx), oracle: Number(ctxs[i].oraclePx), funding: Number(ctxs[i].funding), maxLev: meta.universe[i].maxLeverage };
  }
  async state(coin) {
    const [m, spot, mode] = await Promise.all([this.info.clearinghouseState({ user: this.me }), this.info.spotClearinghouseState({ user: this.me }).catch(() => null), this.mode()]);
    const p = m.assetPositions.find((x) => x.position.coin === coin)?.position;
    const u = spot?.balances?.find((b) => b.coin === "USDC");
    const a = hlAccount({ dex: m, main: { marginSummary: { totalMarginUsed: 0 } }, spotUsdc: u ? { total: Number(u.total), hold: Number(u.hold) } : null, mode });
    return { size: p ? Number(p.szi) : 0, entry: p ? Number(p.entryPx) : null, upnl: p ? Number(p.unrealizedPnl) : 0, liqPx: p?.liquidationPx ? Number(p.liquidationPx) : null, funding: p ? -Number(p.cumFunding?.sinceOpen ?? 0) : 0, ...a };
  }
}

export class BeefyHedge {
  constructor({ executor, provider, store, diag }) {
    this.x = executor; this.baseProvider = provider; this.store = store; this.diag = diag;
    this.cfg = {
      tag: process.env.BH_OPEN || null, close: process.env.BH_CLOSE || null,
      lpUsd: Number(process.env.BH_LP_USD ?? 0), hlUsd: Number(process.env.BH_HL_USD ?? 0), gasUsd: Number(process.env.BH_GAS_USD ?? 1.5),
      lev: Number(process.env.BH_LEV ?? 3), rebalPct: Number(process.env.BH_REBAL_PCT ?? 10), minOrderUsd: Number(process.env.BH_MIN_ORDER_USD ?? 10.5),
      everyS: Math.max(20, Number(process.env.BH_EVERY_S ?? 60)), lineMin: Number(process.env.BH_LINE_MIN ?? 30),
      maxFeePct: Number(process.env.BH_FUND_MAX_FEE_PCT ?? 3), vaultId: process.env.BH_VAULT_ID || BH.VAULT_ID,
      addHlPct: process.env.BH_ADD_HL_PCT != null ? Number(process.env.BH_ADD_HL_PCT) : null, // parte del depósito que va al margen (null = como en la apertura)
    };
    // interfaz que piden enterClm/exitClm
    this.kind = "lp-beefy-op"; this.net = BH.NET; this.vaultId = this.cfg.vaultId; this.slipBps = 50; this.reserve = ethers.parseEther("0.00015");
    this.busy = false; this.lastLine = 0; this.rpcIdx = 0;
  }
  get live() { return this.x?.mode === "live" && !!process.env.PRIVATE_KEY; }
  get me() { return this.wallet.address; }
  async init() {
    this.s = (await this.store.get("bh")) ?? { runs: {}, events: [], rebal: 0, rebalUsd: 0, rebalFeeUsd: 0, bridgeFeeUsd: 0 };
    this.useRpc(0);
    this.wallet0 = new ethers.Wallet(process.env.PRIVATE_KEY.trim());
    this.hl = await new HlMain({ privateKey: process.env.PRIVATE_KEY.trim() }).init();
    if (this.s.run) this.run = this.s.run;
    this.backfillTranches();
  }
  /** Entradas al CLM (participaciones y monedas al entrar) para separar comisiones y pérdida impermanente. La apertura del 4 dic
   *  se tomó de su línea "ABIERTA" (LP 0.06896 ETH + $7.39; su "used" quedó en cero por la falla de RPC); los depósitos, de las
   *  monedas que tomó el CLM, escaladas por las participaciones del sobrante reinvertido. */
  backfillTranches() {
    if (this.s.tranches || !this.s.opened || !this.run?.clmShares) return;
    const sh = (x) => Number(BigInt(x)) / 1e18;
    const t = [{ t: this.s.opened.at, sh: sh(this.run.clmShares), eth: 0.06896, usdc: 7.39, src: "apertura" }];
    const a = this.s.add, ar = a?.run;
    if (a?.done && ar?.clmShares && ar.used) {
      const added = BigInt(ar.cleanup?.added ?? "0"), first = BigInt(ar.clmShares) - added, k = first > 0n ? Number(BigInt(ar.clmShares)) / Number(first) : 1;
      const [u0, u1] = ar.used.map((x) => Number(BigInt(x))), [uU, uE] = this.run.usdcIs0 ? [u0, u1] : [u1, u0];
      t.push({ t: a.t, sh: sh(ar.clmShares), eth: uE / 1e18 * k, usdc: uU / 1e6 * k, src: `depósito ${a.n}` });
    }
    this.s.tranches = t;
  }
  useRpc(i) {
    this.rpcIdx = i % BH.RPCS.length;
    // públicos primero: la cuota mensual de Alchemy se agota (2026-12-04: "could not coalesce error")
    const urls = process.env.ALCHEMY_KEY ? [...BH.RPCS, `https://opt-mainnet.g.alchemy.com/v2/${process.env.ALCHEMY_KEY}`] : BH.RPCS;
    this.provider = new ethers.JsonRpcProvider(urls[this.rpcIdx % urls.length], BH.OP_ID, { staticNetwork: true });
    this.wallet = new ethers.Wallet(process.env.PRIVATE_KEY.trim(), this.provider);
    this.signer = new ethers.NonceManager(this.wallet);
  }
  async save() { this.s.updatedAt = Date.now(); if (this.run && !this.inAdd) this.s.run = this.run; await this.store.set("bh", this.s); }
  async note(m) { this.s.events.unshift({ t: Date.now(), m }); this.s.events.length = Math.min(this.s.events.length, 80); await this.diag(`lp-beefy-op: ${m}`); }
  start() { this.timer = setInterval(() => this.tick().catch((e) => this.diag(`lp-beefy-op: error · ${(e.shortMessage || e.message).slice(0, 200)}`)), this.cfg.everyS * 1000); setTimeout(() => this.tick().catch(() => {}), 15_000); }
  stop() { clearInterval(this.timer); }

  // ---------------------------------------------------------------- envío en Optimism (lo usan enterClm/exitClm)
  async sim(tx) { const g = await this.provider.estimateGas({ from: this.me, ...tx }); return g * 13n / 10n; }
  async send(step, tx) {
    const gasLimit = await this.sim(tx);
    const r = await this.signer.sendTransaction({ ...tx, gasLimit });
    // si el RPC falla al confirmar, se vuelve a esperar el MISMO hash con otro RPC (2026-12-04: un deposit enviado quedó sin registrar)
    let rc = null;
    for (let i = 0; i < 3 && !rc; i++) {
      try { rc = await this.provider.waitForTransaction(r.hash, 1, 180_000); }
      catch (e) { await this.diag(`lp-beefy-op: ${step} enviada ${r.hash}; el RPC falló al confirmar (${(e.shortMessage || e.message).slice(0, 80)}) → otro RPC`); this.useRpc(this.rpcIdx + 1); }
    }
    if (!rc || rc.status !== 1) { this.signer.reset(); throw new Error(`${step}: ${r.hash} ${rc ? "revertida" : "sin recibo"}`); }
    (this.run ??= { txs: [] }).txs ??= []; this.run.txs.push({ step, hash: r.hash });
    await this.note(`${step} · tx ${r.hash}`); await this.save();
    return rc;
  }
  async bal(token) { return BigInt(await this.provider.call({ to: token, data: I.encodeFunctionData("balanceOf", [this.me]) })); }
  async c(to, fn, args = []) { return I.decodeFunctionResult(fn, await this.provider.call({ to, data: I.encodeFunctionData(fn, args) })); }

  // ---------------------------------------------------------------- fondeo desde Base (Relay)
  async relay(leg, usd) {
    const d = BH.DEST[leg], me = this.wallet0.address;
    const amt = ethers.parseUnits(usd.toFixed(2), 6);
    const have = BigInt(await this.baseProvider.call({ to: BASE_USDC, data: I.encodeFunctionData("balanceOf", [me]) }));
    if (have < amt) throw Object.assign(new Error(`esperando USDC en Base para ${leg} ($${usd}; hay ${ethers.formatUnits(have, 6)})`), { wait: true });
    const body = { user: me, recipient: me, originChainId: BASE_ID, destinationChainId: d.id, originCurrency: BASE_USDC, destinationCurrency: d.currency, amount: amt.toString(), tradeType: "EXACT_INPUT" };
    const res = await fetch(`${process.env.RELAY_API || "https://api.relay.link"}/quote/v2`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
    const q = await res.json().catch(() => null);
    if (!res.ok) throw new Error(`Relay ${res.status}: ${(q?.message ?? "").slice(0, 160)}`);
    const qp = parseQuote(q);
    if (!qp.txs.length || qp.txs.some((t) => t.chainId !== BASE_ID)) throw new Error("cotización de Relay inesperada");
    const feePct = qp.inUsd > 0 && qp.outUsd > 0 ? (1 - qp.outUsd / qp.inUsd) * 100 : null;
    if (feePct !== null && feePct > this.cfg.maxFeePct) throw new Error(`comisión de Relay ${feePct.toFixed(2)} % (> ${this.cfg.maxFeePct} %)`);
    const hashes = [];
    for (const t of qp.txs) {
      const tx = { from: me, to: t.to, data: t.data, value: t.value };
      await this.baseProvider.call(tx);
      const gasLimit = (await this.baseProvider.estimateGas(tx)) * 13n / 10n;
      const sent = await this.x.withSender((w) => w.sendTransaction({ to: t.to, data: t.data, value: t.value, gasLimit }));
      const rc = await this.baseProvider.waitForTransaction(sent.hash, 1, 120_000);
      if (!rc || rc.status !== 1) throw new Error(`${t.step} ${sent.hash} ${rc ? "revertida" : "sin recibo"}`);
      hashes.push(sent.hash);
    }
    const out = Number.isFinite(qp.outUsd) ? qp.outUsd : usd;
    this.s.bridgeFeeUsd += Math.max(0, usd - out);
    await this.note(`fondeo ${leg}: $${usd} USDC de Base → ~$${out.toFixed(2)} vía Relay (comisión ${feePct?.toFixed?.(2) ?? "?"} %) · txs ${hashes.join(", ")}`);
    return out;
  }

  // ---------------------------------------------------------------- lecturas
  async read() {
    const r = this.run; if (!r?.vault) return null;
    const [vs, ppfs, loose, [b0, b1], [ts]] = await Promise.all([this.bal(r.vault), this.c(r.vault, "getPricePerFullShare").then((x) => x[0]), this.bal(r.clm), this.c(r.clm, "balances"), this.c(r.clm, "totalSupply")]);
    const { a0, a1 } = clmShare({ vaultShares: vs, ppfs, clmLoose: loose, bal0: b0, bal1: b1, supply: ts });
    const [usdc, eth] = r.usdcIs0 ? [a0, a1] : [a1, a0];
    const { px, funding } = await this.hl.mark(BH.COIN);
    const lpEth = Number(eth) / 1e18, lpUsdc = Number(usdc) / 1e6, lp = lpEth * px + lpUsdc;
    const [wU, wE] = await Promise.all([this.bal(BH.USDC), this.bal(BH.WETH)]);
    // lo que ya había en la wallet de Optimism y en Hyperliquid antes de abrir no es de esta estrategia
    const b = this.s.base ?? { opUsdc: 0, opWeth: 0, hl: 0 };
    const loose$ = Math.max(0, Number(wU) / 1e6 - b.opUsdc) + Math.max(0, Number(wE) / 1e18 - b.opWeth) * px;
    const h = await this.hl.state(BH.COIN);
    const tr = liveTransit(await this.store.get("livedep").catch(() => null)), hlOwn = h.account - b.hl - tr.usd;
    let inRange = null, openFrac = null;
    try { const [st] = await this.c(r.clm, "strategy"); const [[lo, hi], [p]] = await Promise.all([this.c(st, "range"), this.c(st, "price")]); inRange = p >= lo && p <= hi; openFrac = openIlFrac(Number(p), Number(lo), Number(hi)); } catch {}
    const ourSh = Number(vs * ppfs / 10n ** 18n + loose) / 1e18, ts$ = Number(ts) / 1e18;
    const [bU, bE] = r.usdcIs0 ? [b0, b1] : [b1, b0], vpsUsd = ts$ > 0 ? (Number(bE) / 1e18 * px + Number(bU) / 1e6) / ts$ : 0;
    const perSh = ts$ > 0 ? { eth: Number(bE) / 1e18 / ts$, usdc: Number(bU) / 1e6 / ts$ } : null;
    return { px, funding, lpEth, lpUsdc, lp, loose: loose$, h, inRange, openFrac, ourSh, vpsUsd, perSh, hlOwn, transit: tr, capital: lp + loose$ + hlOwn };
  }

  // ---------------------------------------------------------------- ciclo
  async tick() {
    if (this.busy || !this.live || process.env.BH === "0") return;
    this.busy = true;
    try {
      if (this.cfg.close && this.s.opened && !this.s.runs[`close:${this.cfg.close}`]?.done) return await this.closeAll(this.cfg.close);
      if (this.cfg.tag && !this.s.runs[this.cfg.tag]?.done && !this.s.closed) return await this.open(this.cfg.tag);
      if (this.s.opened && !this.s.closed) await this.monitor();
      if (this.s.opened && !this.s.closed && this.s.add && !this.s.add.done) await this.addStep();
    } catch (e) {
      const m = (e.shortMessage || e.message || String(e)).slice(0, 220);
      if (/network|timeout|ECONN|fetch failed|missing response|429|coalesce|capacity|exceeded|bad response/i.test(m)) this.useRpc(this.rpcIdx + 1);
      if (e.wait || e.retry) { if (Date.now() - (this.s.waitAt ?? 0) > 600_000) { this.s.waitAt = Date.now(); await this.note(m); } }
      else await this.note(`error · ${m}`);
    } finally { this.busy = false; await this.save().catch(() => {}); }
  }

  async open(tag) {
    const run = (this.s.runs[tag] ??= { step: "verificar", tries: 0 }), cfg = this.cfg;
    if (run.step === "verificar") {
      // direcciones de Uniswap v3 en Optimism (se usan para cotizar y para rutas de swap)
      const [rf] = await this.c(BH.NET.router, "factory"), [qf] = await this.c(BH.NET.quoter, "factory");
      if (rf.toLowerCase() !== BH.NET.uniFactory.toLowerCase() || qf.toLowerCase() !== BH.NET.uniFactory.toLowerCase()) throw new Error(`router/quoter de Optimism no son de la fábrica esperada (${rf}, ${qf})`);
      if (!(cfg.lpUsd > 0) || !(cfg.hlUsd > 0)) throw new Error("faltan BH_LP_USD y BH_HL_USD");
      run.step = "gas"; await this.note(`apertura ${tag}: $${cfg.lpUsd} al vault ${cfg.vaultId} + $${cfg.hlUsd} de margen en Hyperliquid (corto ${cfg.lev}x cruzado) · Uniswap v3 de Optimism verificado`);
    }
    if (run.step === "gas") {
      const eth = await this.provider.getBalance(this.me);
      if (eth < ethers.parseEther("0.0004")) await this.relay("gas", cfg.gasUsd); else await this.note(`gas en Optimism: ${ethers.formatEther(eth)} ETH, no hace falta fondear`);
      run.step = "op"; return;
    }
    if (run.step === "op") {
      run.opBefore = String(await this.bal(BH.USDC)); const wE = await this.bal(BH.WETH);
      this.s.base = { opUsdc: Number(run.opBefore) / 1e6, opWeth: Number(wE) / 1e18, hl: (await this.hl.state(BH.COIN)).account };
      run.opSent = await this.relay("op", cfg.lpUsd); run.step = "hl"; return; }
    if (run.step === "hl") { const h = await this.hl.state(BH.COIN); run.hlBefore = h.account; this.s.base.hl = h.account; run.hlSent = await this.relay("hl", cfg.hlUsd); run.step = "esperar"; run.waitSince = Date.now(); return; }
    if (run.step === "esperar") {
      const got = Number((await this.bal(BH.USDC)) - BigInt(run.opBefore)) / 1e6, h = await this.hl.state(BH.COIN);
      const hlGot = h.account - run.hlBefore;
      if (got < run.opSent * 0.97 || hlGot < run.hlSent * 0.9) {
        if (Date.now() - run.waitSince > 45 * 60_000) throw new Error(`los fondos no llegaron en 45 min (Optimism +$${got.toFixed(2)} de $${run.opSent.toFixed(2)}, Hyperliquid +$${hlGot.toFixed(2)} de $${run.hlSent.toFixed(2)})`);
        throw Object.assign(new Error(`esperando fondos: Optimism +$${got.toFixed(2)} de $${run.opSent.toFixed(2)} · Hyperliquid +$${hlGot.toFixed(2)} de $${run.hlSent.toFixed(2)}`), { wait: true });
      }
      run.opGot = Math.floor(got * 100) / 100; run.hlGot = hlGot; run.step = "depositar";
      await this.note(`fondos recibidos · Optimism $${run.opGot.toFixed(2)} USDC · Hyperliquid +$${hlGot.toFixed(2)} (cuenta $${h.account.toFixed(2)})`);
    }
    if (run.step === "depositar") {
      this.run ??= { txs: [] };
      // 2026-12-04: con depósito solo en USDC el CLM cobra su comisión (≈ 0.14 %) ENCIMA del monto ("transfer amount exceeds
      // balance" al ofrecer todo el saldo): se ofrece el 99.5 % y lo que sobre queda suelto en Optimism (cuenta en el capital).
      if (!run.feeFix && this.run.clmShares === undefined) { for (const k of ["usdcIn", "ethIn", "xIn", "usdcForClm", "ratio"]) delete this.run[k]; run.feeFix = 1; }
      this.dcaUsd = Math.floor(run.opGot * 0.995 * 100) / 100; // enterClm usa este monto del USDC de la wallet
      // 2026-12-04: el primer deposit al CLM se envió pero el RPC falló al confirmar ("could not coalesce error") y no quedó
      // registrado. Si el USDC ya no está y hay participaciones del CLM sueltas en la wallet, se salta al depósito en el vault.
      if (this.run.clmShares === undefined && this.run.vault) {
        const [loose, usdc] = await Promise.all([this.bal(this.run.clm), this.bal(BH.USDC)]);
        if (loose > 0n && usdc < ethers.parseUnits(String(this.dcaUsd), 6)) {
          Object.assign(this.run, { ethIn: "0", usdcIn: String(usdc), xIn: "0", usdcForClm: "0", clmShares: String(loose), used: ["0", "0"], cleanup: { passes: 0, added: "0", soldX: "0", leftStable: "0", leftX: "0", recovered: true } });
          await this.note(`el deposit al CLM ya se había hecho (no quedó registrado por una falla del RPC): ${ethers.formatUnits(loose, 18)} participaciones del CLM sueltas en la wallet → van al vault`);
        } else if (loose === 0n && usdc < ethers.parseUnits("1", 6)) throw new Error("el USDC no está en la wallet de Optimism ni hay participaciones del CLM sueltas: revisar a mano antes de seguir");
      }
      const { px } = await this.hl.mark(BH.COIN);
      await enterClm(this, { ethUsd: px });
      run.step = "corto"; await this.save();
    }
    if (run.step === "corto") {
      await this.hl.setLeverage(BH.COIN, cfg.lev).catch((e) => this.note(`apalancamiento ${cfg.lev}x no se pudo fijar (${(e.message || "").slice(0, 80)}); sigue con el de la cuenta`));
      const r = await this.read();
      const o = hedgeOrder(-r.lpEth, r.h.size, r.px, this.hl.szDec(BH.COIN), { minUsd: cfg.minOrderUsd });
      if (o.sz > 0) { const f = await this.hl.ioc(BH.COIN, o.isBuy, o.sz, { reduceOnly: o.reduceOnly }); this.s.rebalFeeUsd += f.sz * f.px * 0.00045; await this.note(`corto abierto: ${o.isBuy ? "compra" : "venta"} ${f.sz} ETH a $${f.px} ($${(f.sz * f.px).toFixed(2)}) · ETH del LP ${r.lpEth.toFixed(5)}`); }
      const r2 = await this.read();
      const dep = run.opGot + run.hlGot;
      this.s.opened = { at: Date.now(), tag, deposited: dep, lpUsd: run.opGot, hlUsd: run.hlGot, capital0: r2.capital, px0: r2.px };
      this.s.peakRes = 0; run.done = true; run.step = "hecho";
      await this.note(`ABIERTA · depositado $${dep.toFixed(2)} (vault $${run.opGot.toFixed(2)} + margen $${run.hlGot.toFixed(2)}) · capital $${r2.capital.toFixed(2)} · LP $${r2.lp.toFixed(2)} (${r2.lpEth.toFixed(5)} ETH + $${r2.lpUsdc.toFixed(2)}) · corto ${r2.h.size} ETH · ETH $${r2.px}`);
      this.lastLine = 0;
    }
  }

  async monitor() {
    const r = await this.read(); if (!r) return;
    const cfg = this.cfg, now = Date.now();
    const o = hedgeNeed(-r.lpEth, r.h.size, r.px, this.hl.szDec(BH.COIN), { pct: cfg.rebalPct, minUsd: cfg.minOrderUsd });
    if (o.sz > 0) {
      const f = await this.hl.ioc(BH.COIN, o.isBuy, o.sz, { reduceOnly: o.reduceOnly });
      this.s.rebal++; this.s.rebalUsd += f.sz * f.px; this.s.rebalFeeUsd += f.sz * f.px * 0.00045;
      await this.note(`reajuste del corto: ${o.isBuy ? "compra" : "venta"} ${f.sz} ETH a $${f.px} · ETH del LP ${r.lpEth.toFixed(5)} · corto antes ${r.h.size}`);
    }
    this.s.last = { t: now, capital: r.capital, lp: r.lp, lpEth: r.lpEth, short: r.h.size, px: r.px, acct: r.h.account, usage: r.h.usage, liqPx: r.h.liqPx, funding: r.h.funding, inRange: r.inRange };
    if (r.inRange === false) this.s.outSince ??= now; else this.s.outSince = null;
    // con un depósito en camino (salió de Base y aún no llega) el capital no lo cuenta: no hay línea ni avisos hasta que llegue
    if (this.s.add && !this.s.add.done && this.s.add.step === "esperar") return;
    // depósito a un live acreditándose en la cuenta de Hyperliquid del bot: no se sabe si ya cuenta; igual que arriba
    if (r.transit?.unsure) return;
    if (now - this.lastLine >= cfg.lineMin * 60_000) { this.lastLine = now; await this.diag(this.line(r)); }
    // avisos (reglas de salida del doc 68: avisan, no cierran)
    const o0 = this.s.opened, cb = capitalBase(o0.capital0 ?? o0.deposited, o0.at, this.s.adds ?? []), res = r.capital - cb.base;
    const d = drawdown(this.s.peakRes, res, cb.avg || cb.base); this.s.peakRes = d.peak;
    const warn = [];
    if (d.pct >= 3) warn.push(`resultado ${d.pct.toFixed(1)} % del capital debajo de su máximo (máximo ${d.peak >= 0 ? "+" : "−"}$${Math.abs(d.peak).toFixed(2)}, hoy ${res >= 0 ? "+" : "−"}$${Math.abs(res).toFixed(2)}; regla de salida: −3 %)`);
    if (r.h.liqPx && (r.h.liqPx - r.px) / r.px < 0.15) warn.push(`precio a ${(((r.h.liqPx - r.px) / r.px) * 100).toFixed(1)} % de la liquidación del corto ($${r.h.liqPx})`);
    if (r.h.usage > 0.6) warn.push(`margen usado ${(r.h.usage * 100).toFixed(0)} %`);
    if (this.s.outSince && now - this.s.outSince > 24 * 3600_000) warn.push("el CLM lleva más de 24 h fuera de rango");
    if (warn.length && now - (this.s.warnAt ?? 0) > 3600_000) { this.s.warnAt = now; await this.note(`AVISO · ${warn.join(" · ")}`); }
  }

  line(r) {
    const o = this.s.opened; if (!o || !r) return "lp-beefy-op: sin posición";
    // base = capital al quedar cubierta (Jose 2026-12-04 17:02: la pérdida del arranque, por la falla de RPC, no es de la estrategia)
    const base0 = o.capital0 ?? o.deposited, cb = capitalBase(base0, o.at, this.s.adds ?? []), base = cb.base;
    const p = perf(r.capital, base, o.at, Date.now(), cb.avg), net = r.lpEth + r.h.size;
    return `lp-beefy-op: vault ${this.cfg.vaultId} · LP $${r.lp.toFixed(2)} (${r.lpEth.toFixed(5)} ETH + $${r.lpUsdc.toFixed(2)} USDC) ${r.inRange === false ? "FUERA de rango" : r.inRange ? "en rango" : ""} · corto ${r.h.size} ETH · neto ETH ${net >= 0 ? "+" : ""}$${(net * r.px).toFixed(2)} · Hyperliquid $${r.hlOwn.toFixed(2)} margen usado ${(r.h.usage * 100).toFixed(0)} %${r.h.liqPx ? ` liq $${r.h.liqPx}` : ""} · funding cobrado $${r.h.funding.toFixed(3)} · reajustes ${this.s.rebal} (comisiones ≈ $${this.s.rebalFeeUsd.toFixed(3)}) · puentes $${this.s.bridgeFeeUsd.toFixed(2)} · suelto en Optimism $${r.loose.toFixed(2)} · capital $${r.capital.toFixed(2)} (base al abrir $${base0.toFixed(2)}${cb.n ? ` + depósitos $${cb.addUsd.toFixed(2)} en ${cb.n} = $${base.toFixed(2)}; capital promedio $${cb.avg.toFixed(2)}` : ""}; depositado $${o.deposited.toFixed(2)}, arranque ${(base0 - o.deposited) >= 0 ? "+" : "−"}$${Math.abs(base0 - o.deposited).toFixed(2)} fuera del resultado) · resultado ${p.res >= 0 ? "+" : "−"}$${Math.abs(p.res).toFixed(2)} (${p.pct.toFixed(2)} %) en ${(p.days * 24).toFixed(1)} h${p.perDay != null ? ` = ${p.perDay.toFixed(3)} %/día` : ""}${this.splitText(r, p.res)} · ETH $${r.px}`;
  }
  splitText(r, result) {
    try {
      if (!this.s.tranches?.length || r.ourSh == null || !(r.vpsUsd > 0) || r.openFrac == null) return " · separación: SIN DATO";
      const x = splitOp({ ourSh: r.ourSh, tranches: this.s.tranches, vpsUsd: r.vpsUsd, px: r.px, lpUsd: r.lp, openFrac: r.openFrac, result });
      const sg = (v) => `${v >= 0 ? "+" : "−"}$${Math.abs(v).toFixed(2)}`;
      return ` = comisiones ${sg(x.fees)} (recompensas que Beefy compuso) + precio ${sg(x.price)} · precio ${sg(x.price)} = pérdida impermanente ${sg(x.il)} (fija en re-centrados de Beefy ${sg(x.fixed)} + abierta ${sg(x.open)} estimada con su rango, se recupera si el precio regresa) + lo demás ${sg(x.rest)} (corto, funding, reajustes, puentes y desfase de cobertura)`;
    } catch { return " · separación: SIN DATO"; }
  }

  /** Depósito del día dirigido a la beefy-op (NLP_ADD_TO=beefy-op; lo llama lp-neutral2, que lleva el calendario y el fondeo).
   *  Manda el USDC de Base por Relay (vault y margen) y deja el resto al ciclo: esperar fondos → CLM y vault → reajuste del corto.
   *  { ok, usd } si salió de Base; { ok: false, why, fatal? } si no (fatal: la beefy-op no puede recibir y el depósito va a la espejo). */
  async depositFromWallet(usd) {
    if (!this.live || !this.s?.opened || this.s.closed) return { ok: false, why: "la beefy-op no tiene posición abierta", fatal: true };
    if (this.s.add && !this.s.add.done) return { ok: false, why: `el depósito ${this.s.add.n} a la beefy-op sigue en curso (${this.s.add.step})` };
    for (let i = 0; i < 30 && this.busy; i++) await sleep(2000);
    if (this.busy) return { ok: false, why: "la beefy-op está ocupada" };
    this.busy = true;
    try {
      const o = this.s.opened, total = Math.floor(usd * 100) / 100;
      if (!(total >= 10)) return { ok: false, why: `monto $${total.toFixed(2)} muy chico para los puentes` };
      const share = this.cfg.addHlPct != null && Number.isFinite(this.cfg.addHlPct) ? this.cfg.addHlPct / 100 : o.hlUsd / (o.lpUsd + o.hlUsd);
      let hl = Math.round(total * share * 100) / 100; if (hl < 6) hl = total >= 20 ? 6 : 0; // depósito mínimo de Hyperliquid: 5 USDC
      const op = +(total - hl).toFixed(2);
      const opBefore = String(await this.bal(BH.USDC)), hlBefore = (await this.hl.state(BH.COIN)).account, capBefore = this.s.last?.capital ?? null;
      const opOut = await this.relay("op", op); // si falla aquí no salió nada de Base
      let hlOut = 0, hlSent = 0, why = "";
      if (hl > 0) { try { hlOut = await this.relay("hl", hl); hlSent = hl; } catch (e) { why = (e.shortMessage || e.message || String(e)).slice(0, 120); } }
      const sent = +(op + hlSent).toFixed(2), n = (this.s.adds?.length ?? 0) + 1, t = Date.now();
      this.s.add = { n, t, usd: sent, op, hl: hlSent, opSent: opOut, hlSent: hlOut, opBefore, hlBefore, capBefore, step: "esperar" };
      (this.s.adds ??= []).push({ t, usd: sent });
      await this.save();
      await this.note(`depósito ${n}: $${sent.toFixed(2)} de Base → vault $${op.toFixed(2)}${hlSent ? ` + margen en Hyperliquid $${hlSent.toFixed(2)}` : ""}${why ? ` · el margen no se mandó (${why}); queda en Base` : ""} · espera los fondos y los mete al vault`);
      return { ok: true, usd: sent };
    } catch (e) { return { ok: false, why: (e.shortMessage || e.message || String(e)).slice(0, 160) }; }
    finally { this.busy = false; await this.save().catch(() => {}); }
  }

  /** Sigue el depósito en curso (un paso por vuelta; los errores de espera los maneja tick()). */
  async addStep() {
    const a = this.s.add, cfg = this.cfg;
    if (a.step === "esperar") {
      const got = Number((await this.bal(BH.USDC)) - BigInt(a.opBefore)) / 1e6, h = await this.hl.state(BH.COIN), hlGot = h.account - a.hlBefore;
      if (got < a.opSent * 0.97 || (a.hlSent > 0 && hlGot < a.hlSent * 0.9)) {
        const msg = `depósito ${a.n}: esperando fondos · Optimism +$${got.toFixed(2)} de $${a.opSent.toFixed(2)}${a.hlSent > 0 ? ` · Hyperliquid +$${hlGot.toFixed(2)} de $${a.hlSent.toFixed(2)}` : ""}`;
        if (Date.now() - a.t > 45 * 60_000 && !a.lateNoted) { a.lateNoted = true; await this.note(`AVISO · ${msg} (más de 45 min)`); }
        throw Object.assign(new Error(msg), { wait: true });
      }
      const run = {}; for (const [k, v] of Object.entries(this.run ?? {})) if (!ENTRY_KEYS.includes(k)) run[k] = v;
      run.txs = [];
      a.opGot = Math.floor(got * 100) / 100; a.hlGot = hlGot; a.run = run; a.step = "vault"; await this.save();
      await this.note(`depósito ${a.n}: fondos recibidos · Optimism $${a.opGot.toFixed(2)} USDC${a.hlSent > 0 ? ` · Hyperliquid +$${hlGot.toFixed(2)}` : ""}`);
    }
    if (a.step === "vault") {
      const main = this.run; this.run = a.run; this.inAdd = true;
      try { this.dcaUsd = Math.floor(a.opGot * 0.995 * 100) / 100; const { px } = await this.hl.mark(BH.COIN); await enterClm(this, { ethUsd: px }); }
      finally { this.run = main; this.inAdd = false; this.dcaUsd = undefined; }
      a.step = "corto"; await this.save();
    }
    if (a.step === "corto") {
      const r = await this.read();
      const o = hedgeOrder(-r.lpEth, r.h.size, r.px, this.hl.szDec(BH.COIN), { minUsd: cfg.minOrderUsd });
      if (o.sz > 0) {
        const f = await this.hl.ioc(BH.COIN, o.isBuy, o.sz, { reduceOnly: o.reduceOnly });
        this.s.rebal++; this.s.rebalUsd += f.sz * f.px; this.s.rebalFeeUsd += f.sz * f.px * 0.00045;
        await this.note(`reajuste del corto por el depósito ${a.n}: ${o.isBuy ? "compra" : "venta"} ${f.sz} ETH a $${f.px} · ETH del LP ${r.lpEth.toFixed(5)} · corto antes ${r.h.size}`);
      }
      const r2 = await this.read(), o0 = this.s.opened, cb = capitalBase(o0.capital0 ?? o0.deposited, o0.at, this.s.adds ?? []);
      if (a.run?.clmShares && r2.perSh) { const sh = Number(BigInt(a.run.clmShares)) / 1e18; (this.s.tranches ??= []).push({ t: a.t, sh, eth: sh * r2.perSh.eth, usdc: sh * r2.perSh.usdc, src: `depósito ${a.n}` }); }
      a.step = "hecho"; a.done = true; a.capAfter = r2.capital; this.lastLine = 0;
      await this.note(`depósito ${a.n} hecho: $${a.usd.toFixed(2)} · antes: capital $${a.capBefore != null ? a.capBefore.toFixed(2) : "?"} · después: capital $${r2.capital.toFixed(2)} · LP $${r2.lp.toFixed(2)} (${r2.lpEth.toFixed(5)} ETH + $${r2.lpUsdc.toFixed(2)}) · corto ${r2.h.size} ETH · depositado en total $${cb.base.toFixed(2)} (base al abrir $${(o0.capital0 ?? o0.deposited).toFixed(2)} + $${cb.addUsd.toFixed(2)} en ${cb.n})`);
      await this.save();
    }
  }

  async closeAll(tag) {
    const run = (this.s.runs[`close:${tag}`] ??= { tries: 0, step: "vault" });
    if (run.step === "vault") {
      this.run = { ...(this.run ?? {}), txs: this.run?.txs ?? [] }; delete this.run.clmOut; delete this.run.usdcOut; delete this.run.partial;
      this.keepStable = true;
      await exitClm(this, {});
      run.step = "corto"; await this.save();
    }
    if (run.step === "corto") {
      const h = await this.hl.state(BH.COIN);
      if (h.size !== 0) { const f = await this.hl.ioc(BH.COIN, h.size < 0, Math.abs(h.size), { reduceOnly: true }); await this.note(`corto cerrado: ${f.sz} ETH a $${f.px}`); }
      const b = this.s.base ?? { opUsdc: 0, hl: 0 };
      const r = { capital: Number(await this.bal(BH.USDC)) / 1e6 - b.opUsdc + (await this.hl.state(BH.COIN)).account - b.hl };
      run.done = true; run.step = "hecho"; this.s.closed = { at: Date.now(), tag, capital: r.capital };
      const p = perf(r.capital, this.s.opened.capital0 ?? this.s.opened.deposited, this.s.opened.at);
      await this.note(`CERRADA · USDC en Optimism + cuenta de Hyperliquid = $${r.capital.toFixed(2)} · depositado $${this.s.opened.deposited.toFixed(2)} · resultado ${p.res >= 0 ? "+" : "−"}$${Math.abs(p.res).toFixed(2)} en ${p.days.toFixed(2)} días · los fondos quedan en Optimism y Hyperliquid`);
    }
  }
  view() { return { ready: true, cfg: this.cfg, opened: this.s?.opened ?? null, closed: this.s?.closed ?? null, last: this.s?.last ?? null, rebal: this.s?.rebal ?? 0, runs: this.s?.runs, events: (this.s?.events ?? []).slice(0, 30) }; }
}
