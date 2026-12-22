// Guardia de retiros (orden de Jose 2026-11-06 19:34: "Deten cualquier retiro no explicitamente autorizado. Genera una
// white list"; 19:39: "solamente hay una cuenta de la que aceptamos retiros y es la que se uso para hacer el ultimo
// deposito de eth"). Toda tx que firme el bot pasa por aquí: se bloquea si saca fondos hacia una dirección que no sea la
// propia wallet ni una de WITHDRAW_WHITELIST:
//   · valor nativo hacia una cuenta sin código (EOA),
//   · ERC20 transfer / transferFrom hacia otra dirección,
//   · approve a una cuenta sin código.
// Los envíos a contratos (routers, vaults, Relay con recipient = la propia wallet) siguen permitidos.
// Desde 2026-12-22 (Jose: "necesitamos reforzar medidas de seguridad"), además: cualquier destino (to, receptor de un
// transfer, gastador de un approve) que IMITE una dirección conocida (mismos 4 primeros y 4 últimos hex, sin ser igual) se
// bloquea aunque sea un contrato, y una entrada de WITHDRAW_WHITELIST que imite una dirección del código queda fuera de la
// lista (server/addrsafety.mjs).
import { ethers } from "ethers";
import { sourceAddresses, envAddresses, imitates } from "./addrsafety.mjs";

const SEL = { transfer: "0xa9059cbb", transferFrom: "0x23b872dd", approve: "0x095ea7b3" };
const ABI = new ethers.Interface(["function transfer(address,uint256)", "function transferFrom(address,address,uint256)", "function approve(address,uint256)"]);
const rawWhitelist = () => (process.env.WITHDRAW_WHITELIST || "").split(",").map((x) => x.trim().toLowerCase()).filter((x) => /^0x[0-9a-f]{40}$/.test(x));
const warned = new Set();
/** Entradas de WITHDRAW_WHITELIST (o de otras variables) que imitan una dirección escrita en el código: quedan fuera. */
export function suspiciousConfig() {
  const src = sourceAddresses(), out = [];
  for (const a of rawWhitelist()) { const k = imitates(a, src); if (k) out.push({ where: "WITHDRAW_WHITELIST", addr: a, imitates: k }); }
  for (const a of envAddresses()) { const k = imitates(a, src); if (k && !out.some((x) => x.addr === a)) out.push({ where: "variable de entorno", addr: a, imitates: k }); }
  for (const x of out) if (!warned.has(x.addr)) { warned.add(x.addr); console.log(`${new Date().toISOString()} GUARDIA DE RETIROS: ALERTA · ${x.where} tiene ${x.addr}, que IMITA a ${x.imitates} (mismo inicio y final); queda fuera de la lista blanca`); }
  return out;
}
export const whitelist = () => { const bad = new Set(suspiciousConfig().map((x) => x.addr)); return rawWhitelist().filter((x) => !bad.has(x)); };
/** Direcciones conocidas: código + propia wallet + lista blanca válida + variables de entorno que no imitan a nadie. */
export function knownAddresses(me) {
  const bad = new Set(suspiciousConfig().map((x) => x.addr));
  const k = new Set(sourceAddresses());
  for (const a of [...whitelist(), ...envAddresses()]) if (!bad.has(a)) k.add(a);
  if (me) k.add(String(me).toLowerCase());
  return k;
}

export class WithdrawGuard {
  constructor({ provider, me, diag = async () => {} }) { this.provider = provider; this.me = String(me).toLowerCase(); this.diag = diag; this.codeCache = new Map(); this.blocked = []; }
  allowed(a) { a = String(a || "").toLowerCase(); return a === this.me || whitelist().includes(a); }
  async isEoa(a) {
    a = String(a).toLowerCase();
    if (!this.codeCache.has(a)) this.codeCache.set(a, (await this.provider.getCode(a)) === "0x");
    return this.codeCache.get(a);
  }
  /** Lanza si la tx sacaría fondos a una dirección no autorizada. */
  async check(tx) {
    const to = String(tx.to || "").toLowerCase();
    const data = String(tx.data || "0x"); const sel = data.slice(0, 10).toLowerCase();
    let why = null;
    // destinos de la tx: contrato llamado, receptor de transfer/transferFrom y gastador de approve
    const dest = [to];
    try {
      if (sel === SEL.transfer) dest.push(String(ABI.decodeFunctionData("transfer", data)[0]).toLowerCase());
      else if (sel === SEL.transferFrom) dest.push(String(ABI.decodeFunctionData("transferFrom", data)[1]).toLowerCase());
      else if (sel === SEL.approve) dest.push(String(ABI.decodeFunctionData("approve", data)[0]).toLowerCase());
    } catch { /* datos mal formados: siguen las reglas de abajo */ }
    const known = knownAddresses(this.me);
    for (const d of dest) { const k = d && imitates(d, known); if (k) { why = `IMITACIÓN: ${d} copia el inicio y el final de ${k} (envenenamiento de direcciones)`; break; } }
    if (why) { /* bloqueada abajo */ }
    else if (!to) { if (BigInt(tx.value ?? 0) > 0n) why = "creación de contrato con valor"; }
    else if (BigInt(tx.value ?? 0) > 0n && !this.allowed(to) && (await this.isEoa(to))) why = `envío de ${ethers.formatEther(BigInt(tx.value))} nativo a ${to}`;
    else if (sel === SEL.transfer) { const [r] = ABI.decodeFunctionData("transfer", data); if (!this.allowed(r)) why = `transfer de token ${to} a ${r}`; }
    else if (sel === SEL.transferFrom) { const [, r] = ABI.decodeFunctionData("transferFrom", data); if (!this.allowed(r)) why = `transferFrom de token ${to} a ${r}`; }
    else if (sel === SEL.approve) { const [sp] = ABI.decodeFunctionData("approve", data); if (!this.allowed(sp) && (await this.isEoa(sp))) why = `approve de token ${to} a la cuenta ${sp}`; }
    if (why) {
      this.blocked.push({ at: new Date().toISOString(), why });
      await this.diag(`GUARDIA DE RETIROS: tx bloqueada (${why}); solo se permiten retiros a la propia wallet o a WITHDRAW_WHITELIST`);
      const e = new Error(`bloqueada por la guardia de retiros: ${why}`); e.code = "WITHDRAW_BLOCKED"; throw e;
    }
  }
  /** Envuelve un firmante: sendTransaction / signTransaction pasan por check(). */
  wrap(w) {
    if (!w || w.__guarded) return w;
    const g = this;
    return new Proxy(w, {
      get(t, k, r) {
        if (k === "__guarded") return true;
        if (k === "sendTransaction" || k === "signTransaction") return async (tx) => { await g.check(tx); return t[k](tx); };
        if (k === "signer") return g.wrap(t.signer);
        const v = Reflect.get(t, k, r); return typeof v === "function" ? v.bind(t) : v;
      },
    });
  }
}
