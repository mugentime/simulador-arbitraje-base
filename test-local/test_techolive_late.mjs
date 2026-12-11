// node test-local/test_techolive_late.mjs — señales tardías del paper en el live de TECHO LENTO (Jose 2026-12-11)
import assert from "node:assert/strict";
process.env.PRIVATE_KEY ??= "0x" + "33".repeat(32);
const { lateOk, opUsd } = await import("../server/techolive.mjs");
const P = { entrada: 10.949, tp: 10.74796875, sl: 11.2 }; // COMP 11 dic: el paper la publicó 17 min tarde
assert.equal(lateOk(2.3, 10.9, P).ok, true);                    // fresca: como siempre
assert.equal(lateOk(17, 10.96, P).ok, true);                    // tardía, precio arriba de la entrada (mejor para el corto)
assert.equal(lateOk(17, 10.91, P).late, true);                  // tardía, recorrió ~19 % del camino al TP → entra
assert.equal(lateOk(17, 10.88, P).ok, false);                   // recorrió ~34 % → no
assert.match(lateOk(50, 10.95, P).why, /máximo 45/);           // tope duro
assert.equal(opUsd(122.85, { usd: 10, usdPct: 0.15145 }), 18.6);
console.log("ok test_techolive_late");
