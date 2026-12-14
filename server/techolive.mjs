// LIVE de TECHO LENTO v2 en Hyperliquid (Jose 2026-12-09: "Inicia el live test de esta estrategia. No cierres el paper trading,
// vamos a usarlo para comparar"). Servicio aparte: `node server/techolive.mjs` (el servicio live-techo-lento lo corre desde
// SCRIPT_B64; esta es la copia de referencia, no la usa el worker).
//
// Cómo decide: COPIA las señales del paper (paper-techo-lento /summary.json → "posiciones"). Así el universo de 74 monedas,
// Bollinger 15m N80 k2, los filtros (liq antes que SL, 4σ > 6 %, amplitud > 80 %) y los niveles de TP y SL son exactamente
// los del paper, y lo único que cambia es la ejecución real. Una posición del paper que aparece con entrada_t ≥ TL_START_MS y
// de menos de TL_MAX_AGE_MIN minutos → corto real:
//   · margen AISLADO, apalancamiento min(TL_LEV, máximo de la moneda);
//   · venta IOC con tope (mark − TL_SLIP) por ≥ $TL_USD de nocional (redondeo del tamaño hacia arriba: Hyperliquid pide $10);
//   · TP = compra límite reduce-only (GTC) al tp del paper; SL = stop de mercado reduce-only al sl del paper.
// Si el paper cierra y el live sigue abierto (p. ej. una vela que el paper cuenta como TP sin que el límite se llene) → cierra
// a mercado. Órdenes huérfanas (sin posición) → se cancelan. Si falta el TP o el SL de una posición → se vuelve a poner.
// Sin volumen: todo se reconstruye de Hyperliquid (posiciones, órdenes abiertas y fills desde TL_START_MS).
// Wallet: la derivada de PRIVATE_KEY (server/tlwallet.mjs). TL_LIVE=1 envía órdenes; si no, solo dice lo que haría.
// TL_STOP=1: no abre nada nuevo y cierra todo a mercado.
// Logs: "LIVE ARRANQUE", "LIVE ENTRADA <moneda> {json}", "LIVE CIERRE <moneda> <motivo> TRADE {json}", "LIVE RESUMEN {json}" cada
// hora, "LIVE ERROR". Panel: /summary.json y /trades.csv.
import http from "node:http";
import { HttpTransport, InfoClient, ExchangeClient } from "@nktkas/hyperliquid";
import { formatPrice, formatSize } from "@nktkas/hyperliquid/utils";
import { tlWallet } from "./tlwallet.mjs";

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
  maxAgeMin: Number(E("TL_MAX_AGE_MIN", "12")), // señal "fresca": se copia como siempre
  // Jose 2026-12-11: el paper a veces publica una señal un ciclo tarde (monedas sin operaciones en los primeros segundos de la vela de
  // entrada: Hyperliquid aún no tiene esa vela) y el live la omitía por "17 min". Ahora una señal tardía se copia si el precio sigue
  // cerca de la entrada del paper: no se ha comido más de TL_MAX_TP_USED del camino hacia el TP. Tope duro TL_MAX_LATE_MIN.
  maxLateMin: Number(E("TL_MAX_LATE_MIN", "45")),
  maxTpUsed: Number(E("TL_MAX_TP_USED", "0.25")),
  everyS: Math.max(5, Number(E("TL_EVERY_S", "15"))),
};
const log = (m) => console.log(`${new Date().toISOString().replace("T", " ").slice(0, 19)} ${m}`);
const J = (o) => JSON.stringify(o);
const r6 = (x) => Math.round(x * 1e6) / 1e6;

/** Nocional por operación: TL_USD_PCT × valor de la cuenta, nunca menos de TL_USD (pura). */
export function opUsd(account, cfg = CFG) {
  return cfg.usdPct > 0 && account > 0 ? Math.max(cfg.usd, Math.floor(account * cfg.usdPct * 100) / 100) : cfg.usd;
}
/** ¿Se copia una señal de `ageMin` minutos con el precio actual `px`? (pura) Corto: el precio no debe haber bajado de la entrada del
 *  paper más de maxTpUsed × (entrada − TP). Fresca (≤ maxAgeMin) siempre pasa aquí; los límites de TP/SL se revisan aparte. */
export function lateOk(ageMin, px, P, cfg = CFG) {
  if (ageMin <= cfg.maxAgeMin) return { ok: true };
  if (ageMin > cfg.maxLateMin) return { ok: false, why: `la señal del paper tiene ${ageMin.toFixed(0)} min (máximo ${cfg.maxLateMin})` };
  const e = Number(P.entrada), tp = Number(P.tp), used = e > tp ? (e - px) / (e - tp) : 1;
  if (used > cfg.maxTpUsed) return { ok: false, why: `señal tardía (${ageMin.toFixed(0)} min) y el precio ${px} ya recorrió ${(used * 100).toFixed(0)} % del camino al TP (máximo ${(cfg.maxTpUsed * 100).toFixed(0)} %)` };
  return { ok: true, late: true, used };
}
/** Valor de la cuenta, margen usado y margen libre (pura). Jose 2026-12-13: a las 20:57 la cuenta pasó a "unifiedAccount" y el
 *  live leía $110 de una cuenta con $212.81 (todo el USDC queda en spot; el estado de perps solo trae el margen aislado ocupado y
 *  withdrawable 0), así que omitía todas las señales "sin margen". En cuenta unificada / portfolio margin el valor es el USDC spot
 *  total (ya trae el PnL abierto, igual que server/hl.mjs y live_bb7) y lo libre es total − retenido. Si el modo no se pudo leer,
 *  se toma como unificada cuando el spot tiene retención y hay margen en uso. */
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

class Live {
  constructor() {
    this.w = tlWallet(); this.me = this.w.address;
    this.t = new HttpTransport({ timeout: 20_000 });
    this.info = new InfoClient({ transport: this.t });
    this.ex = new ExchangeClient({ transport: this.t, wallet: this.w });
    this.meta = null; this.notes = new Map(); this.closeMeta = new Map(); this.lastSummary = 0; this.state = null; this.busy = false;
  }
  async loadMeta() {
    const m = await this.info.meta();
    this.meta = new Map(m.universe.map((u, i) => [u.name, { id: i, szDec: u.szDecimals, maxLev: u.maxLeverage, delisted: !!u.isDelisted }]));
  }
  once(key, msg) { if (this.notes.has(key)) return; this.notes.set(key, msg); log(msg); }

  /** Modo de cuenta ("unifiedAccount", "portfolioMargin", "disabled", "default"…); null si no se pudo leer. Caché 10 min. */
  async mode() {
    if (this._mode && Date.now() - this._mode.at < 600_000) return this._mode.v;
    let v = null;
    try { const j = await this.info.userAbstraction({ user: this.me }); v = typeof j === "string" ? j : null; } catch { v = null; }
    if (v !== null) this._mode = { v, at: Date.now() };
    return v ?? this._mode?.v ?? null;
  }
  async read() {
    const [ch, oo, mids, spot, mode] = await Promise.all([
      this.info.clearinghouseState({ user: this.me }),
      this.info.frontendOpenOrders({ user: this.me }),
      this.info.allMids(),
      this.info.spotClearinghouseState({ user: this.me }).catch(() => null),
      this.mode(),
    ]);
    const pos = new Map();
    for (const a of ch.assetPositions) { const p = a.position; if (Number(p.szi) !== 0) pos.set(p.coin, { szi: Number(p.szi), entry: Number(p.entryPx), upnl: Number(p.unrealizedPnl), margin: Number(p.marginUsed), liq: p.liquidationPx ? Number(p.liquidationPx) : null, funding: -Number(p.cumFunding?.sinceOpen ?? 0) }); }
    const orders = new Map();
    for (const o of oo) (orders.get(o.coin) ?? orders.set(o.coin, []).get(o.coin)).push(o);
    const usdc = (spot?.balances ?? []).find((b) => b.coin === "USDC");
    const spotUsdc = usdc ? { total: Number(usdc.total), hold: Number(usdc.hold) } : null;
    return { pos, orders, mids, mode, ...tlAccount(ch, spotUsdc, mode) };
  }
  async paper() {
    const r = await fetch(`${CFG.paper}/summary.json?t=${Date.now()}`, { headers: { "cache-control": "no-cache" }, signal: AbortSignal.timeout(15_000) });
    if (!r.ok) throw new Error(`paper ${r.status}`);
    const j = await r.json();
    if (!(Date.now() - Number(j.ultimo_ciclo) < 20 * 60_000)) throw new Error(`paper sin ciclo reciente (último ${new Date(Number(j.ultimo_ciclo)).toISOString()})`);
    return j;
  }
  /** Operaciones cerradas del paper (trades.csv), para confirmar que el paper de verdad cerró antes de cerrar el live. */
  async paperTrades() {
    const r = await fetch(`${CFG.paper}/trades.csv?t=${Date.now()}`, { headers: { "cache-control": "no-cache" }, signal: AbortSignal.timeout(15_000) });
    if (!r.ok) throw new Error(`paper trades ${r.status}`);
    const [h, ...ls] = (await r.text()).trim().split(/\r?\n/);
    const cols = h.split(",");
    return ls.filter(Boolean).map((l) => Object.fromEntries(l.split(",").map((v, i) => [cols[i], v])));
  }
  async fills() { return (await this.info.userFillsByTime({ user: this.me, startTime: CFG.startMs, aggregateByTime: true })) ?? []; }

  async order(coin, isBuy, sz, px, { tif = "Ioc", reduceOnly = false, trigger = null } = {}) {
    const m = this.meta.get(coin);
    const o = { a: m.id, b: isBuy, p: formatPrice(String(px), m.szDec), s: formatSize(String(sz), m.szDec), r: reduceOnly, t: trigger ? { trigger: { isMarket: true, triggerPx: formatPrice(String(trigger.px), m.szDec), tpsl: trigger.tpsl } } : { limit: { tif } } };
    const r = await this.ex.order({ orders: [o], grouping: "na" });
    const st = r.response.data.statuses[0];
    if (st?.error) throw new Error(st.error);
    return st;
  }
  async protect(coin, sz, tp, sl, have = []) {
    const hasTp = have.some((o) => o.reduceOnly && !o.isTrigger && o.side === "B");
    const hasSl = have.some((o) => o.reduceOnly && o.isTrigger && o.side === "B");
    if (!hasSl) await this.order(coin, true, sz, sl * 1.05, { reduceOnly: true, trigger: { px: sl, tpsl: "sl" } });
    if (!hasTp) await this.order(coin, true, sz, tp, { tif: "Gtc", reduceOnly: true });
    return { hasTp, hasSl };
  }
  async flatten(coin, szi, mids, why) {
    if (CFG.live) {
      const px = Number(mids[coin]);
      await this.order(coin, szi < 0, Math.abs(szi), szi < 0 ? px * (1 + CFG.slip * 2) : px * (1 - CFG.slip * 2), { reduceOnly: true });
    }
    this.closeMeta.set(coin, { why, t: Date.now() });
    log(`LIVE CIERRA A MERCADO ${coin} (${why})${CFG.live ? "" : " [simulado: TL_LIVE no es 1]"}`);
  }
  async cancelAll(coin, orders) {
    if (!CFG.live || !orders?.length) return;
    await this.ex.cancel({ cancels: orders.map((o) => ({ a: this.meta.get(coin).id, o: o.oid })) });
  }

  async tick() {
    if (this.busy) return; this.busy = true;
    try {
      if (!this.meta) await this.loadMeta();
      const st = await this.read();
      let pp = null;
      try { pp = await this.paper(); this.paperErr = null; this.notes.delete("paper"); } catch (e) { this.paperErr = e.message; this.once("paper", `LIVE ERROR paper no disponible: ${e.message} · no abre nada nuevo; TP y SL siguen en Hyperliquid`); }
      const fills = await this.fills();
      const trades = tradesFromFills(fills);
      const now = Date.now();

      // 1) parar todo
      if (CFG.stop) { for (const [coin, p] of st.pos) { await this.cancelAll(coin, st.orders.get(coin)); await this.flatten(coin, p.szi, st.mids, "TL_STOP"); } }

      // 2) posiciones vivas: TP/SL presentes; si el paper ya la cerró, cerrar
      for (const [coin, p] of st.pos) {
        const P = pp?.posiciones?.[coin];
        if (pp && !P && !CFG.stop) {
          // solo si trades.csv del paper trae el cierre de esta misma entrada (un paper reiniciando puede venir sin posiciones)
          const lt = trades.find((t) => t.coin === coin && t.abierta);
          const pt = await this.paperTrades().catch(() => []);
          const closed = lt && pt.find((x) => x.moneda === coin && Number(x.entrada_t) <= lt.entrada_t && Number(x.entrada_t) >= lt.entrada_t - 20 * 60_000);
          if (closed) { await this.cancelAll(coin, st.orders.get(coin)); await this.flatten(coin, p.szi, st.mids, `el paper cerró (${closed.motivo})`); }
          else this.once(`pc:${coin}`, `LIVE ${coin}: el paper ya no la muestra pero su trades.csv no trae el cierre; la dejo con su TP y SL`);
          continue;
        }
        if (P && CFG.live && !CFG.stop) {
          const r = await this.protect(coin, Math.abs(p.szi), P.tp, P.sl, st.orders.get(coin) ?? []).catch((e) => { log(`LIVE ERROR ${coin} TP/SL: ${e.message}`); return null; });
          if (r && (!r.hasTp || !r.hasSl)) log(`LIVE ${coin}: repuse ${!r.hasTp ? "TP " : ""}${!r.hasSl ? "SL" : ""}`);
        }
      }
      // 3) órdenes huérfanas
      for (const [coin, os] of st.orders) if (!st.pos.has(coin)) { await this.cancelAll(coin, os).catch((e) => log(`LIVE ERROR cancelar ${coin}: ${e.message}`)); if (CFG.live) log(`LIVE ${coin}: cancelé ${os.length} órdenes sin posición`); }

      // 4) entradas nuevas del paper
      if (pp && !CFG.stop) {
        for (const [coin, P] of Object.entries(pp.posiciones ?? {})) {
          const et = Number(P.entrada_t);
          if (!(et >= CFG.startMs) || st.pos.has(coin)) continue;
          if (trades.some((t) => t.coin === coin && t.entrada_t >= et)) continue; // ya entró (y quizá ya salió) por esta señal
          const age = (now - et) / 60_000, key = `${coin}:${et}`;
          if (age > CFG.maxLateMin) { this.once(`old:${key}`, `LIVE OMITE ${coin}: la señal del paper tiene ${age.toFixed(0)} min (máximo ${CFG.maxLateMin})`); continue; }
          const m = this.meta.get(coin);
          if (!m || m.delisted) { this.once(`nm:${key}`, `LIVE OMITE ${coin}: no está en Hyperliquid`); continue; }
          const px = Number(st.mids[coin]), lev = Math.min(CFG.maxLev, m.maxLev);
          if (!(px > 0)) continue;
          const lt = lateOk(age, px, P);
          if (!lt.ok) { this.once(`late:${key}`, `LIVE OMITE ${coin}: ${lt.why}`); continue; }
          if (px >= P.sl || px <= P.tp) { this.once(`lv:${key}`, `LIVE OMITE ${coin}: el precio ${px} ya está fuera de TP ${r6(P.tp)} / SL ${r6(P.sl)}`); continue; }
          const usd = opUsd(st.account);
          const sz = sizeFor(usd, Math.min(px, Math.max(P.tp / (1 - CFG.slip), px * 0.9)), m.szDec, CFG.slip), need = (sz * px) / lev; // el TP (más abajo) también debe valer ≥ $10
          if (st.free < need * 1.02 + 0.5) { this.once(`mg:${key}`, `LIVE OMITE ${coin}: sin margen (libre $${st.free.toFixed(2)}, hace falta $${need.toFixed(2)})`); continue; }
          if (!CFG.live) { this.once(`sim:${key}`, `LIVE (simulado) ENTRARÍA ${coin} corto ${sz} a ~${px} · TP ${r6(P.tp)} SL ${r6(P.sl)} · ${lev}x aislado`); continue; }
          try {
            await this.ex.updateLeverage({ asset: m.id, isCross: false, leverage: lev });
            const f = await this.order(coin, false, sz, px * (1 - CFG.slip));
            if (!f?.filled) throw new Error(`sin ejecutar ${J(f).slice(0, 120)}`);
            const fsz = Number(f.filled.totalSz), fpx = Number(f.filled.avgPx);
            st.free -= (fsz * fpx) / lev;
            await this.protect(coin, fsz, P.tp, P.sl, []);
            log(`LIVE ENTRADA ${coin} ${J({ senal_t: Number(P.senal_t), entrada_t: et, entrada_paper: P.entrada, entrada_live: fpx, desliz_pct: r6((P.entrada / fpx - 1) * 100), sz: fsz, nocional: r6(fsz * fpx), tp: r6(P.tp), sl: r6(P.sl), lev, retraso_s: Math.round((now - et) / 1000), ...(lt.late ? { tardia: true, camino_tp_usado_pct: r6(lt.used * 100) } : {}) })}`);
          } catch (e) { log(`LIVE ERROR entrada ${coin}: ${(e.message || String(e)).slice(0, 200)}`); }
        }
      }

      // 5) cierres nuevos (de los fills) y resumen
      this.state = await this.summarize(st, trades, pp);
    } finally { this.busy = false; }
  }

  async summarize(st, trades, pp) {
    const done = trades.filter((t) => !t.abierta);
    this.logged ??= new Set();
    let fundingByCoin = {};
    try {
      const fu = await this.info.userFunding({ user: this.me, startTime: CFG.startMs });
      for (const x of fu ?? []) { const d = x.delta ?? x; fundingByCoin[d.coin] = (fundingByCoin[d.coin] ?? 0) + Number(d.usdc); }
    } catch { fundingByCoin = {}; }
    const rows = done.map((t) => {
      const ent = t.val / t.sz, sal = t.cval / t.cerr, fund = 0; // el funding se suma por moneda en el total
      const net = t.pnl - t.fees, margin = (t.sz * ent) / Math.min(CFG.maxLev, this.meta.get(t.coin)?.maxLev ?? 3);
      const cm = this.closeMeta.get(t.coin);
      const motivo = t.liq ? "liquidacion" : cm && t.salida_t >= cm.t - 60_000 ? "mercado" : sal > ent ? "sl" : "tp";
      return { moneda: t.coin, entrada_t: t.entrada_t, salida_t: t.salida_t, entrada: r6(ent), salida: r6(sal), sz: t.sz, motivo, comisiones_usd: r6(t.fees), pnl_usd: r6(net), neto_pct: r6((net / margin) * 100), funding_usd: fund };
    });
    for (const r of rows) { const k = `${r.moneda}:${r.entrada_t}`; if (!this.logged.has(k)) { this.logged.add(k); log(`LIVE CIERRE ${r.moneda} ${r.motivo} TRADE ${J(r)}`); } }
    const funding = Object.values(fundingByCoin).reduce((a, b) => a + b, 0);
    const pnl = rows.reduce((a, r) => a + r.pnl_usd, 0) + funding;
    const wins = rows.filter((r) => r.pnl_usd > 0).length;
    let upnl = 0; for (const p of st.pos.values()) upnl += p.upnl;
    this.maxOpen = Math.max(this.maxOpen ?? 0, st.pos.size); this.maxUsed = Math.max(this.maxUsed ?? 0, st.used);
    const s = {
      estrategia: `LIVE TECHO LENTO v2 (copia las señales del paper; margen aislado, ${CFG.usdPct > 0 ? `${r6(CFG.usdPct * 100)} % de la cuenta por operación (mín. $${CFG.usd})` : `$${CFG.usd} por operación`})`, usd_por_operacion: r6(opUsd(st.account)), live: CFG.live, stop: CFG.stop, wallet: this.me,
      inicio: CFG.startMs, ahora: Date.now(), operaciones: rows.length, aciertos_pct: rows.length ? r6((wins / rows.length) * 100) : 0,
      neto_promedio_pct: rows.length ? r6(rows.reduce((a, r) => a + r.neto_pct, 0) / rows.length) : 0, pnl_usd: r6(pnl), funding_usd: r6(funding),
      liquidaciones: rows.filter((r) => r.motivo === "liquidacion").length, abiertas: st.pos.size, max_abiertas: this.maxOpen, margen_usado_usd: r6(st.used), margen_max_usd: r6(this.maxUsed),
      no_realizado_usd: r6(upnl), cuenta_usd: r6(st.account), libre_usd: r6(st.free), modo_cuenta: st.mode ?? null, paper_ok: !this.paperErr, paper_error: this.paperErr ?? null,
      paper_pnl_usd: pp?.pnl_usd ?? null, paper_operaciones: pp?.operaciones ?? null,
      posiciones: Object.fromEntries([...st.pos].map(([c, p]) => [c, { ...p, ordenes: (st.orders.get(c) ?? []).map((o) => `${o.isTrigger ? "SL" : "TP"} ${o.triggerPx && o.isTrigger ? o.triggerPx : o.limitPx}`) }])),
      trades: rows,
    };
    if (Date.now() - this.lastSummary > 3600_000) { this.lastSummary = Date.now(); const { trades: _t, posiciones: _p, ...short } = s; log(`LIVE RESUMEN ${J(short)}`); }
    return s;
  }
}

if (process.argv[1]?.endsWith("techolive.mjs")) {
  const L = new Live();
  log(`LIVE ARRANQUE ${J({ wallet: L.me, ...CFG })}`);
  const go = () => L.tick().catch((e) => log(`LIVE ERROR ${(e.message || String(e)).slice(0, 220)}`));
  go(); setInterval(go, CFG.everyS * 1000);
  http.createServer((req, res) => {
    const s = L.state;
    if (req.url.startsWith("/trades.csv")) {
      const cols = ["moneda", "entrada_t", "salida_t", "entrada", "salida", "sz", "motivo", "comisiones_usd", "pnl_usd", "neto_pct"];
      res.writeHead(200, { "content-type": "text/csv; charset=utf-8", "cache-control": "no-store" });
      return res.end([cols.join(","), ...(s?.trades ?? []).map((r) => cols.map((c) => r[c]).join(","))].join("\n"));
    }
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(s ?? { wallet: L.me, estado: "arrancando" }));
  }).listen(Number(process.env.PORT || 8080));
}
