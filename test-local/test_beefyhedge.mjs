import assert from "node:assert/strict";
import { clmShare, hedgeNeed, perf } from "../server/beefyhedge.mjs";
// 10 % de las participaciones del CLM (vault 1:1)
let r = clmShare({ vaultShares: 10n * 10n ** 18n, ppfs: 10n ** 18n, bal0: 1000_000000n, bal1: 2n * 10n ** 18n, supply: 100n * 10n ** 18n });
assert.equal(r.a0, 100_000000n); assert.equal(r.a1, 2n * 10n ** 17n);
// ppfs 1.5 + CLM suelto
r = clmShare({ vaultShares: 10n ** 18n, ppfs: 15n * 10n ** 17n, clmLoose: 5n * 10n ** 17n, bal0: 100n, bal1: 100n, supply: 4n * 10n ** 18n });
assert.equal(r.sh, 2n * 10n ** 18n); assert.equal(r.a0, 50n);
// corto: objetivo −0.06 ETH a $1500 = $90; corto actual −0.055 → desfase $7.5 < umbral max(10 % de 90, 10.5) → no
assert.equal(hedgeNeed(-0.06, -0.055, 1500, 4).sz, 0);
// desfase $15 → vende 0.01
let o = hedgeNeed(-0.06, -0.05, 1500, 4); assert.equal(o.sz, 0.01); assert.equal(o.isBuy, false);
// achicar el corto → compra reduceOnly
o = hedgeNeed(-0.04, -0.05, 1500, 4); assert.equal(o.isBuy, true); assert.equal(o.reduceOnly, true);
// apertura sin corto
o = hedgeNeed(-0.06, 0, 1500, 4); assert.equal(o.sz, 0.06);
const p = perf(101, 100, Date.now() - 2 * 86400_000); assert.ok(Math.abs(p.perDay - 0.5) < 1e-6);
console.log("test_beefyhedge OK");
