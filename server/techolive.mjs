// LIVE de TECHO LENTO v2 en Hyperliquid (Jose 2026-12-09: "Inicia el live test de esta estrategia. No cierres el paper trading,
// vamos a usarlo para comparar"). Cuenta: wallet derivada de PRIVATE_KEY (server/tlwallet.mjs).
//
// v3 (Jose 2026-12-15: "definitivamente tenemos que arreglar esto… aplica todo"). Antes copiaba las señales del paper, que las
// publica ≈ 2 min 9 s después del cierre de la vela, y entraba a mercado una por una: 0.21 % peor que el paper en promedio
// (≈ $9 en 124 operaciones). Además pedía a Hyperliquid TODO su historial de fills y de funding cada 15 s y recibía
// "429 Too Many Requests" cada hora. Ahora:
//   A. Señal propia: velas de 15 min en tiempo real (WebSocket de Hyperliquid) y las MISMAS reglas del paper
//      (server/techosignal.mjs, validado: 199 operaciones, 15 abiertas y filtros idénticos al paper). Decide ~1 s después
//      del cierre de la vela.
//   B. Todas las entradas de una vela en UNA orden (batch), con el apalancamiento ya fijado al arrancar; TP y SL también juntos.
//   C. Menos consultas: fills y funding solo los nuevos (incrementales), funding cada hora, órdenes abiertas cada minuto,
//      reintento con espera ante un 429 (sin perder la vuelta).
//   E. Entrada con orden límite al precio de la señal (el cierre de la vela, el mismo que usa el paper): se llena a ese
//      precio o mejor; si en TL_LIMIT_S segundos no se llena, se cancela y la señal se omite (TL_ENTRY=market vuelve a IOC).
// v3.1 (Jose 2026-12-15: "sigue tratando de resolver el error"): con la v3 siguieron los bloqueos "429" (27 en la hora de
// las 22 UTC; llegan cada ~65 min, unos 5 min seguidos). Ahora la cuenta (posiciones, saldo, órdenes y precios) llega por
// WebSocket cada ~5 s y las vueltas ya no consultan por REST; los fills se piden cada minuto o cuando cambian las
// posiciones; órdenes y cancelaciones se reintentan ante un 429 (hasta ≈ 1 min); el cierre de vela usa la última lectura
// buena (< 2 min) si la nueva falla; y ya no se intenta cancelar un TP/SL que Hyperliquid ya cerró.
// El paper sigue corriendo para comparar (paper_pnl_usd en el RESUMEN).
// TP = compra límite reduce-only (GTC) al tp de la señal; SL = stop de mercado reduce-only al sl. Posición aislada a
// min(TL_LEV, máximo de la moneda). TL_STOP=1 cierra todo a mercado; TL_LIVE=0 deja de abrir (simula).

import { HttpTransport, InfoClient, ExchangeClient, WebSocketTransport, SubscriptionClient } from "@nktkas/hyperliquid";
import { formatPrice, formatSize } from "@nktkas/hyperliquid/utils";
import { setMaxListeners } from "node:events";
import { tlWallet } from "./tlwallet.mjs";
import { BAR, N, UNIVERSO, evalSignal, breadthAt, idxOf, stats } from "./techosignal.mjs";

setMaxListeners(500); // 74 suscripciones de velas en un solo WebSocket
const E = (k, d) => process.env[k] ?? d;
const CFG = {
  live: E("TL_LIVE", "0") === "1",
  stop: E("TL_STOP", "0") === "1",
  paper: E("TL_PAPER_URL", "https://paper-techo-lento-production.up.railway.app"),
  startMs: Number(E("TL_START_MS", "0")),
  usd: Number(E("TL_USD", "10")), // con TL_USD_PCT > 0 es el mínimo por operación (Hyperliquid pide $10)
  usdPct: Number(E("TL_USD_PCT", "0")), // Jose 2026-12-10: el monto por operación crece (y baja) en proporción al valor de la cuenta
  maxLev: Number(E("TL_LEV", "3")),
  slip: Number(E("TL_SLIP", "0.01")),
  entry: E("TL_ENTRY", "limit"), // "limit" (al precio de la señal, E) o "market" (IOC)
  limitS: Number(E("TL_LIMIT_S", "90")),
  everyS: Math.max(5, Number(E("TL_EVERY_S", "15"))),
  closeDelayMs: Number(E("TL_CLOSE_DELAY_MS", "1200")), // espera tras el cierre de la vela para recibir la última actualización
  // (se conservan para las pruebas viejas; el live ya no copia señales del paper)
  maxAgeMin: Number(E("TL_MAX_AGE_MIN", "12")),
  maxLateMin: Number(E("TL_MAX_LATE_MIN", "45")),
  maxTpUsed: Number(E("TL_MAX_TP_USED", "0.25")),
  // envío único de todo el saldo tras detenerlo (Jose 2026-12-17: "Pasa todo su capital a entrar a todas")
  sendTo: E("TL_SEND_TO", "").trim(),
  sendId: E("TL_SEND_ID", "").trim(),
  sendAfterMs: Number(E("TL_SEND_AFTER_MS", "0")),
};
const log = (m) => console.log(`${new Date().toISOString().replace("T", " ").slice(0, 19)} ${m}`);
const J = (o) => JSON.stringify(o);
const r6 = (x) => Math.round(x * 1e6) / 1e6;
const sleep = (ms) => new Promise((z) => setTimeout(z, ms));

/** Nocional por operación: TL_USD_PCT × valor de la cuenta, nunca menos de TL_USD (pura). */
export function opUsd(account, cfg = CFG) {
  return cfg.usdPct > 0 && account > 0 ? Math.max(cfg.usd, Math.floor(account * cfg.usdPct * 100) / 100) : cfg.usd;
}
/** (v2, ya sin uso en el live) ¿Se copiaba una señal tardía del paper? (pura) */
export function lateOk(ageMin, px, P, cfg = CFG) {
  if (ageMin <= cfg.maxAgeMin) return { ok: true };
  if (ageMin > cfg.maxLateMin) return { ok: false, why: `la señal del paper tiene ${ageMin.toFixed(0)} min (máximo ${cfg.maxLateMin})` };
  const e = Number(P.entrada), tp = Number(P.tp), used = e > tp ? (e - px) / (e - tp) : 1;
  if (used > cfg.maxTpUsed) return { ok: false, why: `señal tardía (${ageMin.toFixed(0)} min) y el precio ${px} ya recorrió ${(used * 100).toFixed(0)} % del camino al TP (máximo ${(cfg.maxTpUsed * 100).toFixed(0)} %)` };
  return { ok: true, late: true, used };
}
/** Valor de la cuenta, margen usado y margen libre (pura). Jose 2026-12-13: en cuenta unificada / portfolio margin el valor
 *  es el USDC spot total (ya trae el PnL abierto) y lo libre es total − retenido. */
export function tlAccount(ch, spotUsdc, mode) {
  const n = (x) => { const v = Number(x ?? 0); return Number.isFinite(v) ? v : 0; };
  const perp = n(ch?.marginSummary?.accountValue), used = n(ch?.marginSummary?.totalMarginUsed);
  const unified = !!spotUsdc && (mode === "unifiedAccount" || mode === "portfolioMargin" || (mode !== "disabled" && mode !== "default" && spotUsdc.hold > 0 && used > 0));
  if (unified) return { account: spotUsdc.total, used, free: Math.max(0, spotUsdc.total - spotUsdc.hold), unified: true };
  return { account: perp, used, free: n(ch?.withdrawable), unified: false };
}
/** Tamaño ≥ usd de nocional al precio tope (pura). */
export function sizeFor(usd, px, szDec, slip) {
  const q = 10 ** szDec, limitPx = px * (1 - slip);
  return Math.ceil((usd / limitPx) * q - 1e-9) / q;
}
/** Tamaño de un corto: ≥ usd de nocional a la entrada y ≥ $10.5 al TP (Hyperliquid pide $10 también al cerrar) (pura). */
export function shortSize(usd, entry, tp, szDec) {
  const q = 10 ** szDec;
  return Math.ceil(Math.max(usd / entry, 10.5 / tp) * q - 1e-9) / q;
}
/** Empareja los fills de una moneda en operaciones (cortos): abre con "Open Short", cierra con "Close Short" (pura). */
export function tradesFromFills(fills) {
  const by = {};
  for (const f of [...fills].sort((a, b) => a.time - b.time)) (by[f.coin] ??= []).push(f);
  const out = [];
  for (const [coin, fs] of Object.entries(by)) {
    let cur = null;
    for (const f of fs) {
      const sz = Number(f.sz), px = Number(f.px), fee = Number(f.fee), pnl = Number(f.closedPnl);
      if (String(f.dir).startsWith("Open")) {
        if (!cur) cur = { coin, entrada_t: f.time, sz: 0, val: 0, fees: 0, pnl: 0, cerr: 0, cval: 0, salida_t: null, motivos: [] };
        cur.sz += sz; cur.val += sz * px; cur.fees += fee;
      } else if (cur) {
        cur.cerr += sz; cur.cval += sz * px; cur.fees += fee; cur.pnl += pnl; cur.salida_t = f.time; if (f.liquidation) cur.liq = true;
        if (cur.cerr >= cur.sz - 1e-12) { out.push(cur); cur = null; }
      }
    }
    if (cur) out.push({ ...cur, abierta: true });
  }
  return out.sort((a, b) => a.entrada_t - b.entrada_t);
}
/** Clave única de un fill (para juntar las lecturas incrementales sin duplicar) (pura). */
export const fillKey = (f) => `${f.tid ?? ""}:${f.time}:${f.coin}:${f.oid}:${f.sz}:${f.px}`;
/** Inserta/actualiza una vela [t,o,h,l,c] en la lista ordenada y recorta a `keep` (pura salvo por mutar `c`). */
export function upsertCandle(c, x, keep = N + 40) {
  const n = c.length;
  if (!n || c[n - 1][0] < x[0]) c.push(x);
  else if (c[n - 1][0] === x[0]) c[n - 1] = x;
  else { const i = idxOf(c, x[0]); if (i >= 0) c[i] = x; else { c.push(x); c.sort((a, b) => a[0] - b[0]); } }
  if (c.length > keep) c.splice(0, c.length - keep);
  return c;
}
/** ¿Es un 429 (Hyperliquid limitando consultas)? */
export const is429 = (e) => /429|Too Many Requests/i.test(String(e?.message ?? e)) || e?.response?.status === 429;
/** Cancelar una orden que Hyperliquid ya cerró (se llenó o se canceló sola) no es un error (pura). */
export const benignCancel = (e) => /never placed, already canceled, or filled/i.test(String(e?.message ?? e));

export class Live {
  constructor() {
    this.w = tlWallet(); this.me = this.w.address;
    this.t = new HttpTransport({ timeout: 20_000 });
    this.info = new InfoClient({ transport: this.t });
    this.ex = new ExchangeClient({ transport: this.t, wallet: this.w });
    this.meta = null; this.notes = new Map(); this.lastSummary = 0; this.state = null;
    this.candles = {}; this.levSet = new Set(); this.levels = new Map(); this.pending = new Map();
    this.fills = new Map(); this.lastFillT = 0; this.funding = 0; this.lastFundT = 0; this.fundAt = 0;
    this.orders = new Map(); this.ordersAt = 0; this.paperAt = 0; this.paperSum = null;
    this.exec = { senales: 0, enviadas: 0, llenadas: 0, no_llenadas: 0, desliz: [], espera: [] };
    this.e429 = []; this.queue = Promise.resolve(); this.wsOk = false; this.lastBar = 0;
    // v3.1: estado de la cuenta por WebSocket (clearinghouseState, spotState, openOrders y allMids llegan solos cada ~5 s)
    this.wsu = null; this.lastAction = 0; this.lastSt = null; this.lastStAt = 0; this.fillsAt = 0; this.posSig = "";
    this.src = { ws: 0, rest: 0 }; this.restT = [];
  }
  once(key, msg) { if (this.notes.has(key)) return; this.notes.set(key, msg); log(msg); }
  /** Serializa las tareas (vuelta normal y cierre de vela) para que no se pisen. */
  run(fn) { const p = this.queue.then(fn, fn); this.queue = p.catch(() => {}); return p; }
  /** Consulta con reintento ante 429: espera 2, 4, 8 s (C). Con tries = 6 (órdenes) espera hasta ≈ 1 min. */
  async call(fn, tries = 4) {
    for (let k = 0; ; k++) {
      this.restT.push(Date.now());
      try { return await fn(); } catch (e) {
        if (!is429(e) || k >= tries - 1) throw e;
        this.e429.push(Date.now()); await sleep(2000 * 2 ** k);
      }
    }
  }
  /** Acción en Hyperliquid (órdenes, cancelaciones, apalancamiento) con reintento ante 429. Un 429 es un rechazo: no se
   *  ejecutó nada, así que reintentar no duplica órdenes. */
  async act(fn, tries = 6) {
    try { return await this.call(fn, tries); } finally { this.lastAction = Date.now(); }
  }

  async loadMeta() {
    const m = await this.call(() => this.info.meta());
    this.meta = new Map(m.universe.map((u, i) => [u.name, { id: i, szDec: u.szDecimals, maxLev: u.maxLeverage, delisted: !!u.isDelisted }]));
  }
  lev(coin) { return Math.min(CFG.maxLev, this.meta.get(coin)?.maxLev ?? CFG.maxLev); }
  coins() { return UNIVERSO.filter((c) => this.meta.get(c) && !this.meta.get(c).delisted); }

  /** Velas iniciales por REST (una moneda a la vez, espaciadas) y luego WebSocket (A). */
  async loadCandles(coins = this.coins(), gap = 1300) {
    for (const coin of coins) {
      try {
        const d = await this.call(() => this.info.candleSnapshot({ coin, interval: "15m", startTime: Date.now() - (N + 30) * BAR, endTime: Date.now() + BAR }));
        const c = this.candles[coin] ??= [];
        for (const x of d ?? []) upsertCandle(c, [Number(x.t), Number(x.o), Number(x.h), Number(x.l), Number(x.c)]);
      } catch (e) { log(`LIVE ERROR velas ${coin}: ${(e.message || String(e)).slice(0, 120)}`); }
      await sleep(gap);
    }
  }
  async startWs() {
    this.wst = new WebSocketTransport();
    this.sub = new SubscriptionClient({ transport: this.wst });
    for (const coin of this.coins()) {
      await this.sub.candle({ coin, interval: "15m" }, (x) => {
        upsertCandle(this.candles[coin] ??= [], [Number(x.t), Number(x.o), Number(x.h), Number(x.l), Number(x.c)]);
        this.wsAt = Date.now();
      });
    }
    this.wsOk = true;
    log(`LIVE velas en tiempo real: ${this.coins().length} monedas por WebSocket`);
  }
  /** v3.1: la cuenta por WebSocket. Las vueltas de 15 s y el cierre de vela ya no consultan por REST (salvo que el
   *  WebSocket deje de llegar): así un bloqueo "429" de Hyperliquid ya no tumba la lectura ni el cierre de vela. */
  async startUserWs() {
    const S = { ch: null, chAt: 0, spot: null, spotAt: 0, oo: null, ooAt: 0, mids: null, midsAt: 0 };
    await this.sub.clearinghouseState({ user: this.me }, (d) => { S.ch = d.clearinghouseState; S.chAt = Date.now(); });
    await this.sub.spotState({ user: this.me }, (d) => { S.spot = d.spotState; S.spotAt = Date.now(); });
    await this.sub.openOrders({ user: this.me }, (d) => { S.oo = d.orders; S.ooAt = Date.now(); });
    await this.sub.allMids((d) => { S.mids = d.mids; S.midsAt = Date.now(); });
    this.wsu = S;
    log("LIVE cuenta en tiempo real: posiciones, saldo, órdenes y precios por WebSocket");
  }
  /** Fija margen aislado y apalancamiento una vez por moneda (B: ya no en cada entrada). */
  async setLev(coin) {
    if (this.levSet.has(coin) || !CFG.live) return;
    await this.act(() => this.ex.updateLeverage({ asset: this.meta.get(coin).id, isCross: false, leverage: this.lev(coin) }), 4);
    this.levSet.add(coin);
  }
  async presetLev() {
    for (const coin of this.coins()) { try { await this.setLev(coin); } catch (e) { this.once(`lev:${coin}`, `LIVE ERROR apalancamiento ${coin}: ${(e.message || String(e)).slice(0, 120)}`); } await sleep(400); }
  }

  /** Modo de cuenta; caché 10 min. */
  async mode() {
    if (this._mode && Date.now() - this._mode.at < 600_000) return this._mode.v;
    let v = null;
    try { const j = await this.call(() => this.info.userAbstraction({ user: this.me })); v = typeof j === "string" ? j : null; } catch { v = null; }
    if (v !== null) this._mode = { v, at: Date.now() };
    return v ?? this._mode?.v ?? null;
  }
  /** Estado de la cuenta (C: las órdenes abiertas solo cada minuto o si se pide). */
  async read(withOrders = false) {
    const W = this.wsu, now = Date.now(), fresh = (at, ms) => at > 0 && now - at < ms;
    const wsAcct = W && fresh(W.chAt, 30_000) && fresh(W.spotAt, 30_000);
    const [ch, mids, spot, mode] = await Promise.all([
      wsAcct ? W.ch : this.call(() => this.info.clearinghouseState({ user: this.me })),
      W && fresh(W.midsAt, 60_000) ? W.mids : this.call(() => this.info.allMids()),
      wsAcct ? W.spot : this.call(() => this.info.spotClearinghouseState({ user: this.me })).catch(() => null),
      this.mode(),
    ]);
    this.src[wsAcct ? "ws" : "rest"]++;
    // Órdenes: las del WebSocket si llegaron después de la última acción (para no ver una lista vieja tras enviar órdenes);
    // si no, por REST cuando se piden o cada minuto.
    let oo = null;
    if (W && fresh(W.ooAt, 30_000) && W.ooAt > this.lastAction + 1000) { oo = W.oo; this.ordersAt = W.ooAt; }
    else if (withOrders || now - this.ordersAt > 60_000) { oo = await this.call(() => this.info.frontendOpenOrders({ user: this.me })); this.ordersAt = Date.now(); }
    if (oo) { this.orders = new Map(); for (const o of oo) (this.orders.get(o.coin) ?? this.orders.set(o.coin, []).get(o.coin)).push(o); }
    const pos = new Map();
    for (const a of ch.assetPositions) { const p = a.position; if (Number(p.szi) !== 0) pos.set(p.coin, { szi: Number(p.szi), entry: Number(p.entryPx), upnl: Number(p.unrealizedPnl), margin: Number(p.marginUsed), liq: p.liquidationPx ? Number(p.liquidationPx) : null, funding: -Number(p.cumFunding?.sinceOpen ?? 0) }); }
    const usdc = (spot?.balances ?? []).find((b) => b.coin === "USDC");
    const spotUsdc = usdc ? { total: Number(usdc.total), hold: Number(usdc.hold) } : null;
    const st = { pos, orders: this.orders, mids, mode, posAt: wsAcct ? W.chAt : Date.now(), ordersAt: this.ordersAt, ...tlAccount(ch, spotUsdc, mode) };
    this.lastSt = st; this.lastStAt = Date.now();
    return st;
  }
  /** Fills nuevos (C: incremental; la primera vez desde TL_START_MS). */
  async newFills(sig = null) {
    // v3.1: solo cada minuto o cuando cambian las posiciones (abrió, cerró o cambió de tamaño); antes, en cada vuelta de 15 s.
    if (this.fillsAt && Date.now() - this.fillsAt < 60_000 && (sig === null || sig === this.posSig)) return [...this.fills.values()];
    const start = this.lastFillT ? this.lastFillT - 60_000 : CFG.startMs;
    const d = (await this.call(() => this.info.userFillsByTime({ user: this.me, startTime: start, aggregateByTime: true }))) ?? [];
    for (const f of d) { this.fills.set(fillKey(f), f); if (f.time > this.lastFillT) this.lastFillT = f.time; }
    this.fillsAt = Date.now(); if (sig !== null) this.posSig = sig;
    return [...this.fills.values()];
  }
  /** Funding cobrado/pagado (C: incremental, una vez por hora). */
  async updFunding() {
    if (Date.now() - this.fundAt < 3600_000 && this.fundAt) return;
    try {
      // Hyperliquid devuelve como máximo 500 registros por consulta: se pagina (la v2 pedía todo cada 15 s y se quedaba en los
      // primeros 500, así que su funding_usd dejó de moverse el 12 dic).
      for (let k = 0; k < 20; k++) {
        const d = await this.call(() => this.info.userFunding({ user: this.me, startTime: this.lastFundT ? this.lastFundT + 1 : CFG.startMs }));
        for (const x of d ?? []) { const z = x.delta ?? x; this.funding += Number(z.usdc); if (x.time > this.lastFundT) this.lastFundT = x.time; }
        if (!d || d.length < 500) break;
        await sleep(1500);
      }
      this.fundAt = Date.now();
    } catch (e) { if (!is429(e)) log(`LIVE ERROR funding: ${(e.message || String(e)).slice(0, 120)}`); }
  }
  async paperSummary() {
    if (Date.now() - this.paperAt < 600_000) return this.paperSum;
    this.paperAt = Date.now();
    try {
      const r = await fetch(`${CFG.paper}/summary.json?t=${Date.now()}`, { headers: { "cache-control": "no-cache" }, signal: AbortSignal.timeout(15_000) });
      if (r.ok) { const j = await r.json(); this.paperSum = { pnl_usd: j.pnl_usd ?? null, operaciones: j.operaciones ?? null }; this.paperErr = null; }
      else this.paperErr = `paper ${r.status}`;
    } catch (e) { this.paperErr = e.message; }
    return this.paperSum;
  }

  orderWire(coin, isBuy, sz, px, { tif = "Ioc", reduceOnly = false, trigger = null } = {}) {
    const m = this.meta.get(coin);
    return { a: m.id, b: isBuy, p: formatPrice(String(px), m.szDec), s: formatSize(String(sz), m.szDec), r: reduceOnly, t: trigger ? { trigger: { isMarket: true, triggerPx: formatPrice(String(trigger.px), m.szDec), tpsl: trigger.tpsl } } : { limit: { tif } } };
  }
  /** Envía varias órdenes en UNA acción (B). Devuelve los statuses en el mismo orden. */
  async batch(wires) {
    if (!wires.length) return [];
    const r = await this.act(() => this.ex.order({ orders: wires, grouping: "na" }));
    return r.response.data.statuses;
  }
  /** TP y SL de varias posiciones a la vez; si el tamaño de las órdenes no cuadra con la posición, las rehace. */
  async protectAll(list) {
    const wires = [], cancels = [];
    for (const { coin, sz, tp, sl } of list) {
      const have = (this.orders.get(coin) ?? []).filter((o) => o.reduceOnly && o.side === "B");
      const tpO = have.filter((o) => !o.isTrigger), slO = have.filter((o) => o.isTrigger);
      const ok = (os) => os.length && Math.abs(os.reduce((a, o) => a + Number(o.sz), 0) - sz) < 1e-9 * Math.max(1, sz) + 10 ** -(this.meta.get(coin).szDec + 1);
      if (!ok(slO)) { for (const o of slO) cancels.push({ a: this.meta.get(coin).id, o: o.oid }); wires.push(this.orderWire(coin, true, sz, sl * 1.05, { reduceOnly: true, trigger: { px: sl, tpsl: "sl" } })); }
      if (!ok(tpO)) { for (const o of tpO) cancels.push({ a: this.meta.get(coin).id, o: o.oid }); wires.push(this.orderWire(coin, true, sz, tp, { tif: "Gtc", reduceOnly: true })); }
    }
    if (!CFG.live) return 0;
    if (cancels.length) await this.act(() => this.ex.cancel({ cancels })).catch((e) => log(`LIVE ERROR cancelar TP/SL: ${(e.message || String(e)).slice(0, 160)}`));
    if (wires.length) {
      const st = await this.batch(wires);
      st.forEach((s, i) => { if (s?.error) log(`LIVE ERROR TP/SL ${[...this.meta].find(([, v]) => v.id === wires[i].a)?.[0]}: ${s.error}`); });
      this.ordersAt = 0; // vuelve a leer las órdenes en la próxima vuelta
    }
    return wires.length;
  }
  async flatten(coin, szi, mids, why) {
    if (CFG.live) {
      const px = Number(mids[coin]);
      const [s] = await this.batch([this.orderWire(coin, szi < 0, Math.abs(szi), szi < 0 ? px * (1 + CFG.slip * 2) : px * (1 - CFG.slip * 2), { reduceOnly: true })]);
      if (s?.error) throw new Error(s.error);
    }
    log(`LIVE CIERRA A MERCADO ${coin} (${why})${CFG.live ? "" : " [simulado: TL_LIVE no es 1]"}`);
  }
  /** Niveles TP/SL de una posición que ya existía (tras un reinicio): se recalculan con la vela de su señal. */
  levelsFor(coin, entryT, entryPx) {
    const c = this.candles[coin]; if (!c) return null;
    const t = Math.floor(entryT / BAR) * BAR - BAR, i = idxOf(c, t);
    if (i < N - 1) return null;
    const { m, s } = stats(c, i), cl = c[i][4];
    return { tp: cl + 1.25 * (m - cl), sl: entryPx + 4 * s };
  }

  /** Cierre de vela (A + B + E): calcula las señales de la vela recién cerrada y entra en un solo envío. */
  async onBarClose(T) {
    const t0 = T - BAR; if (t0 <= this.lastBar) return; this.lastBar = t0;
    if (CFG.stop || !this.meta) return;
    const coins = this.coins();
    const missing = coins.filter((c) => idxOf(this.candles[c] ?? [], t0) < 0 && (this.candles[c]?.length ?? 0) > 0 && this.candles[c].at(-1)[0] < t0);
    const br = breadthAt(Object.fromEntries(coins.map((c) => [c, this.candles[c] ?? []])), t0);
    // v3.1: si la lectura falla (p. ej. un bloqueo 429 largo), usa la última lectura buena de menos de 2 min en lugar de
    // perder la vela (antes la vela se perdía con un "LIVE ERROR cierre de vela").
    let st;
    try { st = await this.read(true); } catch (e) {
      if (!this.lastSt || Date.now() - this.lastStAt > 120_000) throw e;
      st = this.lastSt; log(`LIVE cierre de vela con la lectura de hace ${Math.round((Date.now() - this.lastStAt) / 1000)} s (${(e.message || String(e)).slice(0, 80)})`);
    }
    const sigs = [], skips = {};
    for (const coin of coins) {
      const c = this.candles[coin] ?? [], i = idxOf(c, t0);
      if (i < 0) continue;
      const e = Number(st.mids[coin]) || c[i][4];
      const r = evalSignal(c, i, e, this.lev(coin), br);
      if (!r) continue;
      if (r.skip) { skips[r.skip] = (skips[r.skip] ?? 0) + 1; continue; }
      if (st.pos.has(coin) || this.pending.has(coin)) { skips.ya_abierta = (skips.ya_abierta ?? 0) + 1; continue; }
      sigs.push({ coin, ...r, cierre: c[i][4] });
    }
    this.exec.senales += sigs.length;
    if (sigs.length || Object.keys(skips).length) log(`LIVE SENALES vela ${new Date(t0).toISOString().slice(11, 16)} UTC: ${sigs.map((s) => s.coin).join(",") || "ninguna"} · filtradas ${J(skips)} · amplitud ${br.tot ? ((100 * br.above) / br.tot).toFixed(1) : "?"} % (${br.tot} monedas)${missing.length ? ` · sin vela: ${missing.join(",")}` : ""}`);
    if (!sigs.length) return;
    let free = st.free; const usd = opUsd(st.account), plan = [];
    for (const s of sigs) {
      const m = this.meta.get(s.coin), lev = this.lev(s.coin);
      const px = CFG.entry === "limit" ? s.cierre : Number(st.mids[s.coin]) * (1 - CFG.slip);
      if (CFG.entry === "limit" && Number(st.mids[s.coin]) <= s.tp) { log(`LIVE OMITE ${s.coin}: el precio ya está en el TP`); continue; }
      const sz = shortSize(usd, s.cierre, s.tp, m.szDec), need = (sz * s.cierre) / lev;
      if (free < need * 1.02 + 0.5) { log(`LIVE OMITE ${s.coin}: sin margen (libre $${free.toFixed(2)}, hace falta $${need.toFixed(2)})`); continue; }
      free -= need; plan.push({ ...s, sz, px, lev });
    }
    if (!plan.length) return;
    if (!CFG.live) { for (const p of plan) log(`LIVE (simulado) ENTRARÍA ${p.coin} corto ${p.sz} a ${r6(p.px)} · TP ${r6(p.tp)} SL ${r6(p.sl)} · ${p.lev}x aislado`); return; }
    for (const p of plan) { try { await this.setLev(p.coin); } catch (e) { log(`LIVE ERROR apalancamiento ${p.coin}: ${(e.message || String(e)).slice(0, 120)}`); } }
    const wires = plan.map((p) => this.orderWire(p.coin, false, p.sz, p.px, { tif: CFG.entry === "limit" ? "Gtc" : "Ioc" }));
    const sent = Date.now(); let statuses;
    try { statuses = await this.batch(wires); } catch (e) { log(`LIVE ERROR entradas: ${(e.message || String(e)).slice(0, 200)}`); return; }
    this.exec.enviadas += plan.length;
    const filled = [];
    plan.forEach((p, k) => {
      const s = statuses[k];
      this.levels.set(p.coin, { tp: p.tp, sl: p.sl, senal_t: p.senal_t, cierre: p.cierre });
      if (s?.error) { log(`LIVE ERROR entrada ${p.coin}: ${s.error}`); return; }
      if (s?.filled) filled.push({ p, sz: Number(s.filled.totalSz), px: Number(s.filled.avgPx), t: sent });
      if (s?.resting || (s?.filled && Number(s.filled.totalSz) < p.sz - 1e-12)) this.pending.set(p.coin, { oid: s.resting?.oid ?? s.filled?.oid, p, until: sent + CFG.limitS * 1000, sent });
      else if (s?.filled) this.logEntry(p, Number(s.filled.totalSz), Number(s.filled.avgPx), sent);
    });
    if (filled.length) await this.protectAll(filled.map((f) => ({ coin: f.p.coin, sz: f.sz, tp: f.p.tp, sl: f.p.sl }))).catch((e) => log(`LIVE ERROR TP/SL: ${e.message}`));
  }
  logEntry(p, sz, px, t) {
    const desliz = r6((p.cierre / px - 1) * 100); // + = peor que el precio de la señal (corto), − = mejor
    this.exec.llenadas++; this.exec.desliz.push(desliz); this.exec.espera.push((t - p.senal_t) / 1000);
    log(`LIVE ENTRADA ${p.coin} ${J({ senal_t: p.senal_t, precio_senal: r6(p.cierre), entrada_live: px, desliz_pct: desliz, sz, nocional: r6(sz * px), tp: r6(p.tp), sl: r6(p.sl), lev: p.lev, retraso_s: Math.round((t - p.senal_t) / 1000), modo: CFG.entry })}`);
  }
  /** Entradas límite que siguen esperando (E): protege lo llenado y cancela al vencer. */
  async checkPending(st) {
    for (const [coin, q] of this.pending) {
      const p = st.pos.get(coin), filledSz = p ? Math.abs(p.szi) : 0;
      const resting = (st.orders.get(coin) ?? []).some((o) => o.oid === q.oid);
      if (!resting || Date.now() >= q.until) {
        if (resting && CFG.live) await this.act(() => this.ex.cancel({ cancels: [{ a: this.meta.get(coin).id, o: q.oid }] })).catch((e) => log(`LIVE ERROR cancelar entrada ${coin}: ${(e.message || String(e)).slice(0, 120)}`));
        this.pending.delete(coin);
        if (filledSz > 0) this.logEntry(q.p, filledSz, p.entry, this.lastFillT || Date.now());
        else { this.exec.no_llenadas++; log(`LIVE OMITE ${coin}: la orden límite a ${r6(q.p.cierre)} no se llenó en ${CFG.limitS} s (el precio se fue hacia el TP)`); }
      }
    }
  }

  /** Envío único de todo el saldo a otra cuenta (Jose 2026-12-17: "Deten techo lento… Pasa todo su capital a entrar a todas").
   *  Solo con TL_STOP=1, sin posiciones ni órdenes abiertas. Nunca dos veces: antes de enviar busca en el ledger un envío a
   *  TL_SEND_TO posterior a TL_SEND_AFTER_MS; tras un intento espera 10 min a que el ledger lo muestre antes de reintentar. */
  async sendOut(st) {
    const to = CFG.sendTo, id = CFG.sendId;
    if (!to || !id || this.sendDone) return;
    if (!/^0x[0-9a-fA-F]{40}$/.test(to) || to.toLowerCase() === this.me.toLowerCase()) { this.once(`envbad:${id}`, `LIVE ERROR ENVIO ${id}: destino inválido ${to}`); return; }
    if (st.orders.size) { this.once(`envord:${id}`, `LIVE ENVIO ${id} esperando: quedan órdenes abiertas`); return; }
    const ups = (await this.call(() => this.info.userNonFundingLedgerUpdates({ user: this.me, startTime: CFG.sendAfterMs || Date.now() - 86400_000 }))) ?? [];
    const hit = ups.find((u) => { const d = u?.delta ?? {}; return ["send", "usdSend", "spotTransfer"].includes(d.type) && String(d.user ?? "").toLowerCase() === this.me.toLowerCase() && String(d.destination ?? "").toLowerCase() === to.toLowerCase(); });
    if (hit) { this.sendDone = true; log(`LIVE ENVIO HECHO ${id}: $${Number(hit.delta.amount ?? hit.delta.usdc ?? hit.delta.usdcValue ?? 0).toFixed(2)} a ${to} (confirmado en el ledger, tx ${hit.hash})`); return; }
    if (this.sendTry && Date.now() - this.sendTry < 600_000) return;
    const amt = Math.floor(st.account * 100) / 100;
    if (!(amt >= 1)) { this.once(`envlow:${id}`, `LIVE ENVIO ${id}: saldo insuficiente ($${st.account})`); return; }
    const uni = (m) => m === "unifiedAccount" || m === "portfolioMargin";
    let dmode = null; try { const j = await this.call(() => this.info.userAbstraction({ user: to })); dmode = typeof j === "string" ? j : null; } catch { dmode = null; }
    this.sendTry = Date.now(); this.lastAction = Date.now();
    let how;
    if (uni(st.mode)) {
      if (!this.usdcTok) { const sm = await this.call(() => this.info.spotMeta()); const u = sm.tokens.find((x) => x.name === "USDC"); if (!u) throw new Error("spotMeta sin USDC"); this.usdcTok = `${u.name}:${u.tokenId}`; }
      how = `sendAsset spot→${uni(dmode) ? "spot" : "perp"}`;
      await this.act(() => this.ex.sendAsset({ destination: to, sourceDex: "spot", destinationDex: uni(dmode) ? "spot" : "", token: this.usdcTok, amount: amt.toFixed(2) }));
    } else {
      how = "usdSend";
      await this.act(() => this.ex.usdSend({ destination: to, amount: amt.toFixed(2) }));
    }
    this.sendDone = true;
    log(`LIVE ENVIO HECHO ${id}: $${amt.toFixed(2)} a ${to} (${how}; destino ${dmode})`);
  }

  /** Vuelta normal (cada TL_EVERY_S): TP/SL presentes, órdenes huérfanas, entradas pendientes, resumen. */
  async tick() {
    if (!this.meta) await this.loadMeta();
    const st = await this.read();
    const sig = [...st.pos].map(([c, p]) => `${c}:${p.szi}`).sort().join(",");
    const trades = tradesFromFills(await this.newFills(sig));
    if (CFG.stop) { for (const [coin, p] of st.pos) { await this.act(() => this.ex.cancel({ cancels: (st.orders.get(coin) ?? []).map((o) => ({ a: this.meta.get(coin).id, o: o.oid })) })).catch(() => {}); await this.flatten(coin, p.szi, st.mids, "TL_STOP"); } }
    if (CFG.stop && st.pos.size === 0) await this.sendOut(st).catch((e) => log(`LIVE ERROR ENVIO ${CFG.sendId}: ${(e.message || String(e)).slice(0, 200)}`));
    if (this.pending.size) await this.checkPending(await this.read(true));
    if (!CFG.stop && CFG.live) {
      const prot = [];
      for (const [coin, p] of st.pos) {
        let lv = this.levels.get(coin);
        if (!lv) { const lt = trades.find((x) => x.coin === coin && x.abierta); lv = lt ? this.levelsFor(coin, lt.entrada_t, lt.val / lt.sz) : null; if (lv) this.levels.set(coin, lv); }
        if (!lv) { this.once(`nolv:${coin}`, `LIVE ${coin}: sin niveles para TP/SL (sus órdenes en Hyperliquid se conservan)`); continue; }
        prot.push({ coin, sz: Math.abs(p.szi), tp: lv.tp, sl: lv.sl });
      }
      const n = await this.protectAll(prot).catch((e) => { log(`LIVE ERROR TP/SL: ${e.message}`); return 0; });
      if (n) log(`LIVE repuse ${n} órdenes de TP/SL`);
      // Órdenes sin posición: solo con órdenes y posiciones de la misma lectura (≤ 10 s entre sí y después de la última
      // acción). Antes se cruzaban posiciones nuevas con una lista de órdenes de hasta 1 min y se intentaba cancelar un
      // TP/SL que Hyperliquid ya había cerrado ("LIVE ERROR cancelar … Order was never placed, already canceled, or filled").
      const sameRead = Math.abs(st.ordersAt - st.posAt) < 10_000 && st.ordersAt > this.lastAction && st.posAt > this.lastAction;
      for (const [coin, os] of sameRead ? st.orders : []) {
        if (this.pending.has(coin)) continue;
        if (st.pos.has(coin)) {
          // entrada límite que quedó viva sin seguimiento (p. ej. tras un reinicio): se cancela al pasar TL_LIMIT_S
          const stale = os.filter((o) => !o.reduceOnly && Date.now() - Number(o.timestamp ?? 0) > CFG.limitS * 1000);
          if (stale.length) { await this.act(() => this.ex.cancel({ cancels: stale.map((o) => ({ a: this.meta.get(coin).id, o: o.oid })) })).then(() => log(`LIVE ${coin}: cancelé ${stale.length} entrada(s) límite vencida(s)`)).catch(() => {}); this.ordersAt = 0; }
          continue;
        }
        await this.act(() => this.ex.cancel({ cancels: os.map((o) => ({ a: this.meta.get(coin).id, o: o.oid })) })).then(() => log(`LIVE ${coin}: cancelé ${os.length} órdenes sin posición`)).catch((e) => { if (!benignCancel(e)) log(`LIVE ERROR cancelar ${coin}: ${(e.message || String(e)).slice(0, 120)}`); });
        this.ordersAt = 0;
      }
    }
    await this.updFunding();
    this.state = await this.summarize(st, trades, await this.paperSummary());
  }

  async summarize(st, trades, pp) {
    const done = trades.filter((t) => !t.abierta);
    this.logged ??= new Set(this.loggedInit ? [] : done.map((t) => `${t.coin}:${t.entrada_t}`)); this.loggedInit = true;
    const rows = done.map((t) => {
      const ent = t.val / t.sz, sal = t.cval / t.cerr;
      const net = t.pnl - t.fees, margin = (t.sz * ent) / this.lev(t.coin);
      const motivo = t.liq ? "liquidacion" : sal > ent ? "sl" : "tp";
      return { moneda: t.coin, entrada_t: t.entrada_t, salida_t: t.salida_t, entrada: r6(ent), salida: r6(sal), sz: t.sz, motivo, comisiones_usd: r6(t.fees), pnl_usd: r6(net), neto_pct: r6((net / margin) * 100), funding_usd: 0 };
    });
    for (const r of rows) { const k = `${r.moneda}:${r.entrada_t}`; if (!this.logged.has(k)) { this.logged.add(k); log(`LIVE CIERRE ${r.moneda} ${r.motivo} TRADE ${J(r)}`); } }
    const pnl = rows.reduce((a, r) => a + r.pnl_usd, 0) + this.funding;
    const wins = rows.filter((r) => r.pnl_usd > 0).length;
    let upnl = 0; for (const p of st.pos.values()) upnl += p.upnl;
    this.maxOpen = Math.max(this.maxOpen ?? 0, st.pos.size); this.maxUsed = Math.max(this.maxUsed ?? 0, st.used);
    this.e429 = this.e429.filter((x) => Date.now() - x < 3600_000); this.restT = this.restT.filter((x) => Date.now() - x < 3600_000);
    const avg = (a) => (a.length ? r6(a.reduce((x, y) => x + y, 0) / a.length) : null);
    const s = {
      estrategia: `LIVE TECHO LENTO v3.1 (señal propia al cierre de la vela de 15 min, mismas reglas que el paper; entrada ${CFG.entry === "limit" ? `límite al precio de la señal (${CFG.limitS} s)` : "a mercado"}; margen aislado, ${CFG.usdPct > 0 ? `${r6(CFG.usdPct * 100)} % de la cuenta por operación (mín. $${CFG.usd})` : `$${CFG.usd} por operación`})`,
      usd_por_operacion: r6(opUsd(st.account)), live: CFG.live, stop: CFG.stop, wallet: this.me,
      inicio: CFG.startMs, ahora: Date.now(), operaciones: rows.length, aciertos_pct: rows.length ? r6((wins / rows.length) * 100) : 0,
      neto_promedio_pct: rows.length ? r6(rows.reduce((a, r) => a + r.neto_pct, 0) / rows.length) : 0, pnl_usd: r6(pnl), funding_usd: r6(this.funding),
      liquidaciones: rows.filter((r) => r.motivo === "liquidacion").length, abiertas: st.pos.size, max_abiertas: this.maxOpen, margen_usado_usd: r6(st.used), margen_max_usd: r6(this.maxUsed),
      no_realizado_usd: r6(upnl), cuenta_usd: r6(st.account), libre_usd: r6(st.free), modo_cuenta: st.mode ?? null, paper_ok: !this.paperErr, paper_error: this.paperErr ?? null,
      paper_pnl_usd: pp?.pnl_usd ?? null, paper_operaciones: pp?.operaciones ?? null,
      senal: "propia", velas_ws: this.wsOk, ejecucion: { senales: this.exec.senales, enviadas: this.exec.enviadas, llenadas: this.exec.llenadas, no_llenadas: this.exec.no_llenadas, desliz_prom_pct: avg(this.exec.desliz), retraso_prom_s: avg(this.exec.espera), pendientes: this.pending.size, desde: this.started },
      errores_429_hora: this.e429.length,
      cuenta_por_ws: !!(this.wsu && Date.now() - this.wsu.chAt < 30_000), lecturas: { ...this.src }, consultas_rest_hora: this.restT.length,
      posiciones: Object.fromEntries([...st.pos].map(([c, p]) => [c, { ...p, ...(this.levels.get(c) ?? {}), ordenes: (st.orders.get(c) ?? []).map((o) => `${o.isTrigger ? "SL" : o.reduceOnly ? "TP" : "ENTRADA"} ${o.triggerPx && o.isTrigger ? o.triggerPx : o.limitPx}`) }])),
      trades: rows,
    };
    if (Date.now() - this.lastSummary > 3600_000) { this.lastSummary = Date.now(); const { trades: _t, posiciones: _p, ...short } = s; log(`LIVE RESUMEN ${J(short)}`); }
    return s;
  }

  /** Programa el cierre de cada vela de 15 min (+ TL_CLOSE_DELAY_MS). */
  scheduleBars() {
    const next = (Math.floor(Date.now() / BAR) + 1) * BAR;
    setTimeout(() => {
      this.run(() => this.onBarClose(next)).catch((e) => log(`LIVE ERROR cierre de vela: ${(e.message || String(e)).slice(0, 220)}`));
      this.scheduleBars();
    }, next - Date.now() + CFG.closeDelayMs);
  }
  /** Rellena huecos de velas (p. ej. tras una reconexión del WebSocket) poco a poco. */
  async fillGaps() {
    const t0 = Math.floor(Date.now() / BAR) * BAR - BAR, stale = [];
    for (const c of this.coins()) { const x = this.candles[c] ?? []; if (x.length < N + 2 || (x.at(-1)?.[0] ?? 0) < t0 - BAR) stale.push(c); }
    if (stale.length) await this.loadCandles(stale.slice(0, 10), 1500);
  }
}

if (process.argv[1]?.endsWith("techolive.mjs")) {
  const L = new Live();
  L.started = Date.now();
  log(`LIVE ARRANQUE ${J({ wallet: L.me, ...CFG, version: "v3.1 cuenta por WebSocket" })}`);
  (async () => {
    for (;;) { try { await L.loadMeta(); break; } catch (e) { log(`LIVE ERROR meta: ${e.message}`); await sleep(15_000); } }
    await L.loadCandles();
    try { await L.startWs(); } catch (e) { log(`LIVE ERROR WebSocket: ${(e.message || String(e)).slice(0, 200)} · uso REST cada vela`); }
    try { if (L.sub) await L.startUserWs(); } catch (e) { log(`LIVE ERROR WebSocket de la cuenta: ${(e.message || String(e)).slice(0, 200)} · leo la cuenta por REST`); }
    L.scheduleBars();
    const go = () => L.run(() => L.tick()).catch((e) => log(`LIVE ERROR ${(e.message || String(e)).slice(0, 220)}`));
    go(); setInterval(go, CFG.everyS * 1000);
    setInterval(() => L.run(() => L.fillGaps()).catch(() => {}), 5 * 60_000);
    L.presetLev().catch(() => {});
  })();
  const http = await import("node:http");
  http.createServer((req, res) => {
    if (req.url.startsWith("/trades.csv")) {
      const rows = L.state?.trades ?? [], cols = ["moneda", "entrada_t", "salida_t", "entrada", "salida", "sz", "motivo", "comisiones_usd", "pnl_usd", "neto_pct", "funding_usd"];
      res.writeHead(200, { "content-type": "text/csv; charset=utf-8" }); res.end([cols.join(","), ...rows.map((r) => cols.map((c) => r[c]).join(","))].join("\n") + "\n");
    } else { res.writeHead(200, { "content-type": "application/json; charset=utf-8" }); res.end(J(L.state ?? {})); }
  }).listen(Number(process.env.PORT || 8080));
}
