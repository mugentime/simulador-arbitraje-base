// Depósito del día a los live de Hyperliquid SIN Relay (Jose 2026-12-10: Relay cobra ~$1.23 FIJOS por envío; en $50 es ~2.5 %,
// "es demasiado"). Ruta, todo con la wallet del bot:
//   1) Base: USDC → CCTP v2 de Circle → la misma wallet en Arbitrum. Desde el 13 dic (Jose: "No es normal que una transferencia
//      en web3 dure 16 minutos") va por la transferencia RÁPIDA (Fast Transfer: Circle firma en segundos, sin esperar la finalidad
//      de Ethereum) con la comisión que publica Circle (≈ 1 punto base: medio centavo en $50). Si la API de comisiones no responde
//      o la comisión pasa CCTP_FAST_MAX_BPS (5 por omisión), cae a la estándar (sin comisión, ~15–20 min). CCTP_FAST=0 la apaga.
//   2) Circle firma el mensaje (atestación, API Iris) → Arbitrum: receiveMessage acuña el USDC en la wallet.
//   3) Arbitrum: USDC → Bridge2 de Hyperliquid (depósito oficial; acredita a quien lo manda: la cuenta HL del bot, ~1 min).
//   4) Hyperliquid: envío del monto exacto de la cuenta del bot a la cuenta del live (TECHO LENTO o bb7). Cuenta estándar: usdSend.
//      Cuenta unificada / portfolio margin (la del bot, que también lleva el corto de la beefy-op): usdSend está prohibido
//      ("Action disabled when unified account is active", 11 dic 20:02) y el saldo vive en el USDC spot, así que se manda con
//      sendAsset desde "spot" al saldo que el live usa: su perp principal ("") si su cuenta es estándar, su spot si es unificada.
// Costo esperado: solo gas (Base + 2 tx en Arbitrum) = centavos. Cada paso queda guardado (clave "livedep") y NUNCA se repite a
// ciegas: si un envío queda sin recibo o la respuesta es ambigua, se detiene ("parado") y avisa para revisar a mano.
// LIVE_DEP_DRY=1 (por omisión) = al arrancar solo ensaya la ruta (simula, revisa gas en Arbitrum, Iris y la cuenta HL); el envío
// real ocurre solo cuando el depósito del día va a un live (NLP_ADD_TO=techo-lento|bb7) y LIVE_DEP_DRY=0.
// La guardia de retiros de Arbitrum debe tener Bridge2 (0x2Df1…3dF7) en WITHDRAW_WHITELIST: es un transfer de USDC a esa dirección.
import { ethers } from "ethers";
import { HttpTransport, InfoClient, ExchangeClient } from "@nktkas/hyperliquid";
import { WithdrawGuard } from "./withdrawguard.mjs";

export const CCTP = {
  messenger: ethers.getAddress("0x28b5a0e9c621a5badaa536219b3a228c8168cf5d"), // TokenMessengerV2 (misma dirección en Base y Arbitrum)
  transmitter: ethers.getAddress("0x81d40f21f12a8f0e3252bccb954d722d4c464b64"), // MessageTransmitterV2
  baseDomain: 6, arbDomain: 3, standardFinality: 2000, fastFinality: 1000,
};
export const USDC = { base: ethers.getAddress("0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"), arbitrum: ethers.getAddress("0xaf88d065e77c8cc2239327c5edb3a432268e5831") };
export const HL_BRIDGE2 = ethers.getAddress("0x2df1c51e09aecf9cacb7bc98cb1742757f163df7");
const IRIS = () => process.env.CCTP_IRIS_URL || "https://iris-api.circle.com";
const I = new ethers.Interface([
  "function approve(address,uint256)", "function allowance(address,address) view returns (uint256)",
  "function balanceOf(address) view returns (uint256)", "function transfer(address,uint256)",
  "function depositForBurn(uint256 amount,uint32 destinationDomain,bytes32 mintRecipient,address burnToken,bytes32 destinationCaller,uint256 maxFee,uint32 minFinalityThreshold)",
  "function receiveMessage(bytes message,bytes attestation) returns (bool)",
]);

export const pad32 = (a) => ethers.zeroPadValue(ethers.getAddress(a), 32);
/** Slot de almacenamiento de allowed[owner][spender] en un ERC20 cuyo mapping de permisos está en `slot` (pura). */
export const allowanceSlot = (owner, spender, slot) => {
  const inner = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "uint256"], [owner, slot]));
  return ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "bytes32"], [spender, inner]));
};
export const toUnits = (usd) => BigInt(Math.floor(usd * 100)) * 10_000n; // a centavos, en 6 decimales
/** Tx de Base para quemar `amt` USDC hacia la misma wallet en Arbitrum (pura). Sin `fast`: estándar sin comisión. Con
 *  `fast = { maxFee }`: transferencia rápida, Circle cobra hasta `maxFee` (unidades de 6 decimales) del monto. */
export function burnTx(me, amt, fast = null) {
  const maxFee = fast ? BigInt(fast.maxFee) : 0n, fin = fast ? CCTP.fastFinality : CCTP.standardFinality;
  return { to: CCTP.messenger, data: I.encodeFunctionData("depositForBurn", [amt, CCTP.arbDomain, pad32(me), USDC.base, ethers.ZeroHash, maxFee, fin]) };
}
/** Respuesta de Iris (GET /v2/burn/USDC/fees/6/3) → comisión máxima de la transferencia rápida para `amt`, o null (pura).
 *  minimumFee viene en puntos base; se deja 25 % de margen y se redondea hacia arriba. null = sin dato o más cara que `maxBps`. */
export function fastFee(j, amt, maxBps = 5) {
  const row = (Array.isArray(j) ? j : j?.data ?? []).find((x) => Number(x?.finalityThreshold) === CCTP.fastFinality);
  const bps = Number(row?.minimumFee);
  if (!row || !Number.isFinite(bps) || bps < 0 || bps > maxBps) return null;
  const maxFee = BigInt(Math.ceil(Number(amt) * bps * 1.25 / 10_000)) + 1n;
  return maxFee < amt ? { bps, maxFee: maxFee.toString() } : null;
}
/** Comisión que Circle cobró en la acuñación, del mensaje decodificado de Iris (unidades de 6 decimales), o null (pura). */
export const feeExecuted = (j) => { const v = j?.messages?.[0]?.decodedMessage?.decodedMessageBody?.feeExecuted; try { return v == null ? null : BigInt(v); } catch { return null; } };
const cents = (units) => Math.floor(Number(units) / 10_000) / 100; // unidades de 6 decimales → dólares, hacia abajo al centavo
export const approveTx = (token, spender, amt) => ({ to: token, data: I.encodeFunctionData("approve", [spender, amt]) });
export const mintTx = (message, attestation) => ({ to: CCTP.transmitter, data: I.encodeFunctionData("receiveMessage", [message, attestation]) });
export const bridge2Tx = (amt) => ({ to: USDC.arbitrum, data: I.encodeFunctionData("transfer", [HL_BRIDGE2, amt]) });
/** Respuesta de Iris (GET /v2/messages/6?transactionHash=…) → listo o no (pura). */
export function parseIris(j) {
  const m = j?.messages?.[0];
  if (!m) return { ready: false, why: "Circle aún no ve la quema" };
  if (m.status !== "complete" || !m.attestation || m.attestation === "PENDING") return { ready: false, why: `atestación de Circle ${m.status ?? "pendiente"}` };
  return { ready: true, message: m.message, attestation: m.attestation };
}
/** ¿Hay en el historial de HL un depósito de `usd` (±1 centavo) hecho después de `t0`? (pura) */
export function findHlDeposit(updates, usd, t0) {
  return (updates ?? []).find((u) => u?.delta?.type === "deposit" && Number(u.time) >= t0 - 60_000 && Math.abs(Number(u.delta.usdc) - usd) <= 0.011) ?? null;
}
const UNIFIED = (m) => m === "unifiedAccount" || m === "portfolioMargin";
/** Cómo mandar `usd` de la cuenta HL del bot a `dest` según el modo de cada cuenta (pura). */
export function hlSendPlan(meMode, destMode, dest, usd, usdcToken) {
  const amount = usd.toFixed(2);
  if (!UNIFIED(meMode)) return { how: "usdSend", args: { destination: dest, amount } };
  return { how: "sendAsset", args: { destination: dest, sourceDex: "spot", destinationDex: UNIFIED(destMode) ? "spot" : "", token: usdcToken, amount } };
}
/** Rechazo explícito de Hyperliquid (no se movió nada): se puede reintentar sin riesgo (pura). */
export const hlRejected = (m) => /insufficient|must|invalid|disabled|not allowed|unified account/i.test(m ?? "");
const amb = (e) => !/revertida|no simula|insufficient|execution reverted|CALL_EXCEPTION|estimateGas/i.test(e?.shortMessage || e?.message || ""); // ambiguo = pudo haber salido

export class CctpLiveDeposit {
  constructor({ executor, store, diag, fund }) {
    this.x = executor; this.store = store; this.diag = diag; this.fund = fund; // fund: MirrorFund (chain() y sendOn() con guardia)
    this.dry = String(process.env.LIVE_DEP_DRY ?? "1") !== "0";
    this.busy = false;
  }
  get me() { return this.x?.wallet?.address; }
  get f() { return typeof this.fund === "function" ? this.fund() : this.fund; }
  async init() {
    this.s = (await this.store.get("livedep")) ?? { cur: null, done: [] };
    // rescate (11 dic): un envío parado en el último paso porque Hyperliquid RECHAZÓ el usdSend (cuenta unificada) no movió nada:
    // el USDC sigue en la cuenta del bot, así que se retoma en "enviar" con el método que corresponde (sendAsset desde spot)
    const c = this.s.cur;
    if (c?.step === "parado" && /usdSend/.test(c.stopAt ?? "") && hlRejected(c.why) && c.b2Tx) {
      await this.note(`${c.who}: se retoma el envío de $${c.usd.toFixed(2)} parado en "${c.stopAt}" (Hyperliquid lo rechazó, no se movió nada: ${c.why.slice(0, 80)}) · ahora con el método de la cuenta unificada`);
      Object.assign(c, { step: "enviar", resumed: true, why: null, rejects: 0 });
      await this.save();
    }
    return this;
  }
  async save() { await this.store.set("livedep", this.s); }
  note(m) { return this.diag(`depósito-live: ${m}`); }
  hl() {
    if (!this._hl) {
      const t = new HttpTransport();
      this._hl = { info: new InfoClient({ transport: t }), ex: new ExchangeClient({ transport: t, wallet: new ethers.Wallet(process.env.PRIVATE_KEY) }) };
    }
    return this._hl;
  }
  /** Modo de cuenta de Hyperliquid de `user` ("unifiedAccount", "portfolioMargin", "disabled", "default"…); null si no se pudo leer. */
  async hlMode(user) { try { const j = await this.hl().info.userAbstraction({ user }); return typeof j === "string" ? j : null; } catch { return null; } }
  async usdcToken() {
    if (!this._usdcTok) { const sm = await this.hl().info.spotMeta(); const u = sm.tokens.find((x) => x.name === "USDC"); if (!u) throw new Error("spotMeta sin USDC"); this._usdcTok = `${u.name}:${u.tokenId}`; }
    return this._usdcTok;
  }
  /** Saldo de la cuenta HL del bot: en cuenta unificada es el USDC spot total; en estándar, el valor del perp principal. */
  async hlValue(mode) {
    if (UNIFIED(mode)) { const sp = await this.hl().info.spotClearinghouseState({ user: this.me }); return Number(sp.balances.find((b) => b.coin === "USDC")?.total ?? 0); }
    return Number((await this.hl().info.clearinghouseState({ user: this.me })).marginSummary.accountValue);
  }
  /** Comisión de la transferencia rápida para `amt`, o null (apagada, sin respuesta o cara: va la estándar). */
  async fastPlan(amt) {
    if (String(process.env.CCTP_FAST ?? "1") === "0") return null;
    const j = await fetch(`${IRIS()}/v2/burn/USDC/fees/${CCTP.baseDomain}/${CCTP.arbDomain}`, { signal: AbortSignal.timeout(15_000) }).then((x) => (x.ok ? x.json() : null)).catch(() => null);
    return fastFee(j, amt, Number(process.env.CCTP_FAST_MAX_BPS ?? 5));
  }
  async bal(chain, token) { const { p } = this.f.chain(chain); return BigInt(await p.call({ to: token, data: I.encodeFunctionData("balanceOf", [this.me]) })); }

  /** Sin approve todavía: simula la quema con eth_call + state override del permiso (allowance) de USDC en Base. El slot del
   *  override se valida leyendo allowance() con el mismo override; si no cuadra, lo dice y no afirma nada de la quema. */
  async simBurnOverride(base0, amt) {
    // eth_call con override necesita un JsonRpcProvider; el proveedor del worker puede ser otro tipo: se usa el RPC público de Base
    const base = typeof base0?.send === "function" && !(base0 instanceof ethers.FallbackProvider) ? base0 : new ethers.JsonRpcProvider(process.env.BASE_SIM_RPC || "https://mainnet.base.org", 8453, { staticNetwork: true });
    const ov = (slot) => ({ [USDC.base]: { stateDiff: { [allowanceSlot(this.me, CCTP.messenger, slot)]: ethers.toBeHex(amt * 10n, 32) } } });
    for (const slot of [10, 3, 52]) {
      try {
        const q = { to: USDC.base, data: I.encodeFunctionData("allowance", [this.me, CCTP.messenger]) };
        const a = BigInt(await base.send("eth_call", [q, "latest", ov(slot)]));
        if (a !== amt * 10n) continue;
        try { await base.send("eth_call", [{ from: this.me, ...burnTx(this.me, amt) }, "latest", ov(slot)]); return "quema CCTP simula (con permiso simulado)"; }
        catch (e) { return `quema NO simula: ${(e.shortMessage || e.message).slice(0, 80)}`; }
      } catch { /* el RPC no acepta override o el slot no es: sigue */ }
    }
    return "quema: no se pudo simular sin approve (el RPC no aceptó el override); se simula antes de enviarse";
  }

  /** Ensayo (no envía nada): simula el approve y la quema en Base, revisa ETH para gas en Arbitrum, que Iris responda, que la
   *  cuenta HL del bot se lea y que la guardia de Arbitrum deje pasar el depósito a Bridge2. */
  async rehearse(usd = 50) {
    const out = [];
    try {
      const amt = toUnits(usd), f = this.f;
      const base = f.chain("base").p, arb = f.chain("arbitrum").p;
      try { await base.call({ from: this.me, ...approveTx(USDC.base, CCTP.messenger, amt) }); out.push("approve en Base simula"); } catch (e) { out.push(`approve NO simula: ${(e.shortMessage || e.message).slice(0, 60)}`); }
      const allow = BigInt(await base.call({ to: USDC.base, data: I.encodeFunctionData("allowance", [this.me, CCTP.messenger]) }));
      const fp = await this.fastPlan(amt);
      out.push(fp ? `transferencia rápida de Circle: ${fp.bps} pb (máx. $${(Number(fp.maxFee) / 1e6).toFixed(4)})` : "transferencia rápida NO disponible: iría la estándar (~15–20 min)");
      if (allow >= amt) { try { await base.call({ from: this.me, ...burnTx(this.me, amt, fp) }); out.push("quema CCTP simula"); } catch (e) { out.push(`quema NO simula: ${(e.shortMessage || e.message).slice(0, 80)}`); } }
      else out.push(await this.simBurnOverride(base, amt));
      const eth = Number(ethers.formatEther(await arb.getBalance(this.me)));
      out.push(`ETH para gas en Arbitrum ${eth.toFixed(5)}${eth < 0.0002 ? " · FALTA GAS" : ""}`);
      const gw = new WithdrawGuard({ provider: arb, me: this.me });
      { try { await gw.check({ from: this.me, ...bridge2Tx(amt) }); out.push("guardia deja pasar Bridge2"); } catch (e) { out.push(`guardia BLOQUEA Bridge2 (agregar ${HL_BRIDGE2} a WITHDRAW_WHITELIST): ${e.message.slice(0, 60)}`); } }
      const r = await fetch(`${IRIS()}/v2/publicKeys`, { signal: AbortSignal.timeout(15_000) }).catch((e) => ({ ok: false, status: e.message }));
      out.push(`Iris ${r.ok ? "responde" : `NO responde (${r.status})`}`);
      const mode = await this.hlMode(this.me);
      out.push(`cuenta HL del bot leída (${mode ?? "modo sin leer"}, valor $${(await this.hlValue(mode)).toFixed(2)})`);
      out.push(`último paso: ${UNIFIED(mode) ? "sendAsset desde spot (cuenta unificada)" : "usdSend"}`);
      await this.note(`ENSAYO ruta barata $${usd} (Base → CCTP → Arbitrum → Bridge2 → envío en Hyperliquid): ${out.join(" · ")} · no se envió nada`);
    } catch (e) { await this.note(`ENSAYO ruta barata: error ${(e.shortMessage || e.message || String(e)).slice(0, 160)} · ${out.join(" · ")}`); }
  }

  /** Avanza el depósito de `usd` a la cuenta HL `dest` del live `who`. Se llama una vez por vuelta hasta que termina:
   *  {ok:true, usd, out, dest} hecho · {ok:false, why} pendiente (reintenta) · {ok:false, hold:true, why} parado (revisar a mano). */
  /** keepUsd (opcional): se queda en la cuenta HL del bot y no se envía al live (p. ej. la comisión de activación de una cuenta nueva). */
  async deposit(who, dest, usd, { keepUsd = 0 } = {}) {
    if (this.busy) return { ok: false, why: "depósito en curso" };
    this.busy = true;
    try {
      const res = await this._deposit(who, dest, usd, keepUsd);
      // ya se quemó en Base: el dinero va en camino, no "sigue en la wallet"
      if (!res.ok && !res.hold && this.s.cur && this.s.cur.step !== "quema") res.inFlight = true;
      return res;
    }
    finally { this.busy = false; await this.save().catch(() => {}); }
  }
  async _deposit(who, dest, usd, keepUsd = 0) {
    if (this.dry) return { ok: false, fatal: true, why: "la ruta barata está en ensayo (LIVE_DEP_DRY=1)" };
    let r = this.s.cur;
    if (r?.step === "parado") return { ok: false, hold: true, why: `el envío del ${new Date(r.at0).toISOString().slice(0, 16)} quedó parado en "${r.stopAt}": ${r.why}` };
    if (r && (r.who !== who || r.dest.toLowerCase() !== dest.toLowerCase())) return { ok: false, why: `hay un envío a ${r.who} sin terminar (paso ${r.step})` };
    const f = this.f;
    if (!r) {
      const amt = toUnits(usd);
      if (amt < 5_000_000n) return { ok: false, why: `monto $${usd.toFixed(2)} menor a $5` };
      if ((await this.bal("base", USDC.base)) < amt) return { ok: false, why: "falta USDC en Base" };
      r = this.s.cur = { who, dest, usd: Number(amt) / 1e6, amt: amt.toString(), step: "quema", at0: Date.now(), ...(keepUsd > 0 ? { keep: +keepUsd.toFixed(2) } : {}) };
      await this.save();
    }
    const amt = BigInt(r.amt), stop = async (why) => { r.step = "parado"; r.why = why; await this.save(); await this.note(`${r.who}: PARADO en "${r.stopAt}" · ${why} · no se repite: revisar a mano`); return { ok: false, hold: true, why }; };
    if (r.step === "quema") {
      r.stopAt = "quema";
      const base = f.chain("base").p;
      const allow = BigInt(await base.call({ to: USDC.base, data: I.encodeFunctionData("allowance", [this.me, CCTP.messenger]) }));
      if (allow < amt) { try { await f.sendOn("base", approveTx(USDC.base, CCTP.messenger, amt)); } catch (e) { return { ok: false, why: `approve en Base: ${(e.shortMessage || e.message).slice(0, 120)}` }; } }
      const fp = await this.fastPlan(amt);
      try { await base.call({ from: this.me, ...burnTx(this.me, amt, fp) }); } catch (e) { return { ok: false, why: `la quema no simula: ${(e.shortMessage || e.message).slice(0, 120)}` }; }
      const btx = burnTx(this.me, amt, fp);
      r.fast = fp; await this.save();
      try { r.burnTx = await f.sendOn("base", btx); }
      catch (e) { if (amb(e)) return stop(`quema sin recibo: ${(e.shortMessage || e.message).slice(0, 120)}`); return { ok: false, why: `quema: ${(e.shortMessage || e.message).slice(0, 120)}` }; }
      r.step = "atestacion"; r.tBurn = Date.now(); await this.save();
      await this.note(`${r.who}: $${r.usd.toFixed(2)} quemados en Base por CCTP (tx ${r.burnTx}) · ${r.fast ? `transferencia rápida (${r.fast.bps} pb, comisión máx. $${(Number(r.fast.maxFee) / 1e6).toFixed(4)}): Circle firma en ~1 min` : "transferencia estándar: Circle tarda ~15–20 min"}`);
    }
    if (r.step === "atestacion") {
      const j = await fetch(`${IRIS()}/v2/messages/${CCTP.baseDomain}?transactionHash=${r.burnTx}`, { signal: AbortSignal.timeout(15_000) }).then((x) => x.json()).catch(() => null);
      const a = parseIris(j);
      if (!a.ready) { if (Date.now() - r.tBurn > 6 * 3600_000) { r.stopAt = "atestación"; return stop("Circle no firmó en 6 h"); } return { ok: false, why: a.why }; }
      r.message = a.message; r.attestation = a.attestation;
      // lo que llega a Arbitrum = monto − comisión de Circle (0 en la estándar); sin el dato, se supone la comisión máxima
      const fee = r.fast ? (feeExecuted(j) ?? BigInt(r.fast.maxFee)) : 0n;
      r.net = (amt - fee).toString(); r.fee = fee.toString(); r.tAtt = Date.now();
      r.step = "acuñar"; await this.save();
    }
    if (r.step === "acuñar") {
      r.stopAt = "acuñar en Arbitrum";
      const before = await this.bal("arbitrum", USDC.arbitrum);
      const mtx = mintTx(r.message, r.attestation);
      try { r.mintTx = await f.sendOn("arbitrum", mtx); }
      catch (e) {
        // si ya se acuñó (otra vuelta o un tercero lo hizo), receiveMessage revierte por nonce usado: seguimos si el USDC está
        if (!amb(e) && before >= BigInt(r.net ?? r.amt)) r.mintTx = "ya acuñado";
        else if (amb(e)) return stop(`acuñado sin recibo: ${(e.shortMessage || e.message).slice(0, 120)}`);
        else return { ok: false, why: `acuñar: ${(e.shortMessage || e.message).slice(0, 120)}` };
      }
      r.step = "bridge2"; await this.save();
    }
    if (r.step === "bridge2") {
      r.stopAt = "depósito a Hyperliquid (Bridge2)";
      const net = BigInt(r.net ?? r.amt);
      if ((await this.bal("arbitrum", USDC.arbitrum)) < net) return { ok: false, why: "el USDC acuñado aún no aparece en Arbitrum" };
      r.tB2 = Date.now();
      const b2 = bridge2Tx(net);
      try { r.b2Tx = await f.sendOn("arbitrum", b2); }
      catch (e) { if (amb(e)) return stop(`Bridge2 sin recibo: ${(e.shortMessage || e.message).slice(0, 120)}`); return { ok: false, why: `Bridge2: ${(e.shortMessage || e.message).slice(0, 120)}` }; }
      r.step = "credito"; await this.save();
    }
    if (r.step === "credito") {
      const ups = await this.hl().info.userNonFundingLedgerUpdates({ user: this.me, startTime: r.tB2 - 120_000 }).catch(() => null);
      if (!findHlDeposit(ups, Number(BigInt(r.net ?? r.amt)) / 1e6, r.tB2)) { if (Date.now() - r.tB2 > 2 * 3600_000) { r.stopAt = "crédito en Hyperliquid"; return stop("Hyperliquid no acreditó el depósito en 2 h"); } return { ok: false, why: "esperando que Hyperliquid acredite el depósito" }; }
      r.step = "enviar"; await this.save();
    }
    if (r.step === "enviar") {
      r.stopAt = "envío a la cuenta del live (Hyperliquid)";
      const [meMode, destMode] = await Promise.all([this.hlMode(this.me), this.hlMode(r.dest)]);
      if (meMode === null) return { ok: false, why: "no se pudo leer el modo de la cuenta de Hyperliquid del bot" };
      r.sendUsd = +(cents(BigInt(r.net ?? r.amt)) - (r.keep ?? 0)).toFixed(2); // lo acreditado, al centavo hacia abajo (la fracción de centavo se queda), menos lo que se queda (keep)
      const plan = hlSendPlan(meMode, destMode, r.dest, r.sendUsd, UNIFIED(meMode) ? await this.usdcToken() : null);
      try {
        const res = await this.hl().ex[plan.how](plan.args);
        if (res?.status && res.status !== "ok") return stop(`${plan.how} respondió ${JSON.stringify(res).slice(0, 120)}`);
      } catch (e) {
        const m = e.message || String(e);
        // rechazo explícito de Hyperliquid (no se movió nada) → reintenta; a los 5 rechazos se para; lo demás es ambiguo → parado
        if (hlRejected(m)) {
          r.rejects = (r.rejects ?? 0) + 1; await this.save();
          if (r.rejects >= 5) return stop(`${plan.how} rechazado 5 veces (no se movió nada; el USDC sigue en la cuenta HL del bot): ${m.slice(0, 120)}`);
          return { ok: false, why: `${plan.how} rechazado (${r.rejects} de 5, no se movió nada): ${m.slice(0, 120)}` };
        }
        return stop(`${plan.how} sin respuesta clara: ${m.slice(0, 120)}`);
      }
      r.how = plan.how;
      r.step = "hecho"; r.at = Date.now();
      this.s.done = [...(this.s.done ?? []), { who: r.who, dest: r.dest, usd: r.sendUsd, fee: Number(r.fee ?? 0) / 1e6, fast: !!r.fast, burnTx: r.burnTx, mintTx: r.mintTx, b2Tx: r.b2Tx, how: r.how, at0: r.at0, at: r.at, resumed: !!r.resumed }].slice(-100);
      this.s.cur = null; await this.save();
      const feeUsd = Number(r.fee ?? 0) / 1e6;
      await this.note(`${r.who}: HECHO · $${r.sendUsd.toFixed(2)} de Base → cuenta de Hyperliquid ${r.dest} en ${Math.round((r.at - r.at0) / 60_000)} min (${r.how}${r.resumed ? ", envío retomado" : ""}${r.fast ? ", transferencia rápida" : ", transferencia estándar"}) · costo: gas${feeUsd > 0 ? ` + comisión de Circle $${feeUsd.toFixed(4)}` : ""} (sin Relay)`);
      return { ok: true, usd: r.sendUsd, out: r.sendUsd, dest: r.dest, rescued: !!r.resumed };
    }
    return { ok: false, why: `paso desconocido ${r.step}` };
  }
}
