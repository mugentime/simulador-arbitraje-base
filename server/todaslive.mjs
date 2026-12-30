// LIVE de "entrar en todas" en Hyperliquid (Jose 2026-12-14: "crea una nueva cartera para 'entrar a todas', quiero mover ahí los 250
// dólares del préstamo. Que lo utilice la estrategia con el máximo de operaciones que le sea posible… intégrala a la carrera").
// Servicio aparte (live-todas) que corre este archivo desde SCRIPT_B64; es autocontenido (no importa nada del repo).
//
// Reglas = paper-todas (docs 97, 98, 99):
//   · tanda diaria a las ENTRY_HOUR_UTC (14:00 UTC = 08:00 México); la primera, en cuanto la cartera tiene dinero (START_NOW=1);
//   · monedas: perps con apalancamiento máximo ≥ LEV_MIN (5x); se ordenan por volatilidad de 7 días (desviación de retornos de
//     1 h) y se toma el TOP_PCT (30 %) más volátil; de ahí las N primeras, con N = el máximo que permite la cuenta:
//     N = ⌊(equity/2) × LEV / 4 / MIN_LEG_USD⌋ (cada tanda usa 1/4 del margen de cada cartera). Con $250 y MIN_LEG_USD = 12 → 13.
//     MIN_LEG_USD = 12 y no 10: Hyperliquid pide $10 por orden también al cerrar una parte de una posición, y un short que
//     cierra con ganancia vale menos que al entrar (a 12 aguanta −16 %);
//   · por moneda, una operación = long (cartera L) + short (cartera S) del mismo nocional, margen cruzado a LEV;
//   · cada pierna: trailing de TRAIL (3 %) que solo cierra en ganancia (el stop debe quedar del lado bueno de la entrada); sin SL;
//   · si cierran las dos piernas antes del plazo, se reabre la operación en la siguiente vela de 15 min; a las HOLD_H (96 h) de
//     la tanda se cierra todo a mercado;
//   · al cerrar una operación (y cada hora) se emparejan las dos carteras: la más rica le manda a la otra la mitad de la diferencia.
// Hyperliquid netea por moneda: si la misma moneda está en dos tandas, la posición es la suma y el bot lleva cada lote aparte
// (entrada, pico, cierre parcial reduce-only de su tamaño).
// Carteras: derivadas de PRIVATE_KEY (la del worker) con las etiquetas "todas-long" y "todas-short": nadie guarda otra llave.
// El dinero entra a la cartera L (envío de bb7 o depósito del día de la carrera, NLP_ADD_TO=todas) y el emparejamiento lo reparte.
// Estado en DATA_DIR (volumen). TODAS_LIVE=1 envía órdenes; si no, solo dice lo que haría. TODAS_STOP=1 cierra todo y no abre.
//
// TODAS_MODE=compresion (Jose 23 dic: "Inicia el ensayo"; doc 133): mismas carteras, trailing, plazo y emparejado, pero sin tanda diaria:
//   · universo (diario a las ENTRY_HOUR_UTC): perps con apalancamiento ≥ LEV_MIN (3x), volumen diario mediano de 7 días ≥ VOL_MIN
//     ($1.5 M, de velas de 15 min), OI ≥ OI_MIN ($1 M) y σ diaria (retornos de 1 h, 7 días) ≥ SIGMA_DIA_MIN (3 %);
//   · al cierre de cada hora, entra long + short en una moneda del universo cuando el ancho de sus bandas de Bollinger (20 velas
//     de 1 h) está en su percentil ≤ BB_PCT (20 %) de las últimas 168 h; una operación por moneda, máximo MAX_OPS;
//   · pierna = LEG_PCT (6.9 %) del valor total, nunca menos de MIN_LEG_USD; 96 h desde la entrada; no se reabre;
//   · tope duro: no abre si una cartera quedaría con nocional > USO_MAX_X (4) veces su valor, ni si su margen es < MARGEN_ABRIR_X (2)
//     veces el mantenimiento; con margen < MARGEN_BAJAR_X (1.5) cierra la pierna que más pierde de esa cartera ("TODAS MARGEN BAJO").
//   Es la regla de paper-tijera-compresion (services/tijera_paper.py, rama claude/tijera-paper), con el mismo cálculo de indicadores.
// ENSAYO (TODAS_LIVE=0 con ENSAYO_CAPITAL_USD > 0): no manda órdenes ni transferencias; llena al precio medio con FEE_SIDE de comisión
//   sobre un capital virtual, para comparar señal por señal con el paper. Sin PRIVATE_KEY usa carteras al azar (nunca tienen dinero).
// Logs: "TODAS ARRANQUE", "TODAS TANDA", "TODAS ENTRADA", "TODAS CIERRE <moneda> <L|S> <motivo> {json}", "TODAS OPERACION",
// "TODAS TRANSFER", "TODAS DEPOSITO", "TODAS RESUMEN {json}" (cada hora), "TODAS ERROR", "TODAS DESCUADRE".
import fs from "node:fs";
import http from "node:http";
import { HttpTransport, InfoClient, ExchangeClient } from "@nktkas/hyperliquid";
import { formatPrice, formatSize } from "@nktkas/hyperliquid/utils";
import { ethers } from "ethers";

const E = (k, d) => process.env[k] ?? d;
export const CFG = {
  live: E("TODAS_LIVE", "0") === "1",
  stop: E("TODAS_STOP", "0") === "1",
  lev: Number(E("LEV", "5")),
  levMin: Number(E("LEV_MIN", E("TODAS_MODE", "tanda") === "compresion" ? "3" : "5")),
  trail: Number(E("TRAIL", "0.03")),
  holdH: Number(E("HOLD_H", "96")),
  entryHour: Number(E("ENTRY_HOUR_UTC", "14")),
  topPct: Number(E("TOP_PCT", "0.30")),
  minLeg: Number(E("MIN_LEG_USD", "11.9")),
  maxCoins: Number(E("MAX_COINS", "0")), // 0 = sin tope (el máximo que permita la cuenta)
  slip: Number(E("SLIP", "0.01")),
  retries: Math.max(1, Number(E("RETRIES", "3"))), // intentos por orden de entrada o cierre, cada uno con precio fresco
  orphanClose: E("HUERFANAS_CERRAR", "1") === "1", // cierra a mercado lo que Hyperliquid tiene de más frente a los lotes del bot
  everyS: Math.max(5, Number(E("EVERY_S", "15"))),
  startNow: E("START_NOW", "1") === "1",
  minEq: Number(E("MIN_EQUITY_USD", "40")),
  eqThr: Number(E("EQUALIZE_MIN_USD", "1")),
  data: E("DATA_DIR", "/data/todas"),
  mode: E("TODAS_MODE", "tanda"), // "tanda" (regla de Tijera) o "compresion"
  label: E("WALLET_LABEL", "todas"), // etiquetas de las carteras: <label>-long / <label>-short
  legPct: Number(E("LEG_PCT", "0.069")),
  bbPct: Number(E("BB_PCT", "0.20")),
  sigMin: Number(E("SIGMA_DIA_MIN", "0.03")),
  volMin: Number(E("VOL_MIN", "1500000")),
  oiMin: Number(E("OI_MIN", "1000000")),
  maxOps: Number(E("MAX_OPS", "100")),
  useCap: Number(E("USO_MAX_X", "4")),
  openFloor: Number(E("MARGEN_ABRIR_X", "2")),
  cutFloor: Number(E("MARGEN_BAJAR_X", "1.5")),
  ensayoCap: Number(E("ENSAYO_CAPITAL_USD", "0")),
  fee: Number(E("FEE_SIDE", "0.0005")),
  // Jose 25 dic ("Operar el dinero nuevo ya"; doc 136): la tanda nueva lleva el nocional total al objetivo (equity × LEV por cartera)
  topup: E("TANDA_RECARGA", "1") === "1",
  topupMax: Number(E("TANDA_RECARGA_MAX", "0.5")), // tope de una tanda: fracción de equity × LEV
  expireWin: Number(E("TANDA_VENCE_ANTES_MIN", "5")) * 60_000, // lo que vence en estos minutos se cierra antes de abrir la tanda
  // Jose 28 dic ("Agrégalo y despliégalo"; doc 141): con margen bajo, repartir por margen/mantenimiento y no por equity
  emergX: Number(E("MARGEN_EMERGENCIA_X", "2.5")),
  // Jose 29 dic ("nunca vamos a tener una comparacion en vivo si no entramos en vivo"; doc 142): REABRIR=0 = "nunca reabrir"
  // (solo entra la tanda diaria; una operación cerrada antes del plazo no se vuelve a abrir)
  reopen: E("REABRIR", "1") === "1",
  // envío único a otro live derivado de la misma llave (Jose 29 dic: "Partir Tijera en dos"): en la próxima tanda, después de cerrar
  // lo que vence, manda hasta ENVIAR_USD a la cartera <ENVIAR_A_ETIQUETA>-long, mitad de cada cartera, sin dejar ninguna con margen
  // < ENVIAR_MIN_X veces su mantenimiento. Una sola vez por ENVIAR_ID (queda en el estado).
  // Piramide (Jose 30 dic: "Centraliza todo para que alcance para abrir piramide"; regla de paper-tijera-piramide): a una pierna que va
  // en ganancia, al cierre de cada hora en que cruza a su favor la media de Bollinger (20 velas de 1 h), se le añade ANADIDOS[n] × su
  // nocional original (máximo len(ANADIDOS) añadidos; el paper usa 0.5,0.25,0.125). El trailing sigue sobre el precio promedio. No se
  // añade si la orden queda bajo ANADIDO_MIN_USD (Hyperliquid pide $10) ni si la cartera pasaría de ANADIDO_MAX_X veces su valor.
  adds: E("ANADIDOS", "").split(",").map(Number).filter((x) => x > 0),
  addMin: Number(E("ANADIDO_MIN_USD", "10.5")),
  addCapX: Number(E("ANADIDO_MAX_X", "5")),
  // Salida escrita (regla de Jose 29 dic: entrar chico con salida): si el valor de las dos carteras cae a lo metido × (1 − SALIDA_PCT),
  // cierra todo y no abre más ("TODAS SALIDA"; queda en el estado, sobrevive a reinicios). 0 = sin salida.
  salidaPct: Number(E("SALIDA_PCT", "0")),
  envio: { label: E("ENVIAR_A_ETIQUETA", ""), usd: Number(E("ENVIAR_USD", "0")), id: E("ENVIAR_ID", ""), minX: Number(E("ENVIAR_MIN_X", "3")) },
};
const COMP = () => CFG.mode === "compresion";
const ENSAYO = () => !CFG.live && CFG.ensayoCap > 0;
const H = 3600_000, M15 = 15 * 60_000;
const log = (m) => console.log(`${new Date().toISOString().replace("T", " ").slice(0, 19)} ${m}`);
const J = (o) => JSON.stringify(o);
const r6 = (x) => Math.round(x * 1e6) / 1e6;

// ---------------------------------------------------------------- funciones puras (test-local/test_todaslive.mjs)
/** Llave derivada: keccak256(llave ‖ etiqueta), igual que la wallet del live de TECHO LENTO. */
export function deriveKey(pk, label) {
  if (!pk) throw new Error("falta PRIVATE_KEY");
  const k = pk.trim().startsWith("0x") ? pk.trim() : `0x${pk.trim()}`;
  return ethers.keccak256(ethers.concat([ethers.getBytes(k), ethers.toUtf8Bytes(label)]));
}
/** Desviación poblacional de los retornos de cierre a cierre. */
export function volOf(closes) {
  const r = []; for (let i = 1; i < closes.length; i++) if (closes[i - 1] > 0) r.push(closes[i] / closes[i - 1] - 1);
  if (r.length < 24) return null;
  const m = r.reduce((a, b) => a + b, 0) / r.length;
  return Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / r.length);
}
/** Tamaño de la tanda: N monedas y nocional por pierna. eqSide = equity de una cartera (la mitad del total). */
export function tandaPlan(eqSide, ncand, { lev = CFG.lev, minLeg = CFG.minLeg, maxCoins = CFG.maxCoins, per: perIn = null } = {}) {
  const per = perIn ?? (eqSide * lev) / 4; // nocional de la tanda por cartera
  let n = Math.min(ncand, Math.floor(per / minLeg + 1e-9));
  if (maxCoins > 0) n = Math.min(n, maxCoins);
  return n > 0 ? { n, legUsd: per / n, per } : { n: 0, legUsd: 0, per };
}
/** Nocional por cartera de la tanda nueva. Sin recarga: 1/4 de equity × LEV (regla del paper). Con recarga: lo que falta para que
 *  las tandas activas (othersPer = Σ monedas que entraron × pierna, nActive tandas) más la nueva sumen (nActive + 1)/4 de equity × LEV
 *  (equity × LEV con 3 activas), entre 1/8 y TANDA_RECARGA_MAX de equity × LEV: el dinero nuevo se opera al día siguiente y no en 4 días
 *  (doc 136). Al arrancar (sin tandas activas) es la misma 1/4 del paper. */
export function tandaPer(eqSide, othersPer, nActive = 3, { lev = CFG.lev, topup = CFG.topup, maxFrac = CFG.topupMax } = {}) {
  const full = eqSide * lev, base = full / 4;
  if (!topup) return { per: base, base, full, target: base * (Math.min(3, nActive) + 1), recarga: false };
  const target = base * (Math.min(3, nActive) + 1);
  const per = Math.min(Math.max(target - othersPer, base / 2), full * maxFrac);
  return { per, base, full, target, recarga: true };
}
/** Margen para la tanda: si una cartera no tiene el margen libre que pide la tanda, la otra le manda lo que le sobra. null si no hace falta. */
export function marginPlan(a, b, need) {
  for (const [w, me, ot, to] of [["L", a, b, "S"], ["S", b, a, "L"]]) {
    if (me.free >= need) continue;
    const spare = ot.free - need; // lo que la otra puede dar sin quedarse corta para su propia mitad de la tanda
    const usd = Math.floor(Math.min(need - me.free + 1, spare) * 100) / 100;
    if (usd >= 0.5) return { from: to, to: w, usd };
  }
  return null;
}
/** Las N monedas de la tanda: top TOP_PCT por volatilidad del universo, en orden de volatilidad. vols = [{coin, vol}]. */
export function pickCoins(vols, n, topPct = CFG.topPct) {
  const s = vols.filter((v) => v.vol != null).sort((a, b) => b.vol - a.vol);
  const top = s.slice(0, Math.ceil(s.length * topPct));
  return { top: top.map((v) => v.coin), coins: top.slice(0, n).map((v) => v.coin) };
}
/** Tamaño ≥ usd al precio px, redondeado hacia arriba al paso de la moneda. */
export function sizeUp(usd, px, szDec) { const q = 10 ** szDec; return Math.ceil((usd / px) * q - 1e-9) / q; }
/** Trailing de una pierna con el precio px: actualiza el pico y dice si cierra (solo en ganancia). side: 1 long, −1 short. */
export function trailStep(lot, px, trail = CFG.trail) {
  const peak = lot.side > 0 ? Math.max(lot.peak ?? lot.entry, px) : Math.min(lot.peak ?? lot.entry, px);
  const stop = lot.side > 0 ? peak * (1 - trail) : peak * (1 + trail);
  const armed = lot.side > 0 ? stop > lot.entry : stop < lot.entry;
  const hit = armed && (lot.side > 0 ? px <= stop : px >= stop);
  return { peak, stop, armed, hit };
}
/** Emparejar: la cartera más rica manda la mitad de la diferencia, sin pasar de su margen libre. null si no hace falta. */
export function equalizePlan(a, b, thr = CFG.eqThr) {
  const d = (a.eq - b.eq) / 2;
  if (Math.abs(d) * 2 < Math.max(thr, 0.01 * (a.eq + b.eq))) return null;
  const from = d > 0 ? "L" : "S", src = d > 0 ? a : b;
  const usd = Math.floor(Math.min(Math.abs(d), Math.max(0, src.free - 0.5)) * 100) / 100;
  return usd >= 0.5 ? { from, to: from === "L" ? "S" : "L", usd } : null;
}
/** Margen de emergencia (doc 141): si una cartera queda con margen < trig veces su mantenimiento — o si emparejar la equity la
 *  dejaría así —, la otra le manda lo necesario para que las dos queden con la misma razón margen/mantenimiento. En un apretón la
 *  cartera con piernas sueltas pide mucho más mantenimiento; igualar la equity la deja corta (en el backtest se liquidaba el 22 ago;
 *  igualando la razón, no). a = L, b = S: {eq, maint, free}. eqPlan = la transferencia de equity que se iba a hacer (o null). */
export function marginEqualizePlan(a, b, trig = CFG.emergX, eqPlan = null) {
  const r = (x) => (x.maint > 0 ? x.eq / x.maint : Infinity);
  let low = Math.min(r(a), r(b)) < trig;
  if (!low && eqPlan) { // ¿emparejar la equity dejaría una cartera bajo el umbral?
    const dL = eqPlan.from === "S" ? eqPlan.usd : -eqPlan.usd;
    low = Math.min(r({ eq: a.eq + dL, maint: a.maint }), r({ eq: b.eq - dL, maint: b.maint })) < trig;
  }
  const m = a.maint + b.maint;
  if (!low || !(m > 0)) return null;
  const d = (b.eq * a.maint - a.eq * b.maint) / m; // > 0: S → L
  const from = d > 0 ? "S" : "L", src = d > 0 ? b : a;
  const usd = Math.floor(Math.min(Math.abs(d), Math.max(0, src.free - 0.5)) * 100) / 100;
  if (usd < 0.5) return { none: true };
  const dL = from === "S" ? usd : -usd;
  return { from, to: from === "L" ? "S" : "L", usd, antes: { L: r(a), S: r(b) }, despues: { L: r({ eq: a.eq + dL, maint: a.maint }), S: r({ eq: b.eq - dL, maint: b.maint }) } };
}
/** Envío único a otro live: cuánto sale de cada cartera. Mitad y mitad; si una no alcanza, la otra cubre lo que pueda. Cada cartera
 *  conserva margen ≥ minX × mantenimiento y $1 libre. Centavos hacia abajo. */
export function envioPlan(a, b, usd, minX = 3) {
  const cap = (x) => Math.max(0, Math.min(x.free - 1, x.maint > 0 ? x.eq - minX * x.maint : x.eq - 1));
  const cL = cap(a), cS = cap(b), half = usd / 2;
  let L = Math.min(half, cL), S = Math.min(half, cS);
  let falta = usd - L - S;
  if (falta > 0) { const x = Math.min(falta, cL - L); L += x; falta -= x; S += Math.min(falta, cS - S); }
  const f = (x) => Math.floor(Math.max(0, x) * 100) / 100;
  L = f(L); S = f(S);
  return { L: L >= 1 ? L : 0, S: S >= 1 ? S : 0, total: (L >= 1 ? L : 0) + (S >= 1 ? S : 0), tope: { L: f(cL), S: f(cS) } };
}
/** Cómo mandar USDC de una cartera a otra según el modo de cada una (igual que server/cctphl.mjs). */
const UNI = (m) => m === "unifiedAccount" || m === "portfolioMargin";
export function sendPlan(meMode, destMode, dest, usd, usdcToken) {
  const amount = usd.toFixed(2);
  if (!UNI(meMode)) return { how: "usdSend", args: { destination: dest, amount } };
  return { how: "sendAsset", args: { destination: dest, sourceDex: "spot", destinationDex: UNI(destMode) ? "spot" : "", token: usdcToken, amount } };
}
/** Valor, margen libre y mantenimiento de una cartera (unificada: USDC spot total; estándar: perp). */
export function acct(ch, spotUsdc, mode) {
  const n = (x) => { const v = Number(x ?? 0); return Number.isFinite(v) ? v : 0; };
  const perp = n(ch?.marginSummary?.accountValue), used = n(ch?.marginSummary?.totalMarginUsed), maint = n(ch?.crossMaintenanceMarginUsed);
  if (UNI(mode) && spotUsdc) return { eq: spotUsdc.total, used, maint, free: Math.max(0, spotUsdc.total - spotUsdc.hold), unified: true };
  const spotFree = spotUsdc ? Math.max(0, spotUsdc.total - spotUsdc.hold) : 0; // USDC suelto en spot de una cuenta estándar
  return { eq: perp + spotFree, used, maint, free: n(ch?.withdrawable), spotFree, unified: false };
}
/** Movimiento de dinero que entra (+) o sale (−) de `me` desde fuera de la cartera (las transferencias L↔S no cuentan). */
export function ledgerMov(u, me, other) {
  const d = u?.delta ?? {}, ty = d.type, src = String(d.user ?? "").toLowerCase(), dst = String(d.destination ?? "").toLowerCase();
  const M = me.toLowerCase(), O = other.toLowerCase();
  let fee = Number(d.fee ?? 0), usd;
  if (ty === "deposit") usd = Number(d.usdc ?? 0);
  else if (ty === "withdraw") usd = -(Number(d.usdc ?? 0) + fee);
  else if (["send", "spotTransfer", "internalTransfer", "subAccountTransfer", "usdSend"].includes(ty)) {
    let amt;
    if (ty === "send") { amt = d.token === "USDC" ? Number(d.amount) : Number(d.usdcValue ?? 0); if (d.feeToken && d.feeToken !== "USDC") fee = 0; }
    else if (ty === "spotTransfer") amt = Number(d.usdcValue ?? 0);
    else amt = Number(d.usdc ?? d.amount ?? 0);
    if (src === dst) return null;
    if (dst === M) { if (src === O) return null; usd = amt; }
    else if (src === M) { if (dst === O) return { usd: -fee, interno: true }; usd = -(amt + fee); }
    else return null;
  } else return null;
  return Math.abs(usd) < 1e-9 ? null : { t: Number(u.time), hash: u.hash, tipo: ty, usd };
}
/** Siguiente hora de tanda (ms) después de `t`. */
export function nextTanda(t, hour = CFG.entryHour) { const d = new Date(t); const x = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hour); return x > t ? x : x + 24 * H; }
/** Lotes abiertos de una moneda en una cartera: tamaño total con signo. */
export const lotSum = (lots, coin, w) => lots.filter((l) => l.open && l.coin === coin && l.w === w).reduce((a, l) => a + l.side * l.sz, 0);

// ---------------------------------------------------------------- compresión (funciones puras; test-local/test_todaslive_comp.mjs)
const pstdev = (w) => { const m = w.reduce((a, b) => a + b, 0) / w.length; return Math.sqrt(w.reduce((a, b) => a + (b - m) ** 2, 0) / w.length); };
/** Velas de 15 min [{t, c, v}] → horas [{t (inicio), c (cierre de la última vela), vusd (Σ v·c)}], solo velas cerradas antes de `upTo`. */
export function hourlyOf(bars, upTo) {
  const m = new Map();
  for (const b of bars) { if (b.t + M15 > upTo) continue; const h = Math.floor(b.t / H) * H, p = m.get(h); m.set(h, { t: h, c: b.c, vusd: (p?.vusd ?? 0) + b.v * b.c }); }
  return [...m.values()].sort((a, b) => a.t - b.t);
}
/** Indicadores al cierre de la hora `hclose` (igual que build_ind del paper): bbp (percentil del ancho de Bollinger 20 en 168 h),
 * sig (σ diaria de retornos log de 1 h, 7 días) y volDia (mediana de 7 sumas de 24 h). null si falta historia. */
export function indAt(hours, hclose) {
  const i = hours.findIndex((h) => h.t === hclose - H); if (i < 0) return null;
  const c = hours.map((h) => h.c), out = { c: c[i] };
  const bbw = (j) => { if (j < 19) return null; const w = c.slice(j - 19, j + 1), m = w.reduce((a, b) => a + b, 0) / 20; return m > 0 ? (4 * pstdev(w)) / m : null; };
  if (i >= 187) { const win = []; for (let j = i - 167; j <= i; j++) win.push(bbw(j)); if (win.every((x) => x != null)) out.bbp = win.filter((x) => x < win[167]).length / 168; }
  if (i >= 168) {
    const rr = []; for (let j = i - 167; j <= i; j++) if (c[j - 1] > 0) rr.push(Math.log(c[j] / c[j - 1]));
    out.sig = rr.length > 10 ? pstdev(rr) * Math.sqrt(24) : 0;
    const days = []; for (let k = 0; k < 7; k++) { let s = 0; for (let j = i - 23 - 24 * k; j <= i - 24 * k; j++) s += hours[j].vusd; days.push(s); }
    days.sort((a, b) => a - b); out.volDia = days[3];
  }
  return out;
}
/** Universo de compresión: [{coin, lev, oi, ind}] → monedas que pasan los pisos, de mayor a menor σ. */
export function compUniverse(rows, { levMin = CFG.levMin, volMin = CFG.volMin, oiMin = CFG.oiMin, sigMin = CFG.sigMin } = {}) {
  return rows.filter((r) => r.ind && r.ind.sig != null && r.lev >= levMin && r.ind.volDia >= volMin && r.oi >= oiMin && r.ind.sig >= sigMin)
    .sort((a, b) => b.ind.sig - a.ind.sig).map((r) => r.coin);
}
/** Pierna de compresión: LEG_PCT del valor total; 0 si queda bajo el mínimo por orden. */
export function compLeg(eqTotal, { legPct = CFG.legPct, minLeg = CFG.minLeg } = {}) { const u = eqTotal * legPct; return u >= minLeg ? u : 0; }
/** Piramide: ¿la última hora cerrada cruzó a favor de la media de Bollinger (20 velas de 1 h)? hours = [{t, c}] cerradas, en orden.
 *  Igual que el paper: largo si la hora anterior cerró ≤ su media y la última cerró > su media; corto al revés. null si no cruza. */
export function midCross(hours, side) {
  if (!hours || hours.length < 21) return null;
  const c = hours.map((h) => h.c), n = c.length;
  const mid = (i) => c.slice(i - 19, i + 1).reduce((a, b) => a + b, 0) / 20;
  const m1 = mid(n - 1), m0 = mid(n - 2), p0 = c[n - 2], p1 = c[n - 1];
  const ok = side > 0 ? p0 <= m0 && p1 > m1 && m0 < p1 : p0 >= m0 && p1 < m1 && m0 > p1;
  return ok ? { c: p1, mid: m1, prev: p0, prevMid: m0 } : null;
}
/** ¿Cabe una pierna más de `add` en una cartera con nocional `ntl` y valor `eq` sin pasar de `cap` veces? */
export const fitsCap = (ntl, add, eq, cap = CFG.useCap) => eq > 0 && ntl + add <= cap * eq + 1e-9;
/** Última hora de universo (cierre de la hora ENTRY_HOUR_UTC) en o antes de `hclose`. */
export function lastUniHour(hclose, hour = CFG.entryHour) { const d = new Date(hclose); let x = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hour); return x <= hclose ? x : x - 24 * H; }

// ---------------------------------------------------------------- bot
export class Todas {
  constructor() {
    const pk = process.env.PRIVATE_KEY;
    if (!pk && CFG.live) throw new Error("falta PRIVATE_KEY");
    // en ensayo sin llave: carteras al azar (no tienen dinero ni lo tendrán; solo para que el bot lea algo)
    this.wal = pk ? { L: new ethers.Wallet(deriveKey(pk, `${CFG.label}-long`)), S: new ethers.Wallet(deriveKey(pk, `${CFG.label}-short`)) } : { L: ethers.Wallet.createRandom(), S: ethers.Wallet.createRandom() };
    this.addr = { L: this.wal.L.address, S: this.wal.S.address };
    this.t = new HttpTransport({ timeout: 20_000 });
    this.info = new InfoClient({ transport: this.t });
    this.ex = { L: new ExchangeClient({ transport: this.t, wallet: this.wal.L }), S: new ExchangeClient({ transport: this.t, wallet: this.wal.S }) };
    this.meta = null; this.busy = false; this.state = null; this.levSet = new Set(); this.modes = {};
    fs.mkdirSync(CFG.data, { recursive: true });
    this.file = `${CFG.data}/estado.json`;
    this.s = fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, "utf8")) : { lots: [], tandas: [], ops: {}, cierres: [], transfers: 0, nextId: 1, startMs: null, ledger: { L: [], S: [] }, lastSummary: 0, lastEq: 0, maxOpen: 0, minRatio: null, liq: 0, omitidas: 0 };
    this.s.comp ??= { lastHour: 0, uniHour: 0, universo: [], entradas: 0, senales: 0, sinCupo: 0, simFees: 0, maxUse: { L: 0, S: 0 } };
    this.bars = new Map(); // compresión: moneda → velas de 15 min [{t, c, v}]
  }
  save() { fs.writeFileSync(`${this.file}.tmp`, J(this.s)); fs.renameSync(`${this.file}.tmp`, this.file); }
  async loadMeta() {
    const [m, sm] = await Promise.all([this.info.meta(), this.info.spotMeta()]);
    this.meta = new Map(m.universe.map((u, i) => [u.name, { id: i, szDec: u.szDecimals, maxLev: u.maxLeverage, delisted: !!u.isDelisted }]));
    const u = sm.tokens.find((x) => x.name === "USDC"); this.usdcToken = u ? `${u.name}:${u.tokenId}` : "USDC";
  }
  async mode(w) {
    const c = this.modes[w]; if (c && Date.now() - c.at < 600_000) return c.v;
    let v = null; try { const j = await this.info.userAbstraction({ user: this.addr[w] }); v = typeof j === "string" ? j : null; } catch { v = null; }
    if (v) this.modes[w] = { v, at: Date.now() };
    return v ?? c?.v ?? null;
  }
  async readW(w) {
    const [ch, spot, mode] = await Promise.all([this.info.clearinghouseState({ user: this.addr[w] }), this.info.spotClearinghouseState({ user: this.addr[w] }).catch(() => null), this.mode(w)]);
    const pos = new Map();
    for (const a of ch.assetPositions) { const p = a.position; if (Number(p.szi) !== 0) pos.set(p.coin, { szi: Number(p.szi), entry: Number(p.entryPx), upnl: Number(p.unrealizedPnl) }); }
    const usdc = (spot?.balances ?? []).find((b) => b.coin === "USDC");
    return { pos, mode, ...acct(ch, usdc ? { total: Number(usdc.total), hold: Number(usdc.hold) } : null, mode) };
  }
  async order(w, coin, isBuy, sz, px, reduceOnly = false) {
    const m = this.meta.get(coin);
    const o = { a: m.id, b: isBuy, p: formatPrice(String(px), m.szDec), s: formatSize(String(sz), m.szDec), r: reduceOnly, t: { limit: { tif: "Ioc" } } };
    const r = await this.ex[w].order({ orders: [o], grouping: "na" });
    const st = r.response.data.statuses[0];
    if (st?.error) throw new Error(st.error);
    return st?.filled ? { sz: Number(st.filled.totalSz), px: Number(st.filled.avgPx) } : { sz: 0, px: null };
  }
  async setLev(w, coin) {
    const k = `${w}:${coin}`; if (this.levSet.has(k) || !CFG.live) return;
    const m = this.meta.get(coin); await this.ex[w].updateLeverage({ asset: m.id, isCross: true, leverage: Math.min(CFG.lev, m.maxLev) }); this.levSet.add(k);
  }
  async send(from, to, usd, why) {
    const plan = sendPlan(await this.mode(from), await this.mode(to), this.addr[to], usd, this.usdcToken);
    if (!CFG.live) { log(`TODAS (simulado) TRANSFER $${usd.toFixed(2)} ${from}→${to} (${why})`); return false; }
    if (plan.how === "usdSend") await this.ex[from].usdSend(plan.args); else await this.ex[from].sendAsset(plan.args);
    this.s.transfers++; log(`TODAS TRANSFER $${usd.toFixed(2)} ${from}→${to} (${why}) · ${plan.how}`);
    return true;
  }
  /** Envío único (ENVIAR_*) a la cartera de longs de otro live derivado de la misma llave. true = mandó algo. */
  async envioUnico(st) {
    const { label, usd, id, minX } = CFG.envio;
    const pk = process.env.PRIVATE_KEY;
    if (!label || label === CFG.label || !pk) { log(`TODAS ERROR envío ${id}: etiqueta "${label}" no válida`); return false; }
    const dest = new ethers.Wallet(deriveKey(pk, `${label}-long`)).address;
    if ([this.addr.L, this.addr.S].some((a) => a.toLowerCase() === dest.toLowerCase())) { log(`TODAS ERROR envío ${id}: el destino es una cartera propia`); return false; }
    const plan = envioPlan(st.L, st.S, usd, minX);
    const info = { id, a: `${label}-long`, destino: dest, pedido: usd, L: plan.L, S: plan.S, total: r6(plan.total), tope: plan.tope, min_x: minX,
      margen_vs_mant_antes: { L: r6(st.L.maint > 0 ? st.L.eq / st.L.maint : 0), S: r6(st.S.maint > 0 ? st.S.eq / st.S.maint : 0) } };
    if (!CFG.live) { log(`TODAS (simulado) ENVIO ${J(info)}`); return false; }
    this.s.envios = [...(this.s.envios ?? []), id]; this.save(); // marcado antes de mandar: nunca se repite, aunque el proceso caiga a medias
    if (!(plan.total >= 1)) { log(`TODAS ENVIO OMITIDO ${J(info)} (sin margen que sobre)`); return false; }
    let destMode = null; try { const j = await this.info.userAbstraction({ user: dest }); destMode = typeof j === "string" ? j : null; } catch { destMode = null; }
    const hecho = {};
    for (const w of ["L", "S"]) {
      if (!(plan[w] >= 1)) continue;
      const sp = sendPlan(await this.mode(w), destMode, dest, plan[w], this.usdcToken);
      try { if (sp.how === "usdSend") await this.ex[w].usdSend(sp.args); else await this.ex[w].sendAsset(sp.args); hecho[w] = plan[w]; }
      catch (e) { log(`TODAS ERROR envío ${id} desde ${w}: ${e.message}`); }
    }
    log(`TODAS ENVIO HECHO ${J({ ...info, mandado: hecho })}`);
    return Object.keys(hecho).length > 0;
  }
  /** USDC suelto en el spot de una cartera estándar → su perp (el dinero que llega por sendAsset a spot). */
  async sweepSpot(w, a) {
    if (a.unified || !(a.spotFree > 0.5) || !CFG.live) return;
    await this.ex[w].usdClassTransfer({ amount: (Math.floor(a.spotFree * 100) / 100).toFixed(2), toPerp: true });
    log(`TODAS ${w}: pasé $${a.spotFree.toFixed(2)} de spot a perp`);
  }

  /** Precio medio de ahora (no el de la lectura del inicio del ciclo, que en una tanda tiene ≈ 2 min por el escaneo de volatilidad). */
  async freshPx(coin, fallback) {
    if (!CFG.live) return Number(fallback);
    try { const p = Number((await this.info.allMids())[coin]); if (p > 0) return p; } catch (e) { log(`TODAS ERROR precio ${coin}: ${e.message}`); }
    return Number(fallback);
  }
  /** Orden IOC con reintentos: cada intento vuelve a leer el precio y pone el límite a ±mult·SLIP de ese precio. */
  async orderRetry(w, coin, isBuy, sz, refPx, mult, reduceOnly, label) {
    let lastErr = null;
    for (let i = 0; i < CFG.retries; i++) {
      const px = i === 0 && refPx > 0 ? refPx : await this.freshPx(coin, refPx);
      try {
        const f = await this.order(w, coin, isBuy, sz, isBuy ? px * (1 + mult * CFG.slip) : px * (1 - mult * CFG.slip), reduceOnly);
        if (f.sz > 0) { if (i > 0) log(`TODAS REINTENTO ${label} ${coin} ${w}: entró al intento ${i + 1}`); return f; }
        lastErr = new Error("sin llenado");
      } catch (e) { lastErr = e; }
      log(`TODAS ERROR ${label} ${coin} ${w} (intento ${i + 1} de ${CFG.retries}): ${lastErr.message}`);
      if (i + 1 < CFG.retries) await new Promise((r) => setTimeout(r, 800));
    }
    return { sz: 0, px: null, err: lastErr };
  }
  async openLeg(w, coin, side, usd, refPx, fixedSz = null) {
    const m = this.meta.get(coin), px = Number(refPx);
    const sz = fixedSz ?? sizeUp(usd, px, m.szDec); // el short lleva exactamente el tamaño del long (mismo nocional, sin redondeo extra)
    if (!CFG.live) return { sz, px, sim: true };
    await this.setLev(w, coin);
    return this.orderRetry(w, coin, side > 0, sz, px, 1, false, "entrada");
  }
  /** Abre una operación (long en L, short en S). Si una pierna no entra, cierra la otra (nunca queda una sola sin querer). */
  async openOp(coin, tanda, usd, mids, why, deadline = null) {
    const m = this.meta.get(coin), px = Number(mids[coin]);
    if (!m || m.delisted || !(px > 0)) { this.s.omitidas++; log(`TODAS OMITE ${coin}: sin precio o fuera de Hyperliquid`); return false; }
    if (sizeUp(usd, px, m.szDec) * px > usd * 2) { this.s.omitidas++; log(`TODAS OMITE ${coin}: el paso de tamaño deja la pierna en más del doble de $${usd.toFixed(2)}`); return false; }
    let a = null, b = null;
    const px0 = await this.freshPx(coin, px); // precio de este momento, no el del inicio del ciclo
    try { a = await this.openLeg("L", coin, 1, usd, px0); } catch (e) { log(`TODAS ERROR entrada ${coin} L: ${e.message}`); }
    if (!(a?.sz > 0)) { this.s.omitidas++; log(`TODAS OMITE ${coin}: el long no entró`); return false; }
    // el corto toma como referencia el precio al que llenó el largo (lo más fresco que hay); los reintentos leen el precio de nuevo
    try { b = await this.openLeg("S", coin, -1, a.sz * a.px, a.px, a.sz); } catch (e) { log(`TODAS ERROR entrada ${coin} S: ${e.message}`); }
    const op = `${tanda.id}:${coin}:${this.s.nextId++}`, t = Date.now();
    if (!(b?.sz > 0)) {
      this.s.omitidas++; log(`TODAS OMITE ${coin}: el short no entró; cierro el long`);
      if (!CFG.live) return false;
      const c = await this.orderRetry("L", coin, false, a.sz, await this.freshPx(coin, a.px), 2, true, "cerrar long suelto");
      const left = r6(a.sz - (c.sz || 0));
      if (left * a.px >= 0.01) {
        // no se pudo cerrar: queda como lote del bot (trailing y plazo lo manejan) y se avisa; nunca queda una pierna sin dueño
        this.s.lots.push({ op, coin, w: "L", side: 1, sz: left, entry: a.px, peak: a.px, t, tanda: tanda.id, open: true, suelto: true, ...(deadline ? { deadline } : {}) });
        this.s.ops[op] = { coin, tanda: tanda.id, usd, t, reopen_at: null };
        log(`TODAS SUELTO ${coin} L ${J({ op, sz: left, entrada: a.px, motivo: "no se pudo cerrar el largo tras fallar el corto; lo maneja el bot como lote" })}`);
      }
      return false;
    }
    const dl = deadline ? { deadline } : {};
    this.s.lots.push({ op, coin, w: "L", side: 1, sz: a.sz, entry: a.px, peak: a.px, t, tanda: tanda.id, open: true, base: r6(a.sz * a.px), adds: 0, ...dl });
    this.s.lots.push({ op, coin, w: "S", side: -1, sz: b.sz, entry: b.px, peak: b.px, t, tanda: tanda.id, open: true, base: r6(b.sz * b.px), adds: 0, ...dl });
    if (ENSAYO()) this.s.comp.simFees += 2 * a.sz * a.px * CFG.fee;
    this.s.ops[op] = { coin, tanda: tanda.id, usd, t, reopen_at: null };
    log(`TODAS ENTRADA ${coin} ${J({ op, why, tanda: tanda.id, long: { sz: a.sz, px: a.px }, short: { sz: b.sz, px: b.px }, nocional: r6(a.sz * a.px), simulado: !CFG.live })}`);
    return true;
  }
  /** Cierra un lote (reduce-only de su tamaño). true si quedó cerrado. */
  async closeLot(l, motivo, mids) {
    const px = Number(mids[l.coin]);
    let f = { sz: l.sz, px };
    if (CFG.live) {
      f = await this.orderRetry(l.w, l.coin, l.side < 0, l.sz, await this.freshPx(l.coin, px), 2, true, `cierre (${motivo})`);
      if (!(f.sz > 0)) return false;
    }
    const sz = Math.min(f.sz, l.sz), pnl = (f.px - l.entry) * sz * l.side;
    if (ENSAYO()) this.s.comp.simFees += sz * f.px * CFG.fee;
    l.sz = r6(l.sz - sz);
    const done = l.sz * f.px < 0.01 || l.sz <= 0;
    if (done) { l.open = false; l.salida = f.px; l.salida_t = Date.now(); l.motivo = motivo; }
    const row = { op: l.op, moneda: l.coin, cartera: l.w, lado: l.side > 0 ? "long" : "short", entrada: l.entry, salida: f.px, sz, motivo, pnl_bruto_usd: r6(pnl), horas: r6((Date.now() - l.t) / H), simulado: !CFG.live };
    this.s.cierres.push(row); if (this.s.cierres.length > 3000) this.s.cierres.splice(0, this.s.cierres.length - 3000);
    log(`TODAS CIERRE ${l.coin} ${l.w} ${motivo} ${J(row)}`);
    return done;
  }

  /** Cierra a mercado (reduce-only) lo que Hyperliquid tiene de más frente a los lotes. Avisa una vez por moneda y tamaño. */
  async closeOrphans(mids) {
    if (!CFG.live) return;
    this.s.huerfanas ??= 0; this.s.orphanSeen ??= {};
    for (const o of this.orphans ?? []) {
      const k = `${o.w}:${o.coin}:${o.sz}`, px = Number(mids[o.coin]);
      if (!this.s.orphanSeen[k]) { this.s.orphanSeen[k] = Date.now(); log(`TODAS HUERFANA ${o.coin} ${o.w} ${J({ sz: o.sz, lado: o.side > 0 ? "long" : "short", usd: r6(o.sz * px), signos_distintos: o.signos_distintos, cerrar: CFG.orphanClose })}`); }
      if (!CFG.orphanClose || o.signos_distintos) continue;
      if (o.sz * px < 10) { continue; } // Hyperliquid pide $10 por orden
      const f = await this.orderRetry(o.w, o.coin, o.side < 0, o.sz, await this.freshPx(o.coin, px), 2, true, "cerrar huérfana");
      if (f.sz > 0) { this.s.huerfanas++; log(`TODAS HUERFANA CERRADA ${o.coin} ${o.w} ${J({ sz: f.sz, px: f.px })}`); delete this.s.orphanSeen[k]; }
    }
  }
  /** Lotes contra Hyperliquid: si la posición real es menor, los lotes más viejos se dan por cerrados fuera del bot. */
  reconcile(st) {
    if (!CFG.live) return;
    for (const w of ["L", "S"]) {
      const coins = new Set(this.s.lots.filter((l) => l.open && l.w === w).map((l) => l.coin));
      for (const coin of coins) {
        const want = lotSum(this.s.lots, coin, w), have = st[w].pos.get(coin)?.szi ?? 0;
        if (Math.abs(have) + 1e-9 >= Math.abs(want) && Math.sign(have) === Math.sign(want)) continue;
        let gap = Math.abs(want) - (Math.sign(have) === Math.sign(want) ? Math.abs(have) : 0);
        log(`TODAS DESCUADRE ${coin} ${w}: lotes ${r6(want)} vs Hyperliquid ${have} · ajusto los lotes`);
        for (const l of this.s.lots.filter((x) => x.open && x.w === w && x.coin === coin).sort((a, b) => a.t - b.t)) {
          if (gap <= 1e-12) break;
          const c = Math.min(gap, l.sz); l.sz = r6(l.sz - c); gap -= c;
          if (l.sz <= 1e-12) { l.open = false; l.motivo = "fuera del bot"; l.salida_t = Date.now(); this.s.liq++; }
        }
      }
    }
    // al revés: Hyperliquid tiene MÁS que los lotes (pierna huérfana, sin dueño en el bot)
    this.orphans = [];
    for (const w of ["L", "S"]) {
      for (const [coin, p] of st[w].pos) {
        const want = lotSum(this.s.lots, coin, w), have = p.szi;
        const extra = Math.sign(have) === Math.sign(want) || want === 0 ? Math.abs(have) - Math.abs(want) : Math.abs(have);
        if (extra <= 1e-9) continue;
        this.orphans.push({ w, coin, sz: r6(extra), side: Math.sign(have), signos_distintos: want !== 0 && Math.sign(have) !== Math.sign(want) });
      }
    }
  }

  async readBoth(mids) {
    if (ENSAYO()) return this.virtual(mids);
    return Promise.all([this.readW("L"), this.readW("S")]);
  }
  async newTanda(now, st, mids, why) {
    // 1) primero lo que vence: las operaciones de la tanda de hace 96 h liberan su margen antes de abrir (Jose 25 dic: "Ordenar la tanda")
    const soon = now + CFG.expireWin;
    let cerradas = 0;
    for (const l of this.s.lots.filter((x) => x.open)) {
      const dl = l.deadline ?? this.s.tandas.find((t) => t.id === l.tanda)?.deadline;
      if (dl && dl <= soon) { if (await this.closeLot(l, `plazo ${CFG.holdH} h`, mids)) cerradas++; }
    }
    if (cerradas) { [st.L, st.S] = await this.readBoth(mids); log(`TODAS TANDA ORDEN: cerré ${cerradas} piernas que vencían antes de abrir la tanda`); }
    // 1b) envío único a otro live (Jose 29 dic: "Partir Tijera en dos"): con el margen que liberó lo vencido, antes de medir la tanda
    if (CFG.envio.usd > 0 && CFG.envio.id && !(this.s.envios ?? []).includes(CFG.envio.id)) {
      try { if (await this.envioUnico(st)) [st.L, st.S] = await this.readBoth(mids); } catch (e) { log(`TODAS ERROR envío ${CFG.envio.id}: ${e.message}`); }
    }
    // 2) tamaño: con recarga, lo que falta para que las tandas activas sumen equity × LEV
    const eqSide = (st.L.eq + st.S.eq) / 2;
    const activas = this.s.tandas.filter((t) => t.deadline > soon);
    const othersPer = activas.reduce((acc, t) => acc + (t.entered ?? t.coins.length) * t.legUsd, 0);
    const tp = tandaPer(eqSide, othersPer, activas.length);
    const uni = [...this.meta].filter(([, m]) => !m.delisted && m.maxLev >= CFG.levMin).map(([c]) => c);
    const vols = [];
    for (const coin of uni) {
      try { const cs = await this.info.candleSnapshot({ coin, interval: "1h", startTime: now - 169 * H, endTime: now }); vols.push({ coin, vol: volOf(cs.filter((x) => x.T < now).map((x) => Number(x.c))) }); }
      catch (e) { vols.push({ coin, vol: null }); }
      await new Promise((r) => setTimeout(r, Number(process.env.VOL_PAUSE_MS ?? 1200))); // límite de peticiones de Hyperliquid
    }
    const ncand = Math.ceil(vols.filter((v) => v.vol != null).length * CFG.topPct);
    let plan = tandaPlan(eqSide, ncand, { per: tp.per });
    // 3) margen: que las dos carteras tengan el libre que pide la tanda completa (la que sobra le pasa a la otra); si aun así no
    //    alcanza, se achica la pierna para que entren todas las monedas (el paper siempre entra con las 27)
    if (CFG.live && plan.n > 0) {
      [st.L, st.S] = await this.readBoth(mids);
      const need = (plan.per / CFG.lev) * 1.05 + 1;
      const mp = marginPlan(st.L, st.S, need);
      if (mp) {
        try { await this.send(mp.from, mp.to, mp.usd, "margen para la tanda"); await new Promise((r) => setTimeout(r, 3000)); [st.L, st.S] = await this.readBoth(mids); }
        catch (e) { log(`TODAS ERROR transfer: ${e.message}`); }
      }
      const free = Math.min(st.L.free, st.S.free);
      if (free < need) {
        const per2 = Math.max(0, ((free - 1) / 1.05) * CFG.lev);
        const p2 = tandaPlan(eqSide, ncand, { per: per2 });
        log(`TODAS TANDA AJUSTE ${J({ pedido_por_cartera: r6(plan.per), cabe_por_cartera: r6(per2), libre: { L: r6(st.L.free), S: r6(st.S.free) }, monedas: p2.n, usd_por_pierna: r6(p2.legUsd) })}`);
        plan = p2;
      }
    }
    const { top, coins } = pickCoins(vols, plan.n);
    const tanda = { id: new Date(now).toISOString().slice(0, 13), t: now, deadline: now + CFG.holdH * H, coins, legUsd: plan.legUsd, eqSide, entered: 0 };
    this.s.tandas.push(tanda); if (this.s.tandas.length > 60) this.s.tandas.splice(0, this.s.tandas.length - 60);
    mids = (await this.info.allMids().catch(() => null)) ?? mids; // el escaneo tarda ≈ 2 min: precios nuevos antes de las órdenes
    log(`TODAS TANDA ${J({ id: tanda.id, why, monedas: coins, n: plan.n, usd_por_pierna: r6(plan.legUsd), equity_por_cartera: r6(eqSide), universo: uni.length, top: top.length, vence: new Date(tanda.deadline).toISOString(), recarga: tp.recarga, nocional_tanda_por_cartera: r6(plan.n * plan.legUsd), otras_tandas_por_cartera: r6(othersPer), objetivo_por_cartera: r6(tp.target), cerradas_antes: cerradas })}`);
    for (const coin of coins) {
      const need = (plan.legUsd / CFG.lev) * 1.05;
      if (CFG.live && (st.L.free < need || st.S.free < need)) { this.s.omitidas++; log(`TODAS OMITE ${coin}: sin margen libre (L $${st.L.free.toFixed(2)}, S $${st.S.free.toFixed(2)})`); continue; }
      if (await this.openOp(coin, tanda, plan.legUsd, mids, "tanda")) { tanda.entered++; st.L.free -= plan.legUsd / CFG.lev; st.S.free -= plan.legUsd / CFG.lev; }
    }
    if (tanda.entered < coins.length) log(`TODAS TANDA INCOMPLETA ${J({ id: tanda.id, entraron: tanda.entered, de: coins.length })}`);
    this.save();
  }

  async refreshLedger() {
    if (Date.now() - (this.s.ledgerAt ?? 0) < 600_000) return;
    this.s.ledgerAt = Date.now();
    for (const [w, o] of [["L", "S"], ["S", "L"]]) {
      const ups = (await this.info.userNonFundingLedgerUpdates({ user: this.addr[w], startTime: 0 }).catch(() => null)) ?? [];
      const seen = new Set(this.s.ledger[w].map((m) => `${m.hash}:${m.usd}`));
      for (const u of ups) {
        const m = ledgerMov(u, this.addr[w], this.addr[o]);
        if (!m || m.interno || seen.has(`${m.hash}:${m.usd}`)) continue;
        this.s.ledger[w].push(m); seen.add(`${m.hash}:${m.usd}`);
        this.s.startMs ??= m.t;
        log(`TODAS ${m.usd > 0 ? "DEPOSITO +" : "RETIRO -"}$${Math.abs(m.usd).toFixed(2)} a ${w} (${m.tipo}) · metido ahora $${this.metido().toFixed(2)}`);
      }
    }
    this.save();
  }
  /** Ensayo: carteras virtuales con el capital de ENSAYO_CAPITAL_USD (mitad y mitad, como el paper al emparejar). */
  virtual(mids) {
    const real = this.s.cierres.reduce((a, c) => a + c.pnl_bruto_usd, 0) - this.s.comp.simFees;
    const open = this.s.lots.filter((l) => l.open);
    const up = (w) => open.filter((l) => l.w === w).reduce((a, l) => a + (Number(mids[l.coin] ?? l.entry) - l.entry) * l.sz * l.side, 0);
    const ntl = (w) => open.filter((l) => l.w === w).reduce((a, l) => a + l.sz * Number(mids[l.coin] ?? l.entry), 0);
    const tot = CFG.ensayoCap + real + up("L") + up("S");
    const mk = (w) => { const lots = open.filter((l) => l.w === w), pos = new Map();
      for (const l of lots) { const p = pos.get(l.coin) ?? { szi: 0, entry: l.entry, upnl: 0 }; p.szi += l.side * l.sz; p.upnl += (Number(mids[l.coin] ?? l.entry) - l.entry) * l.sz * l.side; pos.set(l.coin, p); }
      return { pos, mode: "ensayo", eq: tot / 2, used: ntl(w) / CFG.lev, maint: 0, free: Math.max(0, tot / 2 - ntl(w) / CFG.lev), unified: false, virtual: true }; };
    return [mk("L"), mk("S")];
  }
  /** Compresión: velas de 15 min de una moneda al día (las primeras, 9 días; después solo las nuevas). */
  async updBars(coin, now) {
    const cur = this.bars.get(coin) ?? [];
    const from = cur.length ? cur.at(-1).t : now - 9 * 24 * H;
    const d = await this.info.candleSnapshot({ coin, interval: "15m", startTime: from, endTime: now });
    const nb = d.map((x) => ({ t: Number(x.t), c: Number(x.c), v: Number(x.v) }));
    while (cur.length && nb.length && cur.at(-1).t >= nb[0].t) cur.pop();
    const all = [...cur, ...nb]; if (all.length > 1000) all.splice(0, all.length - 1000);
    this.bars.set(coin, all);
    await new Promise((r) => setTimeout(r, Number(process.env.VOL_PAUSE_MS ?? 600)));
  }
  /** Compresión: universo con los indicadores al cierre de la última hora de universo (como el paper). */
  async compUniverse(hclose, now) {
    const [m, ctx] = await this.info.metaAndAssetCtxs();
    const rows0 = m.universe.map((u, i) => ({ coin: u.name, lev: u.maxLeverage, delisted: !!u.isDelisted, px: Number(ctx[i]?.markPx ?? 0), oi: Number(ctx[i]?.openInterest ?? 0) * Number(ctx[i]?.markPx ?? 0), dayVol: Number(ctx[i]?.dayNtlVlm ?? 0) }))
      .filter((r) => !r.delisted && r.lev >= CFG.levMin && r.dayVol >= CFG.volMin * 0.3); // candidatos, igual que el paper
    const uh = lastUniHour(hclose);
    for (const r of rows0) {
      try { await this.updBars(r.coin, now); r.ind = indAt(hourlyOf(this.bars.get(r.coin), uh), uh); } catch (e) { r.ind = null; log(`TODAS ERROR velas ${r.coin}: ${e.message}`); }
    }
    this.cand = rows0.map((r) => r.coin);
    const uni = compUniverse(rows0);
    this.s.comp.universo = uni; this.s.comp.uniHour = uh;
    log(`TODAS UNIVERSO ${J({ hora: new Date(uh).toISOString(), n: uni.length, monedas: uni, candidatos: rows0.length })}`);
  }
  /** Compresión: al cierre de cada hora (20 s después), revisa el universo y abre donde el ancho de Bollinger está comprimido. */
  async compStep(now, st, mids) {
    const hclose = Math.floor(now / H) * H;
    if (now < hclose + 20_000 || this.s.comp.lastHour >= hclose) return;
    const funded = ENSAYO() || st.L.eq + st.S.eq >= CFG.minEq;
    if (!funded) return;
    if (!this.cand || lastUniHour(hclose) > this.s.comp.uniHour) await this.compUniverse(hclose, now);
    this.s.comp.lastHour = hclose;
    const open = () => this.s.lots.filter((l) => l.open);
    const ntl = (w) => open().filter((l) => l.w === w).reduce((a, l) => a + l.sz * Number(mids[l.coin] ?? l.entry), 0);
    const ratio = (a) => (a.maint > 0 ? a.eq / a.maint : Infinity);
    const sig = [];
    for (const coin of this.s.comp.universo) {
      try { await this.updBars(coin, now); } catch (e) { log(`TODAS ERROR velas ${coin}: ${e.message}`); continue; }
      const ind = indAt(hourlyOf(this.bars.get(coin), hclose), hclose);
      if (ind?.bbp != null && ind.bbp <= CFG.bbPct) sig.push({ coin, bbp: ind.bbp, c: ind.c });
    }
    mids = (await this.info.allMids().catch(() => null)) ?? mids;
    if (ENSAYO()) [st.L, st.S] = this.virtual(mids);
    for (const s of sig) {
      const busy = open().some((l) => l.coin === s.coin), nops = new Set(open().map((l) => l.op)).size;
      if (busy) continue; // una operación por moneda: no cuenta como señal
      this.s.comp.senales++;
      const leg = compLeg(st.L.eq + st.S.eq);
      let why = null;
      if (nops >= CFG.maxOps) why = `máximo de ${CFG.maxOps} operaciones`;
      else if (!leg) why = `pierna bajo $${CFG.minLeg}`;
      else if (!fitsCap(ntl("L"), leg, st.L.eq) || !fitsCap(ntl("S"), leg, st.S.eq)) why = `pasaría de ${CFG.useCap}x (L ${(ntl("L") / st.L.eq).toFixed(2)}x, S ${(ntl("S") / st.S.eq).toFixed(2)}x)`;
      else if (Math.min(ratio(st.L), ratio(st.S)) < CFG.openFloor) why = `margen bajo (${Math.min(ratio(st.L), ratio(st.S)).toFixed(2)} × mantenimiento)`;
      else if (CFG.live) { const lev = Math.min(CFG.lev, this.meta.get(s.coin)?.maxLev ?? CFG.lev), need = (leg / lev) * 1.05; if (st.L.free < need || st.S.free < need) why = "sin margen libre"; }
      log(`TODAS SENAL ${s.coin} ${J({ hora: new Date(hclose).toISOString(), bbp: r6(s.bbp), cierre: s.c, pierna_usd: r6(leg), entra: !why, motivo: why })}`);
      if (why) { this.s.comp.sinCupo++; this.s.omitidas++; continue; }
      const tanda = { id: new Date(hclose).toISOString().slice(0, 13) };
      if (await this.openOp(s.coin, tanda, leg, mids, "compresión", Date.now() + CFG.holdH * H)) {
        this.s.comp.entradas++;
        if (ENSAYO()) [st.L, st.S] = this.virtual(mids); else { const lev = Math.min(CFG.lev, this.meta.get(s.coin)?.maxLev ?? CFG.lev); st.L.free -= leg / lev; st.S.free -= leg / lev; }
      }
    }
    for (const w of ["L", "S"]) if (st[w].eq > 0) this.s.comp.maxUse[w] = Math.max(this.s.comp.maxUse[w], ntl(w) / st[w].eq);
    this.save();
  }
  /** Compresión live: si una cartera queda con margen < MARGEN_BAJAR_X veces el mantenimiento, cierra su pierna que más pierde. */
  async marginCut(st, mids) {
    for (const w of ["L", "S"]) {
      const a = st[w]; if (!(a.maint > 0) || a.eq / a.maint >= CFG.cutFloor) continue;
      const lots = this.s.lots.filter((l) => l.open && l.w === w).map((l) => ({ l, u: (Number(mids[l.coin] ?? l.entry) - l.entry) * l.sz * l.side })).sort((x, y) => x.u - y.u);
      if (!lots.length) continue;
      log(`TODAS MARGEN BAJO ${w} ${J({ margen_vs_mant: r6(a.eq / a.maint), cierro: lots[0].l.coin, pnl_usd: r6(lots[0].u) })}`);
      await this.closeLot(lots[0].l, "margen bajo", mids);
    }
  }
  /** Piramide: al cierre de cada hora (20 s después), añade a las piernas en ganancia que cruzaron a su favor la media de Bollinger. */
  async addStep(now, st, mids) {
    const hclose = Math.floor(now / H) * H;
    this.s.pir ??= { lastHour: 0, anadidos: 0, omitidos: 0, usd: 0 };
    if (now < hclose + 20_000 || this.s.pir.lastHour >= hclose) return;
    this.s.pir.lastHour = hclose;
    const lots = this.s.lots.filter((l) => l.open && l.base > 0 && (l.adds ?? 0) < CFG.adds.length);
    if (!lots.length) { this.save(); return; }
    const hrs = new Map();
    for (const coin of new Set(lots.map((l) => l.coin))) {
      try {
        const cs = await this.info.candleSnapshot({ coin, interval: "1h", startTime: hclose - 24 * H, endTime: hclose });
        hrs.set(coin, cs.map((x) => ({ t: Number(x.t), c: Number(x.c) })).filter((x) => x.t + H <= hclose).sort((a, b) => a.t - b.t));
      } catch (e) { log(`TODAS ERROR velas ${coin}: ${e.message}`); }
      await new Promise((r) => setTimeout(r, Number(process.env.VOL_PAUSE_MS ?? 600)));
    }
    mids = (await this.info.allMids().catch(() => null)) ?? mids;
    if (ENSAYO()) [st.L, st.S] = this.virtual(mids); else [st.L, st.S] = await this.readBoth(mids);
    const ntl = (w) => this.s.lots.filter((l) => l.open && l.w === w).reduce((a, l) => a + l.sz * Number(mids[l.coin] ?? l.entry), 0);
    for (const l of lots) {
      const x = midCross(hrs.get(l.coin), l.side);
      if (!x || !((x.c - l.entry) * l.side > 0)) continue; // como el paper: cruce a favor y la pierna en ganancia al cierre de la hora
      const n = l.adds ?? 0, add = l.base * CFG.adds[n], px = Number(mids[l.coin]), m = this.meta.get(l.coin);
      let why = null;
      if (!m || !(px > 0)) why = "sin precio";
      else if (add < CFG.addMin) why = `orden bajo $${CFG.addMin}`;
      else if (!fitsCap(ntl(l.w), add, st[l.w].eq, CFG.addCapX)) why = `pasaría de ${CFG.addCapX}x (${(ntl(l.w) / Math.max(st[l.w].eq, 1e-9)).toFixed(2)}x)`;
      else if (CFG.live) { const lev = Math.min(CFG.lev, m.maxLev); if (st[l.w].free < (add / lev) * 1.05) why = "sin margen libre"; }
      const info = { op: l.op, n: n + 1, usd: r6(add), cierre_hora: x.c, media: r6(x.mid), promedio_antes: r6(l.entry) };
      if (why) { this.s.pir.omitidos++; log(`TODAS ANADIDO OMITIDO ${l.coin} ${l.w} ${J({ ...info, motivo: why })}`); continue; }
      let f = { sz: sizeUp(add, px, m.szDec), px };
      if (CFG.live) {
        await this.setLev(l.w, l.coin);
        f = await this.orderRetry(l.w, l.coin, l.side > 0, f.sz, await this.freshPx(l.coin, px), 1, false, "añadido");
        if (!(f.sz > 0)) { this.s.pir.omitidos++; continue; }
      }
      l.entry = (l.entry * l.sz + f.px * f.sz) / (l.sz + f.sz); l.sz = r6(l.sz + f.sz); l.adds = n + 1;
      this.s.pir.anadidos++; this.s.pir.usd += f.sz * f.px;
      if (ENSAYO()) this.s.comp.simFees += f.sz * f.px * CFG.fee;
      else { const lev = Math.min(CFG.lev, m.maxLev); st[l.w].free -= (f.sz * f.px) / lev; }
      log(`TODAS ANADIDO ${l.coin} ${l.w} ${J({ ...info, sz: f.sz, px: f.px, nocional: r6(f.sz * f.px), promedio: r6(l.entry), sz_total: l.sz, simulado: !CFG.live })}`);
    }
    this.save();
  }
  metido() { if (ENSAYO()) return CFG.ensayoCap; return [...this.s.ledger.L, ...this.s.ledger.S].reduce((a, m) => a + m.usd, 0) + Number(process.env.DEPOSITOS_EXTRA_USD ?? 0); }

  async tick() {
    if (this.busy) return; this.busy = true;
    try {
      if (!this.meta) await this.loadMeta();
      let [L, S, mids] = await Promise.all([this.readW("L"), this.readW("S"), this.info.allMids()]);
      if (ENSAYO()) { [L, S] = this.virtual(mids); this.s.startMs ??= Date.now(); }
      const st = { L, S }, now = Date.now();
      await this.sweepSpot("L", L).catch((e) => log(`TODAS ERROR spot→perp L: ${e.message}`));
      await this.sweepSpot("S", S).catch((e) => log(`TODAS ERROR spot→perp S: ${e.message}`));
      await this.refreshLedger().catch((e) => log(`TODAS ERROR ledger: ${e.message}`));
      this.reconcile(st);
      await this.closeOrphans(mids).catch((e) => log(`TODAS ERROR huérfanas: ${e.message}`));
      let opClosed = false;

      // 0) salida escrita
      if (CFG.salidaPct > 0 && !this.s.salida && !ENSAYO() && this.s.startMs) {
        const met = this.metido(), eq0 = L.eq + S.eq;
        if (met > 0 && eq0 <= met * (1 - CFG.salidaPct)) { this.s.salida = { t: now, equity: r6(eq0), metido: r6(met) }; this.save(); log(`TODAS SALIDA ${J({ ...this.s.salida, salida_pct: CFG.salidaPct, accion: "cierro todo y no abro más" })}`); }
      }
      // 1) parar todo
      if (CFG.stop || this.s.salida) {
        for (const l of this.s.lots.filter((x) => x.open)) await this.closeLot(l, "TODAS_STOP", mids);
      } else {
        // 2) trailing y plazo de cada lote
        for (const l of this.s.lots.filter((x) => x.open)) {
          const px = Number(mids[l.coin]); if (!(px > 0)) continue;
          const tz = this.s.tandas.find((t) => t.id === l.tanda);
          const dl = l.deadline ?? tz?.deadline;
          if (dl && now >= dl) { await this.closeLot(l, `plazo ${CFG.holdH} h`, mids); continue; }
          const ts = trailStep(l, px); l.peak = ts.peak;
          if (ts.hit) await this.closeLot(l, `trailing ${(CFG.trail * 100).toFixed(1)} %`, mids);
        }
        // 2b) piramide: añadidos al cierre de cada hora
        if (CFG.adds.length && !COMP()) await this.addStep(now, st, mids).catch((e) => log(`TODAS ERROR añadidos: ${e.message}`));
        // 3) operaciones con las dos piernas cerradas: reabrir en la siguiente vela de 15 min (antes del plazo)
        for (const [op, o] of Object.entries(this.s.ops)) {
          if (this.s.lots.some((l) => l.op === op && l.open)) continue;
          const tz = this.s.tandas.find((t) => t.id === o.tanda);
          if (!o.closed_t) {
            o.closed_t = now; opClosed = true;
            const legs = this.s.cierres.filter((c) => c.op === op);
            log(`TODAS OPERACION ${o.coin} cerrada ${J({ op, pnl_bruto_usd: r6(legs.reduce((a, c) => a + c.pnl_bruto_usd, 0)), horas: r6((now - o.t) / H) })}`);
            if (CFG.reopen && tz && now < tz.deadline - M15) o.reopen_at = Math.ceil(now / M15) * M15;
          }
          if (o.reopen_at && now >= o.reopen_at && tz && now < tz.deadline - M15) {
            const need = (o.usd / CFG.lev) * 1.05;
            delete this.s.ops[op];
            if (CFG.live && (L.free < need || S.free < need)) { this.s.omitidas++; log(`TODAS OMITE reabrir ${o.coin}: sin margen libre`); continue; }
            await this.openOp(o.coin, tz, o.usd, mids, "reabre");
          } else if (!o.reopen_at) delete this.s.ops[op];
        }
        // 4) tanda nueva (o, en compresión, revisión al cierre de cada hora)
        if (COMP()) { await this.compStep(now, st, mids); }
        else {
        const funded = L.eq + S.eq >= CFG.minEq;
        const last = this.s.tandas.at(-1);
        const dueDaily = last ? now >= nextTanda(last.t) : false;
        const dueFirst = !last && CFG.startNow && funded && Math.abs(L.eq - S.eq) < 0.02 * (L.eq + S.eq) + 1; // primero se reparte el dinero
        if (funded && (dueDaily || dueFirst)) await this.newTanda(now, st, mids, dueFirst ? "arranque (la cartera ya tiene dinero)" : "diaria");
        }
        if (COMP() && CFG.live) await this.marginCut(st, mids).catch((e) => log(`TODAS ERROR margen: ${e.message}`));
      }
      // 5) emparejar carteras (al cerrar una operación, cada hora o si una cartera queda corta de margen)
      let [L2, S2] = await Promise.all([this.readW("L"), this.readW("S")]);
      if (ENSAYO()) [L2, S2] = this.virtual(mids);
      const ratio = (a) => (a.maint > 0 ? a.eq / a.maint : Infinity);
      const urgent = Math.min(ratio(L2), ratio(S2)) < CFG.emergX;
      if (opClosed || urgent || now - (this.s.eqAt ?? 0) > H || !this.s.tandas.length) {
        const p0 = equalizePlan(L2, S2);
        // margen de emergencia (doc 141): con margen bajo (o si emparejar la equity lo dejaría bajo) se reparte por margen/mantenimiento
        const pm = this.s.tandas.length ? marginEqualizePlan(L2, S2, CFG.emergX, p0) : null;
        const p = pm ? (pm.none ? null : pm) : p0;
        if (p) {
          this.s.eqAt = now;
          if (pm) { this.s.emergencias = (this.s.emergencias ?? 0) + 1; log(`TODAS MARGEN EMERGENCIA ${J({ de: p.from, a: p.to, usd: p.usd, margen_vs_mant_antes: { L: r6(pm.antes.L), S: r6(pm.antes.S) }, despues: { L: r6(pm.despues.L), S: r6(pm.despues.S) } })}`); }
          await this.send(p.from, p.to, p.usd, pm ? "margen de emergencia" : urgent ? "margen bajo" : opClosed ? "cerró una operación" : !this.s.tandas.length ? "reparto inicial" : "cada hora").catch((e) => log(`TODAS ERROR transfer: ${e.message}`));
        }
        else if (opClosed || now - (this.s.eqAt ?? 0) > H) this.s.eqAt = now;
      }
      this.state = this.summary({ L: L2, S: S2 }, mids, now);
      this.save();
    } finally { this.busy = false; }
  }

  summary(st, mids, now) {
    const open = this.s.lots.filter((l) => l.open), closed = this.s.cierres;
    const ratio = (a) => (a.maint > 0 ? r6(a.eq / a.maint) : null);
    const rL = ratio(st.L), rS = ratio(st.S);
    for (const r of [rL, rS]) if (r != null) this.s.minRatio = this.s.minRatio == null ? r : Math.min(this.s.minRatio, r);
    const ops = new Set(open.map((l) => l.op));
    this.s.maxOpen = Math.max(this.s.maxOpen ?? 0, ops.size);
    const eq = st.L.eq + st.S.eq, metido = this.metido(), start = this.s.startMs;
    const dias = start ? (now - start) / (24 * H) : 0, pnl = eq - metido;
    const last = this.s.tandas.at(-1);
    const s = {
      estrategia: `LIVE entrar en todas: long + short en las monedas más volátiles (≥ ${CFG.levMin}x), trailing ${CFG.trail * 100} % solo en ganancia, ${CFG.holdH} h, ${CFG.lev}x cruzado, 2 carteras, mín. $${CFG.minLeg} por pierna${CFG.reopen ? "" : ", nunca reabre"}${CFG.adds.length ? `, piramide (añadidos ${CFG.adds.map((x) => `${x * 100} %`).join("/")} al cruzar la media de 1 h)` : ""}`,
      reabre: CFG.reopen, envios: this.s.envios ?? [],
      ...(CFG.adds.length ? { piramide: { anadidos_pct: CFG.adds, anadidos: this.s.pir?.anadidos ?? 0, omitidos: this.s.pir?.omitidos ?? 0, nocional_anadido_usd: r6(this.s.pir?.usd ?? 0), piernas_abiertas_con_anadidos: open.filter((l) => (l.adds ?? 0) > 0).length } } : {}),
      live: CFG.live, stop: CFG.stop, ...(CFG.salidaPct > 0 ? { salida_pct: CFG.salidaPct, salida_equity_usd: r6(this.metido() * (1 - CFG.salidaPct)), salida: this.s.salida ?? null } : {}), cartera_long: this.addr.L, cartera_short: this.addr.S, inicio: start, ahora: now, dias: r6(dias),
      metido_usd: r6(metido), depositos: [...this.s.ledger.L.map((m) => ({ ...m, cartera: "L" })), ...this.s.ledger.S.map((m) => ({ ...m, cartera: "S" }))].sort((a, b) => a.t - b.t),
      equity_total: r6(eq), equity_long: r6(st.L.eq), equity_short: r6(st.S.eq), pnl_usd: r6(pnl), pnl_pct: metido > 0 ? r6((pnl / metido) * 100) : null,
      pct_dia: metido > 0 && dias > 0 ? r6(((1 + pnl / metido) ** (1 / dias) - 1) * 100) : null,
      no_realizado_usd: r6([...st.L.pos.values(), ...st.S.pos.values()].reduce((a, p) => a + p.upnl, 0)),
      tandas: this.s.tandas.filter((t) => now < t.deadline).length, ultima_tanda: last ? { id: last.id, monedas: last.coins.length, usd_por_pierna: r6(last.legUsd) } : null,
      proxima_tanda: last ? new Date(nextTanda(last.t)).toISOString() : "al llegar el dinero",
      operaciones_abiertas: ops.size, piernas_abiertas: open.length, max_operaciones_abiertas: this.s.maxOpen,
      piernas_cerradas: closed.length, piernas_trailing: closed.filter((c) => c.motivo.startsWith("trailing")).length, piernas_plazo: closed.filter((c) => c.motivo.startsWith("plazo")).length,
      pnl_bruto_cerrado_usd: r6(closed.reduce((a, c) => a + c.pnl_bruto_usd, 0)), transferencias: this.s.transfers, omitidas: this.s.omitidas, fuera_del_bot: this.s.liq, huerfanas_cerradas: this.s.huerfanas ?? 0, huerfanas_abiertas: (this.orphans ?? []).length,
      margen_vs_mant: { L: rL, S: rS }, margen_min_vs_mant: this.s.minRatio, emergencias_margen: this.s.emergencias ?? 0, libre_usd: { L: r6(st.L.free), S: r6(st.S.free) }, modo: { L: st.L.mode, S: st.S.mode },
    };
    if (COMP()) {
      const c = this.s.comp;
      s.estrategia = `${CFG.live ? "LIVE" : ENSAYO() ? "ENSAYO (sin órdenes)" : "SIMULADO"} Tijera compresión: long + short cuando el ancho de Bollinger (20 h) está en su percentil ≤ ${CFG.bbPct * 100} % de 168 h; universo ≥ ${CFG.levMin}x, vol ≥ $${CFG.volMin / 1e6} M, OI ≥ $${CFG.oiMin / 1e6} M, σ diaria ≥ ${CFG.sigMin * 100} %; pierna ${CFG.legPct * 100} % (mín. $${CFG.minLeg}); trailing ${CFG.trail * 100} %; ${CFG.holdH} h; tope ${CFG.useCap}x`;
      Object.assign(s, { ensayo: ENSAYO(), capital_ensayo_usd: ENSAYO() ? CFG.ensayoCap : null, comisiones_simuladas_usd: ENSAYO() ? r6(c.simFees) : null, universo_n: c.universo.length, universo: c.universo, universo_hora: c.uniHour ? new Date(c.uniHour).toISOString() : null, ultima_revision: c.lastHour ? new Date(c.lastHour).toISOString() : null, senales: c.senales, entradas: c.entradas, senales_sin_cupo: c.sinCupo, uso_cartera_x: { L: st.L.eq > 0 ? r6(open.filter((l) => l.w === "L").reduce((a, l) => a + l.sz * Number(mids[l.coin] ?? l.entry), 0) / st.L.eq) : null, S: st.S.eq > 0 ? r6(open.filter((l) => l.w === "S").reduce((a, l) => a + l.sz * Number(mids[l.coin] ?? l.entry), 0) / st.S.eq) : null }, uso_max_x: { L: r6(c.maxUse.L), S: r6(c.maxUse.S) } });
      delete s.tandas; delete s.ultima_tanda; delete s.proxima_tanda;
    }
    if (now - (this.s.lastSummary ?? 0) > H) { this.s.lastSummary = now; const { depositos: _d, ...short } = s; log(`TODAS RESUMEN ${J(short)}`); }
    return { ...s, lotes: open, cierres: closed.slice(-500) };
  }
}

const MAIN = (process.argv[1] ?? "").split("/").pop();
if (MAIN === "todaslive.mjs" || MAIN === "app.mjs") {
  const B = new Todas();
  log(`TODAS ARRANQUE ${J({ cartera_long: B.addr.L, cartera_short: B.addr.S, ...CFG })}`);
  const go = () => B.tick().catch((e) => log(`TODAS ERROR ${(e.message || String(e)).slice(0, 240)}`));
  go(); setInterval(go, CFG.everyS * 1000);
  http.createServer((req, res) => {
    const s = B.state;
    if (req.url.startsWith("/trades.csv")) {
      const cols = ["op", "moneda", "cartera", "lado", "entrada", "salida", "sz", "motivo", "pnl_bruto_usd", "horas"];
      res.writeHead(200, { "content-type": "text/csv; charset=utf-8", "cache-control": "no-store" });
      return res.end([cols.join(","), ...(s?.cierres ?? []).map((r) => cols.map((c) => r[c]).join(","))].join("\n"));
    }
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(J(s ?? { cartera_long: B.addr.L, cartera_short: B.addr.S, estado: "arrancando" }));
  }).listen(Number(process.env.PORT || 8080));
}
