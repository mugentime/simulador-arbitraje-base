// Monitor de funding de perpetuos (Jose 2026-12-01): SOLO LECTURA, no envía órdenes ni usa llaves.
// Pregunta que responde: ¿cobrar funding (corto en el perpetuo + la misma moneda en spot) habría ganado más que la arcadia?
// Fuente: API pública de Hyperliquid (metaAndAssetCtxs, spotMetaAndAssetCtxs, fundingHistory, userFees).
// Medida comparable con las LP: % del capital por día, neto de comisiones de entrada y salida.
//   · Capital C con palanca L en el corto: nocional N = C·L/(1+L) (spot N + margen N/L). Con L = 1, N = C/2.
//   · Funding positivo = los largos pagan a los cortos: el corto cobra; negativo, paga. Se cobra cada hora sobre N.
//   · Costo de abrir o cerrar = (comisión taker del perpetuo + comisión taker del spot) · N.
// Estrategias de papel: "fija" (un par toda la ventana) y "rotativa" (cambia de par solo si la ventaja paga el cambio).

export const FUND = {
  API: "https://api.hyperliquid.xyz/info",
  ARCADIA_START: Date.parse("2026-11-29T04:20:00Z"), // 28 nov 22:20 hora de México: inicio de la ventana E de la arcadia
  PERP_TAKER: 0.00045, SPOT_TAKER: 0.0007, // tarifas base supuestas si la API no las da
  SPOT_ALIAS: { BTC: "UBTC", ETH: "UETH", SOL: "USOL", XPL: "UXPL", PUMP: "UPUMP", FARTCOIN: "UFART", ENA: "UENA" },
};

const num = (x) => { const v = Number(x); return Number.isFinite(v) ? v : 0; };
const HOUR = 3600_000;

/** Parte del capital que es nocional con palanca L en el corto (pura). */
export function notionalShare(lev = 1) { return lev / (1 + lev); }

/** Costo de abrir O cerrar, como fracción del capital (pura). */
export function legCost({ perpFee, spotFee, lev = 1 }) { return (perpFee + spotFee) * notionalShare(lev); }

/** Par fijo: corto en el perpetuo + spot durante toda la ventana. `rates` = [{t, r}] por hora (r = funding de esa hora).
 *  Devuelve fracciones del capital: bruto (funding cobrado), costo (abrir + cerrar), neto, y neto por día (pura, probada). */
export function fixedHold(rates, { from, to, perpFee, spotFee, lev = 1 }) {
  const f = notionalShare(lev);
  const rs = rates.filter((x) => x.t > from && x.t <= to);
  const gross = rs.reduce((a, x) => a + x.r, 0) * f;
  const cost = 2 * legCost({ perpFee, spotFee, lev });
  const days = (to - from) / 86400_000;
  return { hours: rs.length, gross, cost, net: gross - cost, days, perDay: days > 0 ? (gross - cost) / days : 0, grossPerDay: days > 0 ? gross / days : 0 };
}

/** Promedio del funding por hora de las últimas `h` horas hasta `t` inclusive (pura). null si faltan datos (menos de la mitad). */
export function trailingAvg(rates, t, h = 24) {
  const rs = rates.filter((x) => x.t <= t && x.t > t - h * HOUR);
  return rs.length >= h / 2 ? rs.reduce((a, x) => a + x.r, 0) / rs.length : null;
}

/** Rotativa: cada hora mira el promedio de 24 h de cada par. Entra al mejor si su promedio, sostenido `horizonH` horas,
 *  paga abrir y cerrar; cambia de par solo si la ventaja sostenida `horizonH` horas paga cerrar uno y abrir otro; sale a
 *  efectivo si el promedio del par que tiene se vuelve negativo. Al final cierra. `series` = { coin: [{t, r}] } (pura, probada). */
export function rotating(series, { from, to, perpFee, spotFee, lev = 1, horizonH = 72, avgH = 24 }) {
  const f = notionalShare(lev), leg = perpFee + spotFee; // en unidades de nocional
  const coins = Object.keys(series);
  const byT = {}; // coin → Map(t → r)
  for (const c of coins) byT[c] = new Map(series[c].map((x) => [Math.round(x.t / HOUR), x.r]));
  let cur = null, gross = 0, cost = 0, switches = 0, hoursIn = 0;
  const path = [];
  const h0 = Math.ceil(from / HOUR), h1 = Math.floor(to / HOUR);
  for (let h = h0; h <= h1; h++) {
    const t = h * HOUR;
    // 1) decide con lo conocido ANTES de esta hora (promedio hasta la hora anterior)
    let best = null, bestAvg = -Infinity;
    const avgs = {};
    for (const c of coins) { const a = trailingAvg(series[c], t - HOUR, avgH); avgs[c] = a; if (a !== null && a > bestAvg) { best = c; bestAvg = a; } }
    if (cur && (avgs[cur] === null || avgs[cur] < 0)) { cost += leg; path.push({ t, out: cur }); cur = null; }
    if (!cur && best && bestAvg * horizonH > 2 * leg) { cost += leg; cur = best; switches++; path.push({ t, in: cur }); }
    else if (cur && best && best !== cur && (bestAvg - avgs[cur]) * horizonH > 2 * leg) { cost += 2 * leg; path.push({ t, out: cur, in: best }); cur = best; switches++; }
    // 2) cobra (o paga) el funding de esta hora
    if (cur) { const r = byT[cur].get(h); if (r !== undefined) { gross += r; hoursIn++; } }
  }
  if (cur) cost += leg;
  const days = (to - from) / 86400_000;
  const g = gross * f, k = cost * f;
  return { gross: g, cost: k, net: g - k, days, perDay: days > 0 ? (g - k) / days : 0, switches, hoursIn, last: cur, path };
}

/** Une filas nuevas de fundingHistory a la serie guardada, sin duplicar y recortando a `keepMs` (pura, probada). */
export function mergeRates(old, rows, now, keepMs = 32 * 86400_000) {
  const m = new Map((old ?? []).map((x) => [Math.round(x.t / HOUR), x]));
  for (const x of rows ?? []) { const t = num(x.time ?? x.t); if (t > 0) m.set(Math.round(t / HOUR), { t, r: num(x.fundingRate ?? x.r) }); }
  return [...m.values()].filter((x) => x.t >= now - keepMs).sort((a, b) => a.t - b.t);
}

/** Tabla del momento a partir de metaAndAssetCtxs y spotMetaAndAssetCtxs (pura, probada):
 *  [{ coin, funding (por hora), oi (USD), vol (USD 24 h), spot (nombre del token spot o null), spotVol }]. */
export function snapshot(perp, spot, alias = FUND.SPOT_ALIAS) {
  const [meta, ctxs] = perp ?? [];
  const spotVol = {}; // token → volumen 24 h del par contra USDC
  const [sm, sctx] = spot ?? [];
  if (sm?.tokens && sm?.universe) {
    const name = Object.fromEntries(sm.tokens.map((t) => [t.index, t.name]));
    const vol = Object.fromEntries((sctx ?? []).map((c) => [c.coin, num(c.dayNtlVlm)]));
    for (const u of sm.universe) { const [a, b] = u.tokens ?? []; if (name[b] === "USDC" && name[a]) spotVol[name[a]] = Math.max(spotVol[name[a]] ?? 0, vol[u.name] ?? 0); }
  }
  const out = [];
  (meta?.universe ?? []).forEach((u, i) => {
    const c = ctxs?.[i]; if (!c || u.isDelisted) return;
    const px = num(c.markPx);
    const cand = [alias[u.name], u.name, `U${u.name}`].filter(Boolean);
    const s = cand.find((n) => spotVol[n] !== undefined) ?? null;
    out.push({ coin: u.name, funding: num(c.funding), oi: num(c.openInterest) * px, vol: num(c.dayNtlVlm), spot: s, spotVol: s ? spotVol[s] : 0 });
  });
  return out;
}

/** Pares que se pueden cubrir de verdad: con spot líquido y perpetuo líquido (pura). */
export function eligible(rows, { minVol = 5e6, minOi = 2e6, minSpotVol = 2.5e5 } = {}) {
  return rows.filter((x) => x.spot && x.vol >= minVol && x.oi >= minOi && x.spotVol >= minSpotVol);
}

const pct = (x, d = 3) => `${x >= 0 ? "+" : "−"}${Math.abs(x * 100).toFixed(d)} %`;
const apr = (perHour) => `${(perHour * 24 * 365 * 100).toFixed(1)} %`;

export class FundingMon {
  constructor({ store, diag, fetchFn = globalThis.fetch, now = () => Date.now() }) {
    this.store = store; this.diag = diag; this.fetch = fetchFn; this.now = now;
    this.cfg = {
      everyMin: Number(process.env.FUND_EVERY_MIN ?? 60),
      lev: Number(process.env.FUND_LEV ?? 1),
      maxCoins: Number(process.env.FUND_MAX_COINS ?? 20),
      minVol: Number(process.env.FUND_MIN_VOL ?? 5e6), minOi: Number(process.env.FUND_MIN_OI ?? 2e6), minSpotVol: Number(process.env.FUND_MIN_SPOT_VOL ?? 2.5e5),
      horizonH: Number(process.env.FUND_HORIZON_H ?? 72),
    };
    this.s = { rates: {}, fees: null };
  }
  async post(body) {
    const r = await this.fetch(FUND.API, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
    if (!r.ok) throw new Error(`Hyperliquid HTTP ${r.status}`);
    return r.json();
  }
  async init() { this.s = { rates: {}, fees: null, ...((await this.store.get("fundingmon")) ?? {}) }; return this; }
  start() {
    setTimeout(() => this.tick().catch((e) => this.diag(`funding: error ${String(e?.message ?? e).slice(0, 160)}`)), 90_000);
    this.timer = setInterval(() => this.tick().catch((e) => this.diag(`funding: error ${String(e?.message ?? e).slice(0, 160)}`)), this.cfg.everyMin * 60_000);
  }
  /** Tarifas taker reales del nivel base (dirección cero); si la API no las da, las supuestas. */
  async fees() {
    try {
      const f = await this.post({ type: "userFees", user: "0x0000000000000000000000000000000000000000" });
      const perpFee = num(f?.userCrossRate), spotFee = num(f?.userSpotCrossRate);
      if (perpFee > 0 && spotFee > 0) return { perpFee, spotFee, src: "API" };
    } catch { /* usa las supuestas */ }
    return { perpFee: FUND.PERP_TAKER, spotFee: FUND.SPOT_TAKER, src: "supuestas" };
  }
  /** Trae el historial que falte de un par (hasta 32 días), en páginas de 500 horas. */
  async pull(coin, now) {
    const have = this.s.rates[coin] ?? [];
    let start = have.length ? have[have.length - 1].t + 1 : now - 31 * 86400_000;
    let merged = have;
    for (let i = 0; i < 4 && start < now - HOUR / 2; i++) {
      const rows = await this.post({ type: "fundingHistory", coin, startTime: Math.floor(start) });
      if (!Array.isArray(rows) || !rows.length) break;
      merged = mergeRates(merged, rows, now);
      const last = num(rows[rows.length - 1].time);
      if (last <= start || rows.length < 500) break;
      start = last + 1;
      await new Promise((r) => setTimeout(r, 1200));
    }
    this.s.rates[coin] = merged;
  }
  async tick() {
    const now = this.now();
    const [perp, spot, fee] = await Promise.all([this.post({ type: "metaAndAssetCtxs" }), this.post({ type: "spotMetaAndAssetCtxs" }), this.fees()]);
    const rows = snapshot(perp, spot);
    const el = eligible(rows, this.cfg).sort((a, b) => b.vol - a.vol).slice(0, this.cfg.maxCoins);
    for (const x of el) { try { await this.pull(x.coin, now); } catch (e) { await this.diag(`funding: historial de ${x.coin} falló (${String(e?.message ?? e).slice(0, 80)})`); } await new Promise((r) => setTimeout(r, 1200)); }
    for (const c of Object.keys(this.s.rates)) if (!el.some((x) => x.coin === c)) delete this.s.rates[c];
    this.s.fees = fee;
    await this.store.set("fundingmon", this.s);
    const { lev, horizonH } = this.cfg, o = { perpFee: fee.perpFee, spotFee: fee.spotFee, lev };
    // 1) el momento: los de mayor funding entre los cubribles, y los de mayor funding sin spot (informativo)
    const top = [...el].sort((a, b) => b.funding - a.funding).slice(0, 5).map((x) => `${x.coin} ${apr(x.funding)} anual`).join(" · ");
    const noSpot = rows.filter((x) => !x.spot && x.vol >= this.cfg.minVol).sort((a, b) => b.funding - a.funding).slice(0, 3).map((x) => `${x.coin} ${apr(x.funding)}`).join(" · ");
    await this.diag(`funding: ahora · cubribles con spot (${el.length}): ${top || "ninguno"} · sin spot para cubrir: ${noSpot || "—"} · tarifas taker perp ${(fee.perpFee * 100).toFixed(4)} % spot ${(fee.spotFee * 100).toFixed(4)} % (${fee.src}) · solo lectura`);
    // 2) las ventanas: la de la arcadia y los últimos 30 días
    for (const [name, from] of [["desde el inicio de la arcadia (28 nov 22:20)", FUND.ARCADIA_START], ["últimos 30 días", now - 30 * 86400_000]]) {
      const series = Object.fromEntries(el.map((x) => [x.coin, this.s.rates[x.coin] ?? []]).filter(([, v]) => v.length));
      const fixed = Object.entries(series).map(([coin, v]) => ({ coin, ...fixedHold(v, { from, to: now, ...o }) })).filter((x) => x.hours >= (now - from) / HOUR * 0.9).sort((a, b) => b.perDay - a.perDay);
      const rot = rotating(series, { from, to: now, ...o, horizonH });
      const best = fixed.slice(0, 3).map((x) => `${x.coin} ${pct(x.perDay)}/día (bruto ${pct(x.grossPerDay)})`).join(" · ");
      const ref = ["BTC", "ETH"].map((c) => fixed.find((x) => x.coin === c)).filter(Boolean).map((x) => `${x.coin} ${pct(x.perDay)}/día`).join(" · ");
      await this.diag(`funding: ${name} · ${((now - from) / 86400_000).toFixed(1)} d · palanca ${lev}x (nocional ${(notionalShare(lev) * 100).toFixed(0)} % del capital) · neto de abrir y cerrar, en % del capital · par fijo, los 3 mejores: ${best || "sin datos"} · referencia: ${ref || "—"} · rotativa: ${pct(rot.perDay)}/día (bruto ${pct(rot.gross)} − costos ${pct(rot.cost).replace("+", "")} = ${pct(rot.net)}; ${rot.switches} entradas; ${rot.hoursIn} h dentro; ahora en ${rot.last ?? "efectivo"})`);
    }
  }
}
