// Fondeo de los bots live de Hyperliquid (Jose 2026-12-09: "toma los 120 de arcadia primero y luego de la espejo" para el live de
// TECHO LENTO; $50 de la espejo para el live de bb7). Generaliza tlfund.mjs (doc 89) a una lista de destinos:
//   FUND_LIVES="arcadia:120:0x27a6…@tl-1209,espejo:50:0xb1a3…@bb7-1209"   (fuente:usd:cuenta de Hyperliquid@etiqueta)
// Una vez por etiqueta, de a una por vuelta:
//   1) la fuente retira <usd> a la wallet de Base (withdrawToWallet: desapalanca en la fracción justa; lo depositado baja
//      exactamente lo retirado; si el segundo paso falla, la siguiente vuelta sigue desde ahí y no desapalanca otra vez).
//      Arcadia que no alcanza (dejaría < $25): saca lo que pueda y lo que falte sale de la espejo.
//   2) Relay manda ese USDC de Base a la cuenta de Hyperliquid <cuenta>. La cotización debe traer exactamente ese destinatario y
//      una comisión ≤ FUND_LIVES_MAX_FEE_PCT (3 %). Cada tx se simula (eth_call) y se deja escrita antes de enviarse.
// FUND_LIVES_DRY (por omisión 1) = solo ensayo: revisa planes, simula el desapalancamiento, pide la cotización de Relay y pasa
// cada tx por la guardia de retiros; no envía nada. FUND_LIVES_DRY=0 = envío real.
// Etiqueta que empieza con "tl": la cuenta debe ser la wallet derivada del live de TECHO LENTO (server/tlwallet.mjs).
import { ethers } from "ethers";
import { parseQuote, BASE_ID, BASE_USDC } from "./bridge.mjs";
import { tlWallet, todasWallet, agotWallet, nrWallet } from "./tlwallet.mjs";

const I = new ethers.Interface(["function balanceOf(address) view returns (uint256)", "function allowance(address,address) view returns (uint256)", "function approve(address,uint256)"]);
const HL_ID = 1337, HL_USDC = "0x00000000000000000000000000000000";
const SRC = new Set(["arcadia", "espejo"]);
const ARC_MIN_LEFT = 25;

/** "arcadia:120:0x…@tl-1209,espejo:50:0x…@bb7-1209" → [{ src, usd, dest, tag }] (pura; lanza si algo no cuadra). */
export function parseFundLives(str) {
  const out = [];
  for (const raw of String(str || "").split(",").map((x) => x.trim()).filter(Boolean)) {
    const [body, tag] = raw.split("@");
    const [src, usd, dest] = (body || "").split(":").map((x) => x.trim());
    if (!SRC.has(src)) throw new Error(`FUND_LIVES: fuente "${src}" no válida (arcadia o espejo)`);
    if (!(Number(usd) > 0)) throw new Error(`FUND_LIVES: monto "${usd}" no válido`);
    if (!/^0x[0-9a-fA-F]{40}$/.test(dest || "")) throw new Error(`FUND_LIVES: cuenta "${dest}" no válida`);
    if (!tag?.trim()) throw new Error(`FUND_LIVES: falta la etiqueta en "${raw}"`);
    out.push({ src, usd: Number(usd), dest: ethers.getAddress(dest.toLowerCase()), tag: tag.trim() });
  }
  if (new Set(out.map((e) => e.tag)).size !== out.length) throw new Error("FUND_LIVES: etiquetas repetidas");
  return out;
}
/** Reparto de un retiro de la arcadia: lo que alcanza sin dejarla bajo $25 y el resto de la espejo (pura). */
/** (prueba) Reparto simple por capital. */
export function splitArcadia(usd, arcEquity, minLeft = ARC_MIN_LEFT) {
  const can = Math.max(0, Math.floor((arcEquity - minLeft - 0.6) * 100) / 100);
  if (can >= usd) return [{ src: "arcadia", usd }];
  if (can < 5) return [{ src: "espejo", usd }];
  return [{ src: "arcadia", usd: can }, { src: "espejo", usd: +(usd - can).toFixed(2) }];
}
/** Revisión de la cotización de Relay (pura): destinatario exacto, todo en Base y comisión ≤ máximo. */
export function checkQuote(q, { dest, maxFeePct }) {
  const qp = parseQuote(q);
  if (!qp.txs.length) return { ok: false, why: "Relay no devolvió transacciones" };
  if (qp.txs.some((t) => t.chainId !== BASE_ID)) return { ok: false, why: "la cotización de Relay trae transacciones fuera de Base" };
  const rcp = q?.details?.recipient;
  if (!rcp) return { ok: false, why: "la cotización de Relay no dice el destinatario" };
  if (String(rcp).toLowerCase() !== dest.toLowerCase()) return { ok: false, why: `Relay cotizó otro destinatario (${rcp})` };
  if (!(qp.inUsd > 0) || !(qp.outUsd > 0)) return { ok: false, why: "la cotización de Relay no trae montos en USD" };
  const feePct = (1 - qp.outUsd / qp.inUsd) * 100;
  if (feePct > maxFeePct) return { ok: false, why: `comisión de Relay ${feePct.toFixed(2)} % (> ${maxFeePct} %)` };
  return { ok: true, qp, feePct, rcp };
}

export class LiveFund {
  constructor({ executor, provider, store, diag, arcadia, espejo }) {
    this.x = executor; this.provider = provider; this.store = store; this.diag = diag;
    this._src = { arcadia, espejo };
    this.list = parseFundLives(process.env.FUND_LIVES);
    this.dry = String(process.env.FUND_LIVES_DRY ?? "1") !== "0";
    this.maxFeePct = Number(process.env.FUND_LIVES_MAX_FEE_PCT ?? 3);
    this.busy = false; this.rehearsed = new Set();
  }
  get me() { return this.x?.wallet?.address; }
  src(name) { const s = this._src[name]; return typeof s === "function" ? s() : s; }
  async init() { this.s = (await this.store.get("livefund")) ?? { runs: {} }; return this; }
  async save() { await this.store.set("livefund", this.s); }
  async note(m) { await this.diag(`fondeo-lives: ${m}`); }
  /** USDC de Base ya retirado que espera el puente: ni el DCA ni las recargas lo usan. */
  reserveUsd() {
    let t = 0;
    for (const r of Object.values(this.s?.runs ?? {})) if (r.step === "retiro" || r.step === "puente") for (const p of r.parts ?? []) if (p.done) t += p.got ?? 0;
    return t;
  }
  start() {
    const go = () => this.tick().catch((e) => this.note(`error ${(e.shortMessage || e.message || String(e)).slice(0, 180)}`).catch(() => {}));
    setTimeout(go, 45_000); this.timer = setInterval(go, 120_000);
  }

  async tick() {
    if (this.busy) return; this.busy = true;
    try {
      for (const e of this.list) {
        const r = this.s.runs[e.tag];
        if (r && (r.step === "hecho" || r.step === "parado")) continue;
        if (this.dry) { if (!this.rehearsed.has(e.tag)) { this.rehearsed.add(e.tag); await this.rehearse(e); } continue; }
        await this.run(e); return; // de a uno por vuelta
      }
    } finally { this.busy = false; await this.save().catch(() => {}); }
  }

  checkDest(e) {
    if (e.tag.toLowerCase().startsWith("tl")) {
      const d = tlWallet().address;
      if (d.toLowerCase() !== e.dest.toLowerCase()) return `la cuenta ${e.dest} no es la wallet derivada del live de TECHO LENTO (${d})`;
    }
    if (e.tag.toLowerCase().startsWith("todas")) {
      const d = todasWallet("long").address;
      if (d.toLowerCase() !== e.dest.toLowerCase()) return `la cuenta ${e.dest} no es la cartera de longs derivada de entrar en todas (${d})`;
    }
    if (e.tag.toLowerCase().startsWith("tijera-nr")) {
      const d = nrWallet("long").address;
      if (d.toLowerCase() !== e.dest.toLowerCase()) return `la cuenta ${e.dest} no es la cartera de longs derivada de Tijera nunca reabrir (${d})`;
    }
    if (e.tag.toLowerCase().startsWith("agot")) {
      const d = agotWallet().address;
      if (d.toLowerCase() !== e.dest.toLowerCase()) return `la cuenta ${e.dest} no es la cuenta derivada del live de Agotamiento (${d})`;
    }
    if (this.me && e.dest.toLowerCase() === this.me.toLowerCase()) return "la cuenta es la del bot (ahí vive el corto de la beefy-op)";
    return null;
  }

  /** Lo más que la arcadia puede dar ahora (≤ usd), según su plan de retiro (dejarla ≥ $25; si su cbBTC de XLend no alcanza,
   *  compra el que falte con USDC de XLend: withdrawPlan3Trim), con 3 % de margen por el movimiento del precio. */
  async arcadiaMax(usd) {
    const a = this.src("arcadia");
    if (!a?.read || !a?.planFor) return 0;
    const r = await a.read();
    if (a.planFor(r, usd).ok) return usd;
    let lo = 0, hi = usd;
    for (let i = 0; i < 30; i++) { const m = (lo + hi) / 2; if (a.planFor(r, m).ok) lo = m; else hi = m; }
    return Math.floor(lo * 0.97 * 100) / 100;
  }
  /** Reparto del retiro: arcadia primero; lo que no alcance sale de la espejo (Jose 2026-12-09). */
  async planParts(e) {
    if (e.src !== "arcadia") return [{ src: e.src, usd: e.usd }];
    const can = await this.arcadiaMax(e.usd);
    if (can >= e.usd) return [{ src: "arcadia", usd: e.usd }];
    if (can < 5) return [{ src: "espejo", usd: e.usd }];
    return [{ src: "arcadia", usd: can }, { src: "espejo", usd: +(e.usd - can).toFixed(2) }];
  }

  // ---------------------------------------------------------------- ensayo (no envía nada)
  async rehearse(e) {
    const lines = [];
    try {
      const bad = this.checkDest(e);
      if (bad) { await this.note(`ENSAYO ${e.tag}: NO · ${bad} · no se envió nada`); return; }
      const parts = await this.planParts(e);
      for (const p of parts) lines.push(`${p.src} $${p.usd}: ${await this.rehearseSource(p.src, p.usd)}`);
      lines.push(`Relay: ${await this.rehearseRelay(e.usd + 0.05 * parts.length, e.dest)}`);
      await this.note(`ENSAYO ${e.tag} ($${e.usd} → Hyperliquid ${e.dest}): ${lines.join(" | ")} · no se envió nada (FUND_LIVES_DRY=1)`);
    } catch (err) { await this.note(`ENSAYO ${e.tag}: error ${(err.shortMessage || err.message || String(err)).slice(0, 200)} · ${lines.join(" | ")} · no se envió nada`); }
  }
  async rehearseSource(name, usd) {
    const s = this.src(name);
    if (!s?.withdrawToWallet) return `la ${name} no está activa`;
    if (name === "espejo") { const h = await s.rehearseWithdraw(usd); return h.ok ? `SIMULA BIEN · ${h.text}` : `NO · ${h.why}`; }
    const r = await s.read();
    if (!r.inRange) return "NO · fuera de rango";
    const h = await s.rehearsePlan(r, usd);
    return h.ok ? `SIMULA BIEN · ${h.text}` : `NO · ${h.why}`;
  }
  async quote(usd, dest) {
    const amt = ethers.parseUnits((Math.floor(usd * 100) / 100).toFixed(2), 6);
    const body = { user: this.me, recipient: dest, originChainId: BASE_ID, destinationChainId: HL_ID, originCurrency: BASE_USDC, destinationCurrency: HL_USDC, amount: amt.toString(), tradeType: "EXACT_INPUT" };
    const res = await fetch(`${process.env.RELAY_API || "https://api.relay.link"}/quote/v2`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
    const q = await res.json().catch(() => null);
    if (!res.ok) throw new Error(`Relay ${res.status}: ${(q?.message ?? "").slice(0, 160)}`);
    return { q, amt };
  }
  async guardOk(tx) {
    const g = this.x?.guard; if (!g) return null;
    try { await g.check({ from: this.me, ...tx }); return null; } catch (e) { return e.message; }
  }
  async rehearseRelay(usd, dest) {
    const { q, amt } = await this.quote(usd, dest);
    const c = checkQuote(q, { dest, maxFeePct: this.maxFeePct });
    if (!c.ok) return `NO · ${c.why}`;
    const have = BigInt(await this.provider.call({ to: BASE_USDC, data: I.encodeFunctionData("balanceOf", [this.me]) }));
    const out = [];
    for (const t of c.qp.txs) {
      const g = await this.guardOk(t);
      if (g) { out.push(`${t.step} BLOQUEADA por la guardia (${g})`); continue; }
      const isApprove = t.data.slice(0, 10).toLowerCase() === "0x095ea7b3";
      if (isApprove || have >= amt) { try { await this.provider.call({ from: this.me, to: t.to, data: t.data, value: t.value }); out.push(`${t.step} simula`); } catch (e) { out.push(`${t.step} ${isApprove ? "NO simula" : "no simula aún (falta el approve)"}: ${(e.shortMessage || e.message).slice(0, 60)}`); } }
      else out.push(`${t.step} se simula al enviarse (hoy hay $${ethers.formatUnits(have, 6)} USDC en la wallet)`);
    }
    return `destinatario ${c.rcp} = pedido · comisión ${c.feePct.toFixed(2)} % · $${c.qp.inUsd.toFixed(2)} → $${c.qp.outUsd.toFixed(2)} · ${c.qp.txs.length} tx (${out.join("; ")}) · guardia de retiros OK`;
  }

  // ---------------------------------------------------------------- envío real
  async run(e) {
    const r = (this.s.runs[e.tag] ??= { step: "retiro", tries: 0, at0: Date.now() });
    const bad = this.checkDest(e);
    if (bad) { r.step = "parado"; await this.note(`${e.tag}: se detiene · ${bad}`); return; }
    if (r.step === "retiro") {
      if (!r.parts) { r.parts = await this.planParts(e); await this.save(); await this.note(`${e.tag}: reparto del retiro ${r.parts.map((p) => `${p.src} $${p.usd}`).join(" + ")} → Hyperliquid ${e.dest}`); }
      for (const p of r.parts) {
        if (p.done) continue;
        const s = this.src(p.src);
        if (!s?.withdrawToWallet) { if (!r.noted) { r.noted = true; await this.note(`${e.tag}: la ${p.src} no está activa; espero`); } return; }
        r.tries++;
        const res = await s.withdrawToWallet(p.usd, `live ${e.tag}`);
        if (!res.ok) {
          // recibo perdido: no se sabe si la tx entró; nunca se repite a ciegas
          if (/sin recibo/.test(res.why)) { r.step = "parado"; await this.note(`${e.tag}: retiro de la ${p.src} SIN RECIBO · ${res.why} · se detiene para revisar a mano (no se repite)`); return; }
          if (p.src === "arcadia" && !/ocupada/.test(res.why) && ((p.fails = (p.fails ?? 0) + 1) >= 2 || res.fatal)) {
            // la arcadia no da ese monto: da lo que pueda y lo que falte sale de la espejo
            const can = res.fatal ? 0 : await this.arcadiaMax(p.usd * 0.9).catch(() => 0);
            const rest = +(p.usd - (can >= 5 ? can : 0)).toFixed(2), esp = r.parts.find((x) => x.src === "espejo" && !x.done);
            r.parts = r.parts.filter((x) => x !== p && x !== esp);
            if (can >= 5) r.parts.push({ src: "arcadia", usd: can });
            r.parts.push({ src: "espejo", usd: +((esp?.usd ?? 0) + rest).toFixed(2) });
            await this.save();
            await this.note(`${e.tag}: la arcadia no puede dar $${p.usd} (${res.why}) · nuevo reparto ${r.parts.filter((x) => !x.done).map((x) => `${x.src} $${x.usd}`).join(" + ")}`); return;
          }
          await this.note(`${e.tag}: retiro de $${p.usd} de la ${p.src} no se pudo · ${res.why}${res.fatal || r.tries >= 15 ? " · se detiene" : " · reintento en 2 min"}`);
          if (res.fatal || r.tries >= 15) r.step = "parado";
          return;
        }
        p.done = true; p.got = res.usd; p.at = Date.now(); await this.save();
        await this.note(`${e.tag}: $${res.usd.toFixed(2)} retirados de la ${p.src} a la wallet de Base`);
      }
      r.got = +r.parts.reduce((a, p) => a + (p.got ?? 0), 0).toFixed(6); r.step = "puente"; r.btries = 0; await this.save();
    }
    if (r.step === "puente") {
      r.btries = (r.btries ?? 0) + 1;
      try {
        const out = await this.relay(r.got, e.dest, e.tag);
        r.step = "hecho"; r.out = out.out; r.hashes = out.hashes; r.at = Date.now(); await this.save();
        await this.note(`${e.tag}: HECHO · $${r.got.toFixed(2)} (${r.parts.map((p) => `${p.src} $${(p.got ?? 0).toFixed(2)}`).join(" + ")}) → ~$${out.out.toFixed(2)} en la cuenta de Hyperliquid ${e.dest}`);
      } catch (err) {
        const sentMoney = err.sentMoney;
        await this.note(`${e.tag}: puente falló (${r.btries}) · ${(err.shortMessage || err.message || String(err)).slice(0, 200)}${sentMoney || r.btries >= 8 ? " · se detiene (revisar a mano)" : " · el USDC sigue en la wallet; reintento en 2 min"}`);
        if (sentMoney || r.btries >= 8) r.step = "parado";
      }
    }
  }

  // ---------------------------------------------------------------- depósito del día a un live (NLP_ADD_TO=techo-lento|bb7)
  // Jose 2026-12-10: "vamos a integrar todas las estrategias live a la carrera" → el depósito diario puede ir a la cuenta de
  // Hyperliquid de un live de perpetuos. Usa el mismo puente (Relay) y los mismos chequeos que el fondeo.
  liveDest(who) {
    if (who === "techo-lento") return tlWallet().address;
    if (who === "bb7") return ethers.getAddress(String(process.env.LIVE_BB7_ACCOUNT || "0xb1a3a235DEeA70E67Df4827c3cE6B9B14a4fa076").toLowerCase());
    if (who === "todas") return todasWallet("long").address; // Jose 2026-12-14: entrar en todas entra a la carrera
    if (who === "tijera-nr") return nrWallet("long").address; // Jose 2026-12-29: live "nunca reabrir" (Partir Tijera en dos)
    if (who === "agotamiento") return agotWallet().address; // Jose 2026-12-27: Agotamiento recibe el depósito tras 4 reportes seguidos ganando
    if (who === "bb5" && process.env.LIVE_BB5_ACCOUNT) return ethers.getAddress(String(process.env.LIVE_BB5_ACCOUNT).toLowerCase()); // Jose 2026-12-20: live de Bollinger 5m ARB
    return null;
  }
  /** true-ish {ok, usd, out}; {ok:false, why, fatal?, sent?}: sent = puede haber salido dinero (no se reintenta). */
  async depositToLive(who, usd) {
    const dest = this.liveDest(who);
    if (!dest) return { ok: false, why: `"${who}" no es un live conocido`, fatal: true };
    const bad = this.checkDest({ tag: who === "techo-lento" ? "tl-deposito" : who === "todas" ? "todas-deposito" : who === "bb5" ? "bb5-deposito" : who === "agotamiento" ? "agot-deposito" : who === "tijera-nr" ? "tijera-nr-deposito" : "bb7-deposito", dest });
    if (bad) return { ok: false, why: bad, fatal: true };
    if (this.busy) return { ok: false, why: "el fondeo de lives está ocupado" };
    if (!(usd >= 5)) return { ok: false, why: `monto $${usd} muy chico` };
    this.busy = true;
    try {
      const out = await this.relay(usd, dest, `depósito del día → ${who}`);
      (this.s.deposits ??= []).push({ t: Date.now(), who, usd, out: out.out, txs: out.hashes }); this.s.deposits = this.s.deposits.slice(-60);
      await this.save();
      await this.note(`depósito del día → ${who} HECHO: $${usd.toFixed(2)} de Base → ~$${out.out.toFixed(2)} en Hyperliquid ${dest}`);
      return { ok: true, usd, out: out.out };
    } catch (err) {
      const why = (err.shortMessage || err.message || String(err)).slice(0, 200);
      return { ok: false, why, sent: !!err.sentMoney, fatal: !!err.sentMoney };
    } finally { this.busy = false; }
  }

  async relay(usd, dest, tag) {
    const me = this.me;
    const { q, amt } = await this.quote(usd, dest);
    const have = BigInt(await this.provider.call({ to: BASE_USDC, data: I.encodeFunctionData("balanceOf", [me]) }));
    if (have < amt) throw new Error(`USDC en Base ${ethers.formatUnits(have, 6)}, faltan para $${ethers.formatUnits(amt, 6)}`);
    const c = checkQuote(q, { dest, maxFeePct: this.maxFeePct });
    if (!c.ok) throw new Error(c.why);
    const hashes = [];
    for (const t of c.qp.txs) {
      const isApprove = t.data.slice(0, 10).toLowerCase() === "0x095ea7b3";
      const tx = { from: me, to: t.to, data: t.data, value: t.value };
      const g = await this.guardOk(t); if (g) throw new Error(`guardia de retiros: ${g}`);
      try { await this.provider.call(tx); } catch (e) { const er = new Error(`${t.step} no simula: ${(e.shortMessage || e.message).slice(0, 120)}`); er.sentMoney = hashes.some((h) => !h.approve); throw er; }
      const gasLimit = (await this.provider.estimateGas(tx)) * 13n / 10n;
      await this.note(`${tag}: ensayo OK de ${t.step} (Relay → ${c.rcp}, comisión ${c.feePct.toFixed(2)} %, $${c.qp.inUsd.toFixed(2)} → $${c.qp.outUsd.toFixed(2)}) · se envía`);
      let sent;
      try { sent = await this.x.withSender((w) => w.sendTransaction({ to: t.to, data: t.data, value: t.value, gasLimit })); }
      catch (e) { const er = new Error(`${t.step} no se envió: ${(e.shortMessage || e.message).slice(0, 120)}`); er.sentMoney = hashes.some((h) => !h.approve); throw er; }
      const rc = await this.provider.waitForTransaction(sent.hash, 1, 180_000);
      if (!rc || rc.status !== 1) { const er = new Error(`${t.step} ${sent.hash} ${rc ? "revertida" : "sin recibo"}`); er.sentMoney = !isApprove && !rc ? true : hashes.some((h) => !h.approve); throw er; }
      hashes.push({ hash: sent.hash, step: t.step, approve: isApprove });
    }
    const out = c.qp.outUsd;
    await this.note(`${tag}: puente $${ethers.formatUnits(amt, 6)} USDC de Base → ~$${out.toFixed(2)} a Hyperliquid ${dest} vía Relay (comisión ${c.feePct.toFixed(2)} %) · txs ${hashes.map((h) => h.hash).join(", ")}`);
    return { out, hashes: hashes.map((h) => h.hash) };
  }
}
