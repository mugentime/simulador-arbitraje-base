// tlAccount: valor y margen libre de la cuenta del live de TECHO LENTO, estándar y unificada (Jose 2026-12-13: el live leía $110
// de una cuenta unificada con $212.81 y omitía todo "sin margen").
import assert from "node:assert/strict";
import { tlAccount } from "../server/techolive.mjs";

// lectura real del 14 dic 2026 05:5x UTC (cuenta unificada, 12 cortos aislados)
const ch = { marginSummary: { accountValue: "59.434728", totalMarginUsed: "59.434728" }, withdrawable: "0.0" };
const spot = { total: 212.8079, hold: 59.405614 };
let a = tlAccount(ch, spot, "unifiedAccount");
assert.equal(a.unified, true);
assert.equal(a.account, 212.8079);
assert.ok(Math.abs(a.free - 153.402286) < 1e-9, "libre = total − retenido");
assert.equal(a.used, 59.434728);
// portfolio margin igual que unificada
assert.equal(tlAccount(ch, spot, "portfolioMargin").account, 212.8079);
// modo sin leer: unificada si el spot tiene retención y hay margen en uso
assert.equal(tlAccount(ch, spot, null).unified, true);
// cuenta estándar: el estado de perps manda (el spot no se toca)
const std = { marginSummary: { accountValue: "211.95", totalMarginUsed: "97.89" }, withdrawable: "114.05" };
a = tlAccount(std, { total: 0, hold: 0 }, "disabled");
assert.deepEqual(a, { account: 211.95, used: 97.89, free: 114.05, unified: false });
assert.equal(tlAccount(std, null, "unifiedAccount").unified, false, "sin lectura del spot no se inventa");
assert.equal(tlAccount(std, { total: 5, hold: 1 }, "default").unified, false);
console.log("test_techolive_unified OK");
