// Baja velas de 15 min de HL para validar server/techosignal.mjs contra el paper (uso: node fetch_techo_candles.mjs <dir>).
import { UNIVERSO, N, BAR } from "../server/techosignal.mjs";
import fs from "node:fs";
const dir = process.argv[2], INICIO = 1796742900000;
const post = async (b) => { for (let k = 0; k < 8; k++) { const r = await fetch("https://api.hyperliquid.xyz/info", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }); if (r.status === 429) { await new Promise((z) => setTimeout(z, 5000 + 5000 * k)); continue; } return r.json(); } throw new Error("429"); };
const meta = await post({ type: "meta" });
fs.writeFileSync(`${dir}/meta.json`, JSON.stringify(meta));
for (const coin of UNIVERSO) {
  let out = [], s = INICIO - (N + 5) * BAR; const end = Date.now() + BAR;
  for (;;) { const d = await post({ type: "candleSnapshot", req: { coin, interval: "15m", startTime: s, endTime: end } }); if (!d?.length) break; out.push(...d.map((x) => [x.t, +x.o, +x.h, +x.l, +x.c])); if (d.length < 4000) break; s = d.at(-1).t + 1; }
  fs.writeFileSync(`${dir}/${coin}.json`, JSON.stringify(out)); await new Promise((z) => setTimeout(z, 1200));
}
console.log("ok", Date.now());
