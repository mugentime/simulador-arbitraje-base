// Pérdida impermanente MEDIDA, separada del resto del "precio" (Jose 2026-12-08: "es extremadamente importante que separes
// claramente lo que es pérdida impermanente de lo que no"). Solo lectura: no envía transacciones.
//
// Por NFT de Uniswap v3 se guarda lo que se METIÓ al LP (eventos IncreaseLiquidity: apertura, re-centrado, depósitos,
// re-apalancamientos), en cantidades de cada moneda. Pérdida impermanente = lo que el LP tiene (o lo que devolvió al sacarlo)
// menos lo que se metió, valuado al precio de ese momento (= valor del LP − valor de haber guardado esas mismas monedas):
//   · FIJA: la de cada NFT que ya se cerró (re-centrado o cierre), con las cantidades exactas de DecreaseLiquidity y el precio
//     de ese bloque. Un retiro parcial (desapalancamiento) fija la parte proporcional a la liquidez retirada.
//   · ABIERTA: la de la NFT actual a precio de ahora; se recupera si el precio regresa a donde se metió.
// Lo demás del "precio" (resultado − comisiones − pérdida impermanente) es: desfase de la cobertura (neto de monedas), intereses
// de las deudas y costos de operar (swaps y flashloans al re-centrar, depositar o hacer traspasos). Los intereses se miden
// aparte desde que corre este módulo: crecimiento de deudas y colaterales entre dos lecturas sin ninguna transacción en medio.
import { ethers } from "ethers";
import { NLP } from "./neutrallp.mjs";

const EV = new ethers.Interface([
  "event IncreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
  "event DecreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
]);
export const IL_TOPICS = [EV.getEvent("IncreaseLiquidity").topicHash, EV.getEvent("DecreaseLiquidity").topicHash];
const SLOT0 = new ethers.Interface(["function slot0() view returns (uint160 sqrtPriceX96,int24 tick,uint16,uint16,uint16,uint8,bool)"]);

/** Estado nuevo: empieza a leer eventos en `fromBlock` (incluido). */
export function newIl(fromBlock) { return { from: fromBlock, scanned: fromBlock - 1, nfts: {}, fixed: 0, closes: 0, unknown: 0, log: [] }; }

/** Aplica un evento ({id, kind: "inc"|"dec", liq, a0, a1, block}; cantidades crudas como Number). px = {eth, btc} del bloque
 *  (solo hace falta en "dec"). Devuelve la pérdida impermanente que quedó fija con este evento (USD, negativa = pérdida). */
export function applyIlEvent(st, ev, px) {
  const id = String(ev.id);
  if (ev.kind === "inc") {
    const n = (st.nfts[id] ??= { L: 0, h0: 0, h1: 0 });
    n.L += ev.liq; n.h0 += ev.a0; n.h1 += ev.a1; return 0;
  }
  const n = st.nfts[id];
  if (!n || !(n.L > 0)) { if (ev.liq > 0) st.unknown++; return 0; } // NFT de antes del inicio: no se puede medir, no se inventa
  if (!(ev.liq > 0)) return 0; // decreaseLiquidity(0): solo actualiza comisiones
  const f = Math.min(1, ev.liq / n.L);
  const il = (ev.a0 - f * n.h0) / 1e18 * px.eth + (ev.a1 - f * n.h1) / 1e8 * px.btc;
  n.h0 *= 1 - f; n.h1 *= 1 - f; n.L = f >= 1 ? 0 : n.L - ev.liq;
  st.fixed += il;
  if (n.L <= 0) { st.closes++; delete st.nfts[id]; }
  st.log = [...(st.log ?? []), { block: ev.block, id, il: +il.toFixed(4), full: f >= 1 }].slice(-60);
  return il;
}

/** Pérdida impermanente abierta de la NFT `id` con sus cantidades actuales `am` ({a0, a1} crudas) a precio `pr` ({eth, btc}).
 *  `liq` = liquididad actual de la NFT: si no coincide con la de los eventos leídos (falta leer alguno), null: no se adivina. */
export function openIl(st, id, am, pr, liq) {
  const n = st?.nfts?.[String(id)];
  if (!n || !st.ready) return null;
  if (liq != null && Math.abs(n.L - liq) > 1e-6 * Math.max(1, liq)) return null;
  return (am.a0 - n.h0) / 1e18 * pr.eth + (am.a1 - n.h1) / 1e8 * pr.btc;
}

/** Precio de ETH y BTC en un bloque (mismos pools y misma cuenta que prices() de las posiciones). */
export async function pricesAtBlock(p, block) {
  const call = async (to) => SLOT0.decodeFunctionResult("slot0", await p.call({ to, data: SLOT0.encodeFunctionData("slot0", []), blockTag: block }));
  const e = await call(NLP.ETHUSD_POOL), s = await call(NLP.POOL);
  const se = Number(e[0]) / 2 ** 96, sp = Number(s[0]) / 2 ** 96, eth = se * se * 1e12, px = sp * sp;
  return { eth, btc: eth / (px * 1e10) };
}

/** Primer bloque de Base con timestamp ≥ tMs − margen (Base: un bloque cada 2 s). */
export async function blockAtTime(p, tMs, marginS = 600) {
  const latest = await p.getBlock("latest"), want = Math.floor(tMs / 1000) - marginS;
  let b = latest.number - Math.ceil((latest.timestamp - want) / 2);
  const blk = await p.getBlock(b);
  if (blk) b += Math.round((want - blk.timestamp) / 2);
  return Math.max(0, b);
}

/** Lee los eventos de liquidez de las NFTs `ids` desde st.scanned + 1 hasta `toBlock`, en tramos (el tramo se achica si el
 *  RPC lo rechaza), con un tope de tiempo por llamada para no frenar al bot. Por tramo: primero lee todo (eventos y precios),
 *  luego aplica; si algo falla, el tramo no se aplica y se reintenta en la siguiente vuelta. true = ya está al día. */
export async function scanIl(st, { providers, ids, toBlock, budgetMs = 20_000, maxChunk = 50_000, npm = NLP.NPM }) {
  const t0 = Date.now(), topicIds = [...new Set(ids.filter(Boolean).map(String))].map((id) => ethers.toBeHex(BigInt(id), 32));
  if (!topicIds.length) return st.scanned >= toBlock;
  st.chunk = Math.min(st.chunk ?? maxChunk, maxChunk);
  while (st.scanned < toBlock && Date.now() - t0 < budgetMs) {
    const from = st.scanned + 1, to = Math.min(toBlock, from + st.chunk - 1);
    let logs = null, err = null, used = null;
    for (const p of providers) {
      try { logs = await p.getLogs({ address: npm, fromBlock: from, toBlock: to, topics: [IL_TOPICS, topicIds] }); used = p; break; } catch (e) { err = e; }
    }
    if (!logs) { if (st.chunk > 500) { st.chunk = Math.max(500, Math.floor(st.chunk / 4)); continue; } throw err ?? new Error("getLogs falló"); }
    logs.sort((a, b) => a.blockNumber - b.blockNumber || (a.index ?? a.logIndex) - (b.index ?? b.logIndex));
    const evs = logs.map((lg) => { const e = EV.parseLog(lg); return { id: e.args.tokenId.toString(), kind: e.name === "IncreaseLiquidity" ? "inc" : "dec", liq: Number(e.args.liquidity), a0: Number(e.args.amount0), a1: Number(e.args.amount1), block: lg.blockNumber }; });
    const px = {};
    for (const ev of evs) {
      if (ev.kind !== "dec" || px[ev.block]) continue;
      let got = null, perr = null;
      for (const p of [used, ...providers.filter((q) => q !== used)]) { try { got = await pricesAtBlock(p, ev.block); break; } catch (e) { perr = e; } }
      if (!got) throw perr ?? new Error(`sin precio en el bloque ${ev.block}`);
      px[ev.block] = got;
    }
    for (const ev of evs) applyIlEvent(st, ev, px[ev.block]);
    st.scanned = to;
    if (st.chunk < maxChunk && logs.length < 50) st.chunk = Math.min(maxChunk, st.chunk * 2);
  }
  return st.scanned >= toBlock;
}

const FALLBACKS = [];
const fallbacks = () => { if (!FALLBACKS.length) for (const u of NLP.RPCS) FALLBACKS.push(new ethers.JsonRpcProvider(u, 8453, { staticNetwork: true })); return FALLBACKS; };
/** Una vuelta del monitor: lee los eventos nuevos hasta el último bloque. Nunca lanza (un fallo se reintenta en 5 min).
 *  true = acaba de quedar al día por primera vez (para avisar una sola vez). */
export async function stepIl(st, provider, ids) {
  if (st.errAt && Date.now() - st.errAt < 5 * 60_000) return false;
  const was = !!st.ready;
  try {
    const latest = await provider.getBlockNumber();
    st.ready = (await scanIl(st, { providers: [provider, ...fallbacks()], ids, toBlock: latest, budgetMs: was ? 5_000 : 8_000 })) || was;
    st.errAt = null; st.err = null;
    return st.ready && !was;
  } catch (e) { st.errAt = Date.now(); st.err = (e.shortMessage || e.message || String(e)).slice(0, 160); return false; }
}

/** Intereses entre dos lecturas: parts = {clave: [cantidad, USD por unidad, signo]} (signo −1 deuda, +1 colateral que rinde).
 *  Solo cuenta si no hubo ninguna transacción del bot entre las dos (mismo contador de acciones y misma NFT). */
export function trackInterest(st, cur) {
  const prev = st.prevRead;
  st.prevRead = cur;
  if (!prev || prev.actions !== cur.actions || prev.id !== cur.id) return 0;
  let d = 0;
  for (const [k, [q, usd, sign]] of Object.entries(cur.parts)) {
    const pq = prev.parts?.[k]?.[0];
    if (pq == null) return 0;
    d += sign * (q - pq) * usd;
  }
  // un salto grande no es interés (p. ej. una transacción que no pasó por el contador): no se cuenta
  if (Math.abs(d) > 0.5) return 0;
  st.interest = (st.interest ?? 0) + d;
  st.interestSince ??= cur.t;
  return d;
}

/** Texto para la línea: separa el "precio" en pérdida impermanente (fija + abierta) y lo demás (intereses aparte). */
export function ilText(st, price, openUsd, label = "precio") {
  if (!st) return "";
  const sg = (v) => `${v < 0 ? "−" : "+"}$${Math.abs(v).toFixed(2)}`;
  if (!st.ready) return ` · ${label}: pérdida impermanente calculando (eventos leídos hasta el bloque ${st.scanned}${st.err ? `; último error: ${st.err.slice(0, 80)}` : ""})`;
  if (price == null) return "";
  if (openUsd == null) return ` · ${label}: pérdida impermanente sin lectura en esta vuelta (faltan eventos de la NFT actual)`;
  const il = st.fixed + openUsd, rest = price - il;
  const MES = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];
  const mx = st.interestSince ? new Date(st.interestSince - 6 * 3600_000) : null; // hora de México
  const since = mx ? `${mx.getUTCDate()} ${MES[mx.getUTCMonth()]} ${mx.toISOString().slice(11, 16)}` : null;
  return ` · ${label} ${sg(price)} = pérdida impermanente ${sg(il)} (fija en re-centrados ${sg(st.fixed)} + abierta ${sg(openUsd)}, se recupera si el precio regresa) + lo demás ${sg(rest)} (desfase de cobertura, intereses y costos de operar${since ? `; intereses ${sg(st.interest ?? 0)} desde ${since}` : ""})`;
}
