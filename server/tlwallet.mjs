// Wallet del live de TECHO LENTO (Jose 2026-12-09: "wallet derivada"): se calcula a partir de la llave del bot, así nadie
// guarda otra llave y quien tenga PRIVATE_KEY la recupera. Su cuenta de Hyperliquid es aparte de la del bot (ahí vive el corto
// de ETH de la beefy-op; Hyperliquid junta todo en una posición por moneda y no deja crear subcuentas con poco volumen).
import { ethers } from "ethers";

export function tlKey(pk = process.env.PRIVATE_KEY) {
  if (!pk) throw new Error("falta PRIVATE_KEY");
  const k = pk.trim().startsWith("0x") ? pk.trim() : `0x${pk.trim()}`;
  return ethers.keccak256(ethers.concat([ethers.getBytes(k), ethers.toUtf8Bytes("techo-lento")]));
}
export const tlWallet = (pk) => new ethers.Wallet(tlKey(pk));
/** Carteras del live de "entrar en todas" (Jose 2026-12-14): misma derivación con las etiquetas "todas-long" / "todas-short"
 *  (server/todaslive.mjs las calcula igual). El depósito del día (NLP_ADD_TO=todas) va a la de longs; el bot lo reparte. */
export function todasKey(side = "long", pk = process.env.PRIVATE_KEY) {
  if (!pk) throw new Error("falta PRIVATE_KEY");
  const k = pk.trim().startsWith("0x") ? pk.trim() : `0x${pk.trim()}`;
  return ethers.keccak256(ethers.concat([ethers.getBytes(k), ethers.toUtf8Bytes(`todas-${side}`)]));
}
export const todasWallet = (side = "long", pk) => new ethers.Wallet(todasKey(side, pk));
/** Cuenta del live de Agotamiento (Jose 2026-12-25: "prefiero que agotamiento tenga su propio capital"): misma derivación con la
 *  etiqueta "agotamiento" (services/agotamiento.py la calcula igual: keccak256(llave ‖ "agotamiento")). Destino del depósito del
 *  día con NLP_ADD_TO=agotamiento (Jose 2026-12-27: puede recibirlo tras ganar 4 reportes seguidos de la carrera). */
export function agotKey(pk = process.env.PRIVATE_KEY) {
  if (!pk) throw new Error("falta PRIVATE_KEY");
  const k = pk.trim().startsWith("0x") ? pk.trim() : `0x${pk.trim()}`;
  return ethers.keccak256(ethers.concat([ethers.getBytes(k), ethers.toUtf8Bytes("agotamiento")]));
}
export const agotWallet = (pk) => new ethers.Wallet(agotKey(pk));
/** Carteras del live "nunca reabrir" de Tijera (Jose 2026-12-29: "Partir Tijera en dos"): etiquetas "tijera-nr-long" / "tijera-nr-short",
 *  igual que server/todaslive.mjs con WALLET_LABEL=tijera-nr. Destino del depósito del día con NLP_ADD_TO=tijera-nr. */
export function nrKey(side = "long", pk = process.env.PRIVATE_KEY) {
  if (!pk) throw new Error("falta PRIVATE_KEY");
  const k = pk.trim().startsWith("0x") ? pk.trim() : `0x${pk.trim()}`;
  return ethers.keccak256(ethers.concat([ethers.getBytes(k), ethers.toUtf8Bytes(`tijera-nr-${side}`)]));
}
export const nrWallet = (side = "long", pk) => new ethers.Wallet(nrKey(side, pk));
