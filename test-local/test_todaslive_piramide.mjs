// Piramide en el live (Jose 30 dic): cruce de la media de Bollinger igual que paper-tijera-piramide.
import assert from "node:assert/strict";
import { midCross } from "../server/todaslive.mjs";

const hrs = (cs) => cs.map((c, i) => ({ t: i * 3600_000, c }));
const flat = Array(19).fill(100);
// largo: la hora anterior cierra debajo de su media y la última arriba
assert.ok(midCross(hrs([...flat, 99, 101]), 1));
assert.equal(midCross(hrs([...flat, 99, 101]), -1), null);
// corto: al revés
assert.ok(midCross(hrs([...flat, 101, 99]), -1));
assert.equal(midCross(hrs([...flat, 101, 99]), 1), null);
// ya estaba arriba de la media: no es un cruce nuevo
assert.equal(midCross(hrs([...flat, 102, 103]), 1), null);
// historia corta
assert.equal(midCross(hrs([99, 101]), 1), null);
// la media de la última hora incluye su propio cierre
const r = midCross(hrs([...flat, 99, 101]), 1);
assert.equal(r.c, 101); assert.ok(Math.abs(r.mid - (18 * 100 + 99 + 101) / 20) < 1e-12);
console.log("test_todaslive_piramide: ok");
