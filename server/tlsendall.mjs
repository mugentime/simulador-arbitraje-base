// Envío único de TODO el saldo de la cuenta del live de TECHO LENTO a otra cuenta (Jose 2026-12-17: "Deten techo lento…
// No podemos con esas perdidas… Pasa todo su capital a entrar a todas"). Corre en el servicio live-techo-lento en lugar del bot
// (SCRIPT_B64 = gzip + base64 de este archivo) una vez que TL_STOP=1 cerró todo. Nunca dos veces: antes de enviar busca en el
// ledger un envío a TL_SEND_TO posterior a TL_SEND_AFTER_MS; tras un intento espera 10 min a que el ledger lo muestre.
import { HttpTransport, InfoClient, ExchangeClient } from "@nktkas/hyperliquid";
import { ethers } from "ethers";
import http from "node:http";
const log = (m) => console.log(`${new Date().toISOString().replace("T", " ").slice(0, 19)} ${m}`);
const pk = process.env.PRIVATE_KEY.trim(), k = pk.startsWith("0x") ? pk : `0x${pk}`;
const w = new ethers.Wallet(ethers.keccak256(ethers.concat([ethers.getBytes(k), ethers.toUtf8Bytes("techo-lento")])));
const me = w.address, to = (process.env.TL_SEND_TO ?? "").trim(), id = process.env.TL_SEND_ID ?? "envio", after = Number(process.env.TL_SEND_AFTER_MS ?? 0);
const t = new HttpTransport({ timeout: 20_000 }), info = new InfoClient({ transport: t }), ex = new ExchangeClient({ transport: t, wallet: w });
const uni = (m) => m === "unifiedAccount" || m === "portfolioMargin";
const mode = async (u) => { try { const j = await info.userAbstraction({ user: u }); return typeof j === "string" ? j : null; } catch { return null; } };
let state = { id, wallet: me, to, hecho: false }, tried = 0;
async function step() {
  if (state.hecho) return;
  if (!/^0x[0-9a-fA-F]{40}$/.test(to) || to.toLowerCase() === me.toLowerCase()) { log(`ERROR ENVIO ${id}: destino inválido ${to}`); return; }
  const ups = (await info.userNonFundingLedgerUpdates({ user: me, startTime: after || Date.now() - 86400_000 })) ?? [];
  const hit = ups.find((u) => { const d = u?.delta ?? {}; return ["send", "usdSend", "spotTransfer"].includes(d.type) && String(d.user ?? "").toLowerCase() === me.toLowerCase() && String(d.destination ?? "").toLowerCase() === to.toLowerCase(); });
  if (hit) { state = { ...state, hecho: true, usd: Number(hit.delta.amount ?? hit.delta.usdc ?? 0), tx: hit.hash, t: hit.time }; log(`LIVE ENVIO HECHO ${id}: $${state.usd.toFixed(2)} a ${to} (confirmado en el ledger, tx ${hit.hash})`); return; }
  if (tried && Date.now() - tried < 600_000) return;
  const [ch, oo, m] = await Promise.all([info.clearinghouseState({ user: me }), info.frontendOpenOrders({ user: me }), mode(me)]);
  if (ch.assetPositions.some((a) => Number(a.position.szi) !== 0) || oo.length) { log(`ENVIO ${id} esperando: quedan posiciones u órdenes abiertas (pon TL_STOP=1 con el bot primero)`); return; }
  const sp = await info.spotClearinghouseState({ user: me });
  const bal = uni(m) ? Number(sp.balances.find((b) => b.coin === "USDC")?.total ?? 0) : Number(ch.withdrawable);
  const amt = Math.floor(bal * 100) / 100;
  if (!(amt >= 1)) { log(`ENVIO ${id}: saldo insuficiente ($${bal})`); return; }
  const dm = await mode(to);
  tried = Date.now();
  let how;
  if (uni(m)) {
    const u = (await info.spotMeta()).tokens.find((x) => x.name === "USDC");
    how = `sendAsset spot→${uni(dm) ? "spot" : "perp"}`;
    await ex.sendAsset({ destination: to, sourceDex: "spot", destinationDex: uni(dm) ? "spot" : "", token: `${u.name}:${u.tokenId}`, amount: amt.toFixed(2) });
  } else { how = "usdSend"; await ex.usdSend({ destination: to, amount: amt.toFixed(2) }); }
  state = { ...state, hecho: true, usd: amt, como: how, t: Date.now() };
  log(`LIVE ENVIO HECHO ${id}: $${amt.toFixed(2)} a ${to} (${how}; destino ${dm})`);
}
log(`LIVE DETENIDO · envío único ${id}: todo el saldo de ${me} → ${to}`);
const go = () => step().catch((e) => log(`ERROR ENVIO ${id}: ${(e.message || String(e)).slice(0, 200)}`));
go(); setInterval(go, 60_000);
setInterval(() => log(`LIVE DETENIDO ${JSON.stringify(state)}`), 3600_000);
http.createServer((q, r) => { r.writeHead(200, { "content-type": "application/json" }); r.end(JSON.stringify(state)); }).listen(Number(process.env.PORT || 8080));
