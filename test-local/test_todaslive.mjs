// LIVE "entrar en todas" (server/todaslive.mjs): funciones puras.
import assert from "node:assert/strict";
import { ethers } from "ethers";
import { deriveKey, volOf, tandaPlan, pickCoins, sizeUp, trailStep, equalizePlan, marginEqualizePlan, sendPlan, acct, ledgerMov, nextTanda, lotSum } from "../server/todaslive.mjs";

const near = (a, b, t = 1e-9) => assert.ok(Math.abs(a - b) <= t * Math.max(1, Math.abs(b)), `${a} ≉ ${b}`);

// carteras derivadas: deterministas, distintas entre sí y de la de TECHO LENTO
{
  const pk = "0x" + "11".repeat(32);
  const L = new ethers.Wallet(deriveKey(pk, "todas-long")).address, S = new ethers.Wallet(deriveKey(pk, "todas-short")).address, T = new ethers.Wallet(deriveKey(pk, "techo-lento")).address;
  assert.equal(L, new ethers.Wallet(deriveKey(pk.slice(2), "todas-long")).address);
  assert.ok(L !== S && L !== T && S !== T);
  assert.throws(() => deriveKey(undefined, "x"), /PRIVATE_KEY/);
}
// tamaño: $250 → $125 por cartera → $156.25 por tanda a 5x → 13 monedas de $12.02 (MIN_LEG_USD 12)
{
  const p = tandaPlan(125, 27, { lev: 5, minLeg: 12, maxCoins: 0 });
  assert.equal(p.n, 13); near(p.legUsd, 156.25 / 13);
  assert.equal(tandaPlan(125, 10, { lev: 5, minLeg: 12, maxCoins: 0 }).n, 10); // no más que las candidatas
  assert.equal(tandaPlan(125, 27, { lev: 5, minLeg: 12, maxCoins: 9 }).n, 9);
  assert.equal(tandaPlan(500, 27, { lev: 5, minLeg: 12, maxCoins: 0 }).n, 27); // con más dinero llega a las 27
  assert.equal(tandaPlan(5, 27, { lev: 5, minLeg: 12, maxCoins: 0 }).n, 0);
  assert.equal(tandaPlan(107, 27, { lev: 5, minLeg: 10.28, maxCoins: 0 }).n, 13); // doc 99: $214 → 13 monedas de $10.29
}
// volatilidad y selección: top 30 % en orden de volatilidad
{
  assert.equal(volOf([1, 2]), null);
  const cl = Array.from({ length: 169 }, (_, i) => 100 * (1 + 0.01 * Math.sin(i)));
  assert.ok(volOf(cl) > 0.005);
  const vols = Array.from({ length: 90 }, (_, i) => ({ coin: `C${i}`, vol: i === 5 ? null : i / 1000 }));
  const { top, coins } = pickCoins(vols, 13, 0.3);
  assert.equal(top.length, 27); assert.equal(coins.length, 13); assert.equal(coins[0], "C89"); assert.equal(coins[12], "C77");
}
// tamaño redondeado hacia arriba: nunca menos del nocional pedido
{
  for (const [usd, px, d] of [[12.02, 0.0468, 0], [12.02, 45600, 5], [12.02, 1389, 4], [12.02, 0.1093, 0]]) { const sz = sizeUp(usd, px, d); assert.ok(sz * px >= usd - 1e-9, `${sz}×${px}`); }
}
// trailing 3 % solo en ganancia
{
  const L = { side: 1, entry: 100, peak: 100 };
  assert.equal(trailStep(L, 102).hit, false); // pico 102, stop 98.94 < entrada: no armado
  let s = trailStep({ ...L, peak: 104 }, 101); assert.equal(s.armed, true); assert.equal(s.hit, false); // stop 100.88
  s = trailStep({ ...L, peak: 104 }, 100.8); assert.equal(s.hit, true);
  assert.equal(trailStep({ ...L, peak: 100 }, 90).hit, false); // sin SL
  const S = { side: -1, entry: 100, peak: 100 };
  s = trailStep({ ...S, peak: 95 }, 97.9); assert.equal(s.armed, true); assert.equal(s.hit, true); // stop 97.85
  assert.equal(trailStep({ ...S, peak: 98 }, 100.9).hit, false); // stop 100.94 > entrada: no armado
  near(trailStep({ ...S, peak: 96 }, 95).peak, 95);
}
// emparejar: mitad de la diferencia, sin pasar del margen libre
{
  assert.deepEqual(equalizePlan({ eq: 250, free: 250 }, { eq: 0, free: 0 }), { from: "L", to: "S", usd: 125 });
  assert.equal(equalizePlan({ eq: 125.4, free: 50 }, { eq: 125, free: 50 }), null);
  assert.deepEqual(equalizePlan({ eq: 110, free: 30 }, { eq: 140, free: 4 }), { from: "S", to: "L", usd: 3.5 });
}
// margen de emergencia (doc 141): igualar margen/mantenimiento, no la equity
{
  // hoy (28 dic): L 2.82, S 3.56 → nada que hacer
  assert.equal(marginEqualizePlan({ eq: 577.75, maint: 204.74, free: 108 }, { eq: 582.83, maint: 163.84, free: 196 }, 2.5, null), null);
  // apretón: los cortos sueltos piden mucho mantenimiento. S 600/300 = 2.0 (bajo), L 600/60 = 10 → L manda hasta igualar
  const p = marginEqualizePlan({ eq: 600, maint: 60, free: 500 }, { eq: 600, maint: 300, free: 0 }, 2.5, null);
  assert.equal(p.from, "L"); assert.equal(p.to, "S");
  near(p.usd, 400); near(p.despues.L, 200 / 60); near(p.despues.S, 1000 / 300); // las dos en 3.33
  // emparejar la equity no habría ayudado: con equity igual S sigue en 2.0
  assert.equal(equalizePlan({ eq: 600, free: 500 }, { eq: 600, free: 0 }), null);
  // tope: la que manda se queda con $0.50 de margen libre
  near(marginEqualizePlan({ eq: 600, maint: 60, free: 100.25 }, { eq: 600, maint: 300, free: 0 }, 2.5, null).usd, 99.75);
  // sin margen libre que mandar → none (no se hace la transferencia de equity)
  assert.deepEqual(marginEqualizePlan({ eq: 600, maint: 60, free: 0.4 }, { eq: 600, maint: 300, free: 0 }, 2.5, null), { none: true });
  // emparejar la equity dejaría a L bajo el umbral → se reparte por margen
  const eqp = { from: "L", to: "S", usd: 100 }; // L 500/180 = 2.78 → 400/180 = 2.22
  const q = marginEqualizePlan({ eq: 500, maint: 180, free: 300 }, { eq: 300, maint: 60, free: 200 }, 2.5, eqp);
  // L pide más mantenimiento: en vez de mandar $100 a S, S le manda $100 a L y las dos quedan en 3.33
  assert.equal(q.from, "S"); near(q.usd, 100); near(q.despues.L, 600 / 180); near(q.despues.S, 200 / 60);
  // si emparejar la equity no baja a nadie del umbral, se deja la regla de siempre
  assert.equal(marginEqualizePlan({ eq: 500, maint: 100, free: 300 }, { eq: 300, maint: 60, free: 200 }, 2.5, eqp), null);
  // sin posiciones en ninguna → null
  assert.equal(marginEqualizePlan({ eq: 10, maint: 0, free: 10 }, { eq: 10, maint: 0, free: 10 }, 2.5, null), null);
}
// envío según el modo de cada cartera
{
  assert.equal(sendPlan("default", "default", "0xd", 12.345, "USDC:0x6d").how, "usdSend");
  assert.deepEqual(sendPlan("unifiedAccount", "default", "0xd", 250, "USDC:0x6d").args, { destination: "0xd", sourceDex: "spot", destinationDex: "", token: "USDC:0x6d", amount: "250.00" });
}
// valor de una cartera
{
  const ch = { marginSummary: { accountValue: "120", totalMarginUsed: "30" }, crossMaintenanceMarginUsed: "4", withdrawable: "90" };
  const a = acct(ch, { total: 5, hold: 0 }, "default"); near(a.eq, 125); near(a.free, 90); near(a.maint, 4); assert.equal(a.spotFree, 5);
  const u = acct(ch, { total: 260, hold: 30 }, "unifiedAccount"); near(u.eq, 260); near(u.free, 230);
}
// lo metido: lo que entra de fuera; las transferencias entre L y S no cuentan (solo su comisión)
{
  const L = "0x00000000000000000000000000000000000000aa", S = "0x00000000000000000000000000000000000000bb", B = "0x00000000000000000000000000000000000000cc";
  assert.deepEqual(ledgerMov({ time: 1, hash: "h", delta: { type: "send", user: B, destination: L, token: "USDC", amount: "250", fee: "0" } }, L, S), { t: 1, hash: "h", tipo: "send", usd: 250 });
  assert.equal(ledgerMov({ time: 2, hash: "h2", delta: { type: "send", user: S, destination: L, token: "USDC", amount: "10" } }, L, S), null);
  assert.deepEqual(ledgerMov({ time: 3, hash: "h3", delta: { type: "send", user: L, destination: S, token: "USDC", amount: "125", fee: "0" } }, L, S), { usd: -0, interno: true });
  assert.equal(ledgerMov({ time: 4, hash: "h4", delta: { type: "deposit", usdc: "50" } }, L, S).usd, 50);
  assert.equal(ledgerMov({ time: 5, hash: "h5", delta: { type: "accountClassTransfer", usdc: "5" } }, L, S), null);
}
// tandas a las 14:00 UTC
{
  assert.equal(new Date(nextTanda(Date.UTC(2026, 11, 15, 2, 0))).toISOString(), "2026-12-15T14:00:00.000Z");
  assert.equal(new Date(nextTanda(Date.UTC(2026, 11, 15, 14, 0))).toISOString(), "2026-12-16T14:00:00.000Z");
  near(lotSum([{ open: true, coin: "X", w: "L", side: 1, sz: 2 }, { open: true, coin: "X", w: "L", side: 1, sz: 3 }, { open: false, coin: "X", w: "L", side: 1, sz: 9 }], "X", "L"), 5);
}
console.log("ok test_todaslive");
