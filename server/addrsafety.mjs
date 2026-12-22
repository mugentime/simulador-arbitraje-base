// Defensa contra direcciones imitadas (orden de Jose 2026-12-22: "si estamos siendo objetivo necesitamos reforzar medidas
// de seguridad"). Tras cada depósito aparecen envíos de un "USDC" falso desde la wallet hacia direcciones que copian el
// inicio y el final de una dirección real (p. ej. 0x2df133…3df7 imitando a Bridge2 de Hyperliquid 0x2Df1c5…3dF7): es
// envenenamiento de direcciones, para que alguien copie la falsa del historial.
//
// Direcciones conocidas = las que el código tiene escritas (server/, src/, services/), la propia wallet, WITHDRAW_WHITELIST y
// las variables de entorno cuyo valor completo es una dirección (cuentas de los live). Una dirección que NO es conocida pero
// comparte con una conocida los 4 primeros y los 4 últimos caracteres hex es una IMITACIÓN: la guardia la bloquea.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ADDR = /\b0x[0-9a-fA-F]{40}\b/g;
const isAddr = (x) => /^0x[0-9a-f]{40}$/.test(x);

let srcCache = null;
/** Direcciones escritas en el código del repositorio (se leen una vez). */
export function sourceAddresses() {
  if (srcCache) return srcCache;
  const out = new Set();
  const walk = (d, depth = 0) => {
    let names = []; try { names = readdirSync(d); } catch { return; }
    for (const n of names) {
      if (n === "node_modules" || n.startsWith(".")) continue;
      const p = join(d, n); let st; try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) { if (depth < 4) walk(p, depth + 1); continue; }
      if (!/\.(mjs|js|cjs|py|json|sol)$/.test(n) || st.size > 3_000_000) continue;
      try { for (const m of readFileSync(p, "utf8").matchAll(ADDR)) out.add(m[0].toLowerCase()); } catch { /* */ }
    }
  };
  for (const d of ["server", "src", "services", "contracts"]) walk(join(ROOT, d));
  return (srcCache = out);
}

/** Variables de entorno cuyo valor (o cada parte separada por comas) es exactamente una dirección. Nunca lee llaves:
 *  una llave privada tiene 64 hex y no pasa el filtro de 40. */
export function envAddresses() {
  const out = new Set();
  for (const [k, v] of Object.entries(process.env)) {
    if (/KEY|SECRET|TOKEN|PASS|MNEMONIC|SEED/i.test(k)) continue;
    for (const part of String(v ?? "").split(/[,\s]+/)) { const a = part.trim().toLowerCase(); if (isAddr(a)) out.add(a); }
  }
  return out;
}

/** true si a imita a b: distintas, pero con los mismos 4 primeros y 4 últimos caracteres hex. */
export function looksLike(a, b) {
  a = String(a || "").toLowerCase(); b = String(b || "").toLowerCase();
  if (!isAddr(a) || !isAddr(b) || a === b) return false;
  return a.slice(2, 6) === b.slice(2, 6) && a.slice(-4) === b.slice(-4);
}

/** Devuelve la dirección conocida que `addr` imita, o null (también null si `addr` es conocida). */
export function imitates(addr, known) {
  const a = String(addr || "").toLowerCase();
  if (!isAddr(a) || known.has(a)) return null;
  for (const k of known) if (looksLike(a, k)) return k;
  return null;
}
