// Envío único a un live (LIVE_ONCE, Jose 2026-12-20): parseo y keepUsd en la ruta barata.
import assert from "node:assert/strict";
import { parseLiveOnce } from "../server/neutrallp2.mjs";
const a = parseLiveOnce("bb5:31:0x386be33e9ecb15841320581acf0c9173b7ed80c9@bb5-1220");
assert.equal(a.who, "bb5"); assert.equal(a.usd, 31); assert.equal(a.tag, "bb5-1220");
assert.equal(a.dest, "0x386Be33E9ECB15841320581ACF0c9173b7Ed80c9");
assert.equal(parseLiveOnce(""), null);
assert.equal(parseLiveOnce("bb5:3:0x386be33e9ecb15841320581acf0c9173b7ed80c9@x"), null); // < $5
assert.equal(parseLiveOnce("bb5:900:0x386be33e9ecb15841320581acf0c9173b7ed80c9@x"), null); // > $500
assert.equal(parseLiveOnce("bb5:31:0x123@x"), null);
console.log("test_live_once OK");
