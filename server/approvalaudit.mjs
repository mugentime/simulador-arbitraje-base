// Revisión de permisos (approve) de la wallet (orden de Jose 2026-12-22, con la guardia anti-imitación: "necesitamos reforzar
// medidas de seguridad"). Una vez al día lista los permisos ERC20 vigentes que la wallet dio, en las cadenas donde hay dinero:
// busca los eventos Approval(owner = la wallet) y lee la allowance actual de cada (token, gastador).
//   · ALERTA: permiso vigente a una cuenta sin código (EOA) o a una dirección que imita a una conocida.
//   · aviso:  permiso sin límite a un contrato que no aparece en el código ni en la configuración.
//   · ok:     el resto (routers, vaults, puentes que usa el bot).
// Solo lee; no revoca nada (revocar lo decide Jose).
import { CHAINS } from "../src/chains.js";
import { imitates } from "./addrsafety.mjs";
import { knownAddresses } from "./withdrawguard.mjs";

const ALCHEMY = { base: "base-mainnet", optimism: "opt-mainnet", arbitrum: "arb-mainnet" };
const APPROVAL = "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925";
const UNLIMITED = 2n ** 128n;
const pad = (a) => "0x" + a.toLowerCase().slice(2).padStart(64, "0");

function rpcFor(chain) {
  const urls = [];
  if (process.env.ALCHEMY_KEY && ALCHEMY[chain]) urls.push(`https://${ALCHEMY[chain]}.g.alchemy.com/v2/${process.env.ALCHEMY_KEY}`);
  urls.push(...(CHAINS[chain]?.rpcs ?? []).slice(0, 2));
  return async (method, params) => {
    let last;
    for (const url of urls) {
      try {
        const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(30_000) });
        const j = await r.json(); if (j.error) throw new Error(j.error.message); return j.result;
      } catch (e) { last = e; }
    }
    throw new Error(String(last?.message ?? last).replace(process.env.ALCHEMY_KEY || "\u0000", "***").slice(0, 90));
  };
}

const BLOCKS_PER_DAY = { base: 43_200, optimism: 43_200, arbitrum: 345_600 };
const LOOKBACK_DAYS = { base: 150, optimism: 150, arbitrum: 14 }; // Arbitrum se usa desde el 11 dic (ruta CCTP → Bridge2)
const HEAD_MARGIN = { base: 30, optimism: 30, arbitrum: 2_400 }; // Arbitrum: los nodos públicos van algunos minutos atrás
const scanned = new Map(); // cadena → { to, logs }: lo ya leído en este proceso (las corridas siguientes solo leen lo nuevo)
const raw = async (url, method, params) => {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(30_000) });
  const j = await r.json(); if (j.error) throw new Error(j.error.message); return j.result;
};
/** Eventos Approval(owner = me) por ventanas de bloques que se achican si el nodo pide un rango menor. Usa los nodos
 *  públicos de la cadena (el plan de Alchemy limita eth_getLogs a rangos de pocos bloques). */
async function approvalLogs(chain, me) {
  const topics = [APPROVAL, pad(me)];
  const prev = scanned.get(chain);
  const errs = [];
  for (const url of CHAINS[chain]?.rpcs ?? []) {
    try {
      const head = Number(await raw(url, "eth_blockNumber", [])) - HEAD_MARGIN[chain];
      const from = prev ? prev.to + 1 : Math.max(0, head - LOOKBACK_DAYS[chain] * BLOCKS_PER_DAY[chain]);
      const out = prev ? [...prev.logs] : [];
      let win = 500_000, lo = from, calls = 0;
      while (lo <= head) {
        const hi = Math.min(head, lo + win - 1);
        try { out.push(...(await raw(url, "eth_getLogs", [{ fromBlock: "0x" + lo.toString(16), toBlock: "0x" + hi.toString(16), topics }]))); lo = hi + 1; }
        catch (e) { if (win > 2_000 && /range|limit|exceed|too many|large|10,?000|50,?000|response size/i.test(e.message)) { win = Math.floor(win / 2); continue; } throw e; }
        if (++calls > 1_500) throw new Error(`demasiadas consultas (${calls}) con ventana ${win}`);
        await new Promise((r) => setTimeout(r, 120));
      }
      scanned.set(chain, { to: head, logs: out });
      return { logs: out, desde: from, hasta: head, ventana: win };
    } catch (e) { errs.push(`${new URL(url).host}: ${String(e.message).slice(0, 50)}`); }
  }
  throw new Error(errs.join(" / "));
}

const call = (rpc, to, data) => rpc("eth_call", [{ to, data }, "latest"]);
async function symbolOf(rpc, token) {
  try { const r = await call(rpc, token, "0x95d89b41"); const hex = r.slice(2); if (hex.length >= 192) { const n = parseInt(hex.slice(64, 128), 16); return Buffer.from(hex.slice(128, 128 + 2 * n), "hex").toString("utf8").replace(/[^\x20-\x7e]/g, "?"); } return Buffer.from(hex, "hex").toString("utf8").replace(/\0/g, "").replace(/[^\x20-\x7e]/g, "?") || token.slice(0, 8); }
  catch { return token.slice(0, 8); }
}

export async function auditApprovals(address, { chains = ["base", "optimism", "arbitrum"] } = {}) {
  const me = address.toLowerCase(), known = knownAddresses(me);
  const res = { at: new Date().toISOString(), address, active: [], errors: [], scanned: {} };
  await Promise.all(chains.map(async (chain) => {
    try {
      const rpc = rpcFor(chain);
      const { logs, ventana } = await approvalLogs(chain, me);
      const pairs = new Map();
      for (const l of logs) { const spender = "0x" + l.topics[2].slice(26).toLowerCase(); pairs.set(`${l.address.toLowerCase()}|${spender}`, { token: l.address.toLowerCase(), spender }); }
      res.scanned[chain] = { logs: logs.length, pairs: pairs.size, days: LOOKBACK_DAYS[chain], ventana };
      for (const { token, spender } of pairs.values()) {
        const raw = await call(rpc, token, "0xdd62ed3e" + pad(me).slice(2) + pad(spender).slice(2)).catch(() => null);
        if (!raw || raw === "0x") continue;
        const amt = BigInt(raw); if (amt === 0n) continue;
        const code = await rpc("eth_getCode", [spender, "latest"]).catch(() => null);
        const eoa = code === "0x"; const fake = imitates(spender, known);
        const level = eoa || fake ? "ALERTA" : amt >= UNLIMITED && !known.has(spender) ? "aviso" : "ok";
        res.active.push({ chain, token, symbol: await symbolOf(rpc, token), spender, unlimited: amt >= UNLIMITED, amount: amt.toString(), eoa, imitates: fake, known: known.has(spender), level });
      }
    } catch (e) { res.errors.push(`${chain}: ${String(e.message).slice(0, 400)}`); }
  }));
  const rank = { ALERTA: 0, aviso: 1, ok: 2 };
  res.active.sort((a, b) => rank[a.level] - rank[b.level] || a.chain.localeCompare(b.chain));
  return res;
}

export function approvalsLine(r) {
  const fmt = (x) => `[${x.chain}] ${x.symbol} → ${x.spender}${x.unlimited ? " sin límite" : ""}${x.eoa ? " (cuenta sin código)" : ""}${x.imitates ? ` (IMITA a ${x.imitates})` : ""}`;
  const al = r.active.filter((x) => x.level === "ALERTA"), av = r.active.filter((x) => x.level === "aviso"), ok = r.active.filter((x) => x.level === "ok");
  return `permisos (approve) ${r.address}: ${r.active.length} vigentes (${Object.entries(r.scanned).map(([c, s]) => `${c} ${s.pairs} pares en ${s.days} d`).join(", ") || "sin cadenas leídas"})` +
    (al.length ? ` · ALERTA ${al.length}: ${al.map(fmt).join(" | ")}` : " · ninguno a cuentas sin código ni a imitaciones") +
    (av.length ? ` · aviso, sin límite a contratos que el bot no usa ${av.length}: ${av.map(fmt).join(" | ")}` : "") +
    (ok.length ? ` · ok ${ok.length}: ${ok.slice(0, 12).map(fmt).join(" | ")}${ok.length > 12 ? " | …" : ""}` : "") +
    (r.errors.length ? ` · errores: ${r.errors.join(" | ")}` : "");
}
