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

async function approvalLogs(rpc, me) {
  const topics = [APPROVAL, pad(me)];
  try { return await rpc("eth_getLogs", [{ fromBlock: "0x0", toBlock: "latest", topics }]); }
  catch {
    // rango completo rechazado: hacia atrás en ventanas de 100k bloques (hasta 40)
    const head = Number(await rpc("eth_blockNumber", [])); const out = [];
    for (let hi = head, i = 0; hi > 0 && i < 40; hi -= 100_000, i++) {
      const lo = Math.max(0, hi - 99_999);
      out.push(...(await rpc("eth_getLogs", [{ fromBlock: "0x" + lo.toString(16), toBlock: "0x" + hi.toString(16), topics }])));
    }
    return out;
  }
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
      const logs = await approvalLogs(rpc, me);
      const pairs = new Map();
      for (const l of logs) { const spender = "0x" + l.topics[2].slice(26).toLowerCase(); pairs.set(`${l.address.toLowerCase()}|${spender}`, { token: l.address.toLowerCase(), spender }); }
      res.scanned[chain] = { logs: logs.length, pairs: pairs.size };
      for (const { token, spender } of pairs.values()) {
        const raw = await call(rpc, token, "0xdd62ed3e" + pad(me).slice(2) + pad(spender).slice(2)).catch(() => null);
        if (!raw || raw === "0x") continue;
        const amt = BigInt(raw); if (amt === 0n) continue;
        const code = await rpc("eth_getCode", [spender, "latest"]).catch(() => null);
        const eoa = code === "0x"; const fake = imitates(spender, known);
        const level = eoa || fake ? "ALERTA" : amt >= UNLIMITED && !known.has(spender) ? "aviso" : "ok";
        res.active.push({ chain, token, symbol: await symbolOf(rpc, token), spender, unlimited: amt >= UNLIMITED, amount: amt.toString(), eoa, imitates: fake, known: known.has(spender), level });
      }
    } catch (e) { res.errors.push(`${chain}: ${String(e.message).slice(0, 90)}`); }
  }));
  const rank = { ALERTA: 0, aviso: 1, ok: 2 };
  res.active.sort((a, b) => rank[a.level] - rank[b.level] || a.chain.localeCompare(b.chain));
  return res;
}

export function approvalsLine(r) {
  const fmt = (x) => `[${x.chain}] ${x.symbol} → ${x.spender}${x.unlimited ? " sin límite" : ""}${x.eoa ? " (cuenta sin código)" : ""}${x.imitates ? ` (IMITA a ${x.imitates})` : ""}`;
  const al = r.active.filter((x) => x.level === "ALERTA"), av = r.active.filter((x) => x.level === "aviso"), ok = r.active.filter((x) => x.level === "ok");
  return `permisos (approve) ${r.address}: ${r.active.length} vigentes (${Object.entries(r.scanned).map(([c, s]) => `${c} ${s.pairs}`).join(", ") || "sin cadenas leídas"})` +
    (al.length ? ` · ALERTA ${al.length}: ${al.map(fmt).join(" | ")}` : " · ninguno a cuentas sin código ni a imitaciones") +
    (av.length ? ` · aviso, sin límite a contratos que el bot no usa ${av.length}: ${av.map(fmt).join(" | ")}` : "") +
    (ok.length ? ` · ok ${ok.length}: ${ok.slice(0, 12).map(fmt).join(" | ")}${ok.length > 12 ? " | …" : ""}` : "") +
    (r.errors.length ? ` · errores: ${r.errors.join(" | ")}` : "");
}
