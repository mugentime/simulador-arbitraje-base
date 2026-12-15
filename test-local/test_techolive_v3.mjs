// node test-local/test_techolive_v3.mjs — piezas puras del live v3 de TECHO LENTO (Jose 2026-12-15: señal propia, batch, menos consultas)
import assert from "node:assert/strict";
process.env.PRIVATE_KEY ??= "0x" + "33".repeat(32);
const { upsertCandle, shortSize, fillKey, is429 } = await import("../server/techolive.mjs");
const { evalSignal, breadthAt, N, BAR } = await import("../server/techosignal.mjs");
// velas: insertar, actualizar la última, recortar
const c = [];
upsertCandle(c, [0, 1, 1, 1, 1]); upsertCandle(c, [BAR, 1, 1, 1, 2]); upsertCandle(c, [BAR, 1, 1, 1, 3]);
assert.deepEqual(c.map((x) => x[4]), [1, 3]);
for (let k = 2; k < 200; k++) upsertCandle(c, [k * BAR, 1, 1, 1, 1], 120);
assert.equal(c.length, 120); assert.equal(c.at(-1)[0], 199 * BAR);
// tamaño: ≥ usd a la entrada y ≥ $10.5 al TP
assert.equal(shortSize(33, 0.11931, 0.118, 0), 277);
assert.ok(shortSize(10, 100, 95, 2) * 95 >= 10.5);
// fills: misma clave para el mismo fill
assert.equal(fillKey({ tid: 1, time: 2, coin: "ETH", oid: 3, sz: "1", px: "2" }), fillKey({ tid: 1, time: 2, coin: "ETH", oid: 3, sz: "1", px: "2" }));
assert.ok(is429(new Error("429 Too Many Requests - null"))); assert.ok(!is429(new Error("timeout")));
// señal: cierre muy arriba de la media → corto con TP hacia la media y SL a 4σ
const v = Array.from({ length: N }, (_, k) => [k * BAR, 100, 101, 99, 100 + (k % 2 ? 0.5 : -0.5)]);
v[N - 1] = [(N - 1) * BAR, 100, 104, 100, 103];
const r = evalSignal(v, N - 1, 103, 5, { above: 1, tot: 10 });
assert.ok(r && !r.skip && r.tp < 103 && r.sl > 103 && r.senal_t === N * BAR);
assert.equal(evalSignal(v, N - 1, 103, 5, { above: 9, tot: 10 }).skip, "amplitud");
assert.equal(evalSignal(v, N - 2, 100, 5, null), null);
assert.deepEqual(breadthAt({ A: v }, (N - 1) * BAR), { above: 1, tot: 1 });
console.log("ok test_techolive_v3");
