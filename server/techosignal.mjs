// Señal de TECHO LENTO v2 calculada en el propio live (Jose 2026-12-15: "definitivamente tenemos que arreglar esto").
// Antes el live copiaba las señales del paper, que las publica ≈ 2 min 9 s después del cierre de cada vela de 15 min
// (espera 20 s y baja una por una las velas de 74 monedas); el live entraba ese tiempo después a un precio 0.21 % peor en
// promedio (≈ $9 en 124 operaciones: casi toda la diferencia contra el paper). Este módulo reproduce EXACTAMENTE las reglas
// del paper (paper_techo.py v2, doc 87 del proyecto) para que el live decida al cierre de la vela con velas en tiempo real.
//
// Reglas (iguales al paper): Bollinger de N=80 cierres de 15 min, k=2 (σ poblacional). Señal en la vela i si su cierre >
// media + 2σ. Entrada = apertura de la vela siguiente (en vivo: el precio al cierre). Se omite si la entrada está a menos de
// 0.15 % de la media. TP = cierre + 1.25 × (media − cierre). SL = entrada + 4σ. Liquidación ≈ entrada × (1 + 1/(2·lev)).
// Filtros v2: sin entrada si la liquidación queda antes que el SL, si 4σ > 6 % de la entrada, o si más del 80 % del
// universo cierra arriba de su media de 80 en esa vela. Una posición por moneda.

export const BAR = 15 * 60 * 1000;
export const N = 80, K = 2.0;
export const F_VOL = 0.06, F_BREADTH = 0.8, MIN_DIST = 0.0015;
export const UNIVERSO = ("ALGO GRAM HBAR XLM ZK SOL POL LDO OP TAO PENDLE JUP WLFI ENA WLD PYTH DASH SUI W kSHIB AVAX BNB DOGE DOT " +
  "ICP ONDO UNI VIRTUAL ARB BTC CRV ETH FARTCOIN LINK SEI WIF COMP BERA ADA APT INJ RENDER TRX LTC BCH XRP " +
  "kPEPE XPL TRUMP MON PAXG NEAR APE RUNE XMR AAVE PUMP HYPE STRK ZEC FET LIT ZRO ATOM kBONK FIL TIA MNT STX " +
  "SPX ASTER ETHFI PENGU MORPHO").split(" ");

/** Media y σ poblacional de los N cierres que terminan en el índice i (igual que stats() del paper). */
export function stats(c, i) {
  let s1 = 0, s2 = 0;
  for (let j = i - N + 1; j <= i; j++) { const v = c[j][4]; s1 += v; s2 += v * v; }
  const m = s1 / N;
  return { m, s: Math.sqrt(Math.max(s2 / N - m * m, 0)) };
}

/** Amplitud de una vela t: fracción de monedas (con N cierres) que cierran arriba de su media. `byCoin` = coin → velas
 *  [[t,o,h,l,c],…] ordenadas. Devuelve {above, tot}. */
export function breadthAt(byCoin, t) {
  let above = 0, tot = 0;
  for (const c of Object.values(byCoin)) {
    const i = idxOf(c, t);
    if (i < N - 1) continue;
    const { m } = stats(c, i);
    tot++; if (c[i][4] > m) above++;
  }
  return { above, tot };
}
export function idxOf(c, t) {
  let lo = 0, hi = c.length - 1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (c[mid][0] === t) return mid; if (c[mid][0] < t) lo = mid + 1; else hi = mid - 1; }
  return -1;
}

/** Evalúa la señal de la vela cerrada i de una moneda con entrada `e` (pura). Devuelve null si no hay señal, o
 *  {skip: "media"|"liq"|"vol"|"amplitud"} si un filtro la bloquea, o {senal_t, entrada, tp, sl, liq, m, s}. */
export function evalSignal(c, i, e, lev, breadth) {
  if (i < N - 1) return null;
  const { m, s } = stats(c, i), cl = c[i][4];
  if (!(cl > m + K * s)) return null;
  if ((e - m) / m < MIN_DIST) return { skip: "media" };
  const sl = e + 4 * s, liq = e * (1 + 1 / (2 * lev));
  if (liq < sl) return { skip: "liq" };
  if ((4 * s) / e > F_VOL) return { skip: "vol" };
  if (breadth && breadth.tot && breadth.above / breadth.tot > F_BREADTH) return { skip: "amplitud" };
  return { senal_t: c[i][0] + BAR, entrada: e, tp: cl + 1.25 * (m - cl), sl, liq, m, s };
}

/** Simulación completa del paper desde `inicio` con velas cerradas hasta `closedCut` (para validar contra el paper; pura).
 *  Devuelve {trades, opens, skips}. */
export function simulate(byCoin, levOf, inicio, closedCut) {
  const times = new Set();
  for (const c of Object.values(byCoin)) for (const x of c) if (x[0] <= closedCut) times.add(x[0]);
  const br = {};
  for (const t of times) br[t] = breadthAt(byCoin, t);
  const trades = [], opens = {}, skips = { liq: 0, vol: 0, amplitud: 0, media: 0 };
  for (const [coin, c] of Object.entries(byCoin)) {
    const lev = levOf(coin); let pos = null;
    for (let i = N; i < c.length; i++) {
      const t = c[i][0]; if (t > closedCut) break;
      const [, , h, l] = c[i];
      if (pos) {
        let hit = null;
        if (h >= Math.min(pos.sl, pos.liq)) hit = [pos.liq < pos.sl ? "liq" : "sl", Math.min(pos.sl, pos.liq)];
        else if (l <= pos.tp) hit = ["tp", pos.tp];
        if (hit) { trades.push({ moneda: coin, ...pos, salida_t: t + BAR, salida: hit[1], motivo: hit[0], lev }); pos = null; }
      }
      if (!pos && t + BAR >= inicio && i + 1 < c.length) {
        const r = evalSignal(c, i, c[i + 1][1], lev, br[t]);
        if (!r) continue;
        if (r.skip) { skips[r.skip]++; continue; }
        pos = { senal_t: r.senal_t, entrada_t: c[i + 1][0], entrada: r.entrada, tp: r.tp, sl: r.sl, liq: r.liq };
      }
    }
    if (pos) opens[coin] = pos;
  }
  return { trades, opens, skips };
}
