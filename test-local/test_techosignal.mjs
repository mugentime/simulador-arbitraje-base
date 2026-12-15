// Valida server/techosignal.mjs contra el paper de TECHO LENTO: con las mismas velas debe dar las mismas operaciones.
// Uso: node test-local/test_techosignal.mjs <dir de velas> <ahora_ms del RESUMEN del paper>
import fs from "node:fs";
import { simulate, UNIVERSO, BAR } from "../server/techosignal.mjs";
const [dir, nowS] = process.argv.slice(2); const now = Number(nowS), INICIO = 1796742900000;
const meta = JSON.parse(fs.readFileSync(`${dir}/meta.json`));
const lev = Object.fromEntries(meta.universe.map((u) => [u.name, Math.min(5, u.maxLeverage)]));
const byCoin = {};
for (const c of UNIVERSO) if (lev[c] && fs.existsSync(`${dir}/${c}.json`)) byCoin[c] = JSON.parse(fs.readFileSync(`${dir}/${c}.json`)).filter((x) => x[0] <= now);
const { trades, opens, skips } = simulate(byCoin, (c) => lev[c], INICIO, now - BAR);
const FEE_IN = 0.00095, FEE_TP = 0.00015, FEE_SL = 0.00095;
const pnl = trades.reduce((a, t) => a + ((t.entrada - t.salida) / t.entrada - FEE_IN - (t.motivo === "tp" ? FEE_TP : FEE_SL)) * 10, 0);
const wins = trades.filter((t) => t.motivo === "tp").length;
console.log(JSON.stringify({ operaciones: trades.length, tp: wins, pnl_sin_funding: +pnl.toFixed(2), abiertas: Object.keys(opens).length, skips, monedas: Object.keys(byCoin).length }));
