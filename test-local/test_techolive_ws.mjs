// node test-local/test_techolive_ws.mjs — v3.1 de TECHO LENTO live: la cuenta por WebSocket (Jose 2026-12-15: "sigue tratando
// de resolver el error"). Comprueba que con el WebSocket fresco no se consulta por REST, que sin él se cae a REST, que las
// órdenes del WebSocket no se usan si son anteriores a la última acción, que una acción con 429 se reintenta, que el cierre
// de vela usa la última lectura si la nueva falla y que no se cancelan órdenes "sin posición" con listas de distinta hora.
import assert from "node:assert/strict";
process.env.PRIVATE_KEY ??= "0x" + "33".repeat(32);
process.env.TL_LIVE = "1";
const { Live, benignCancel } = await import("../server/techolive.mjs");

const ch = (pos = []) => ({ marginSummary: { accountValue: "50", totalMarginUsed: "10" }, withdrawable: "0",
  assetPositions: pos.map(([coin, szi]) => ({ position: { coin, szi: String(szi), entryPx: "1", unrealizedPnl: "0", marginUsed: "2", liquidationPx: null, cumFunding: { sinceOpen: "0" } } })) });
const spot = { balances: [{ coin: "USDC", total: "275.5", hold: "10" }] };
const mk = () => {
  const L = new Live();
  L.rest = []; const rec = (k, v) => async () => { L.rest.push(k); return v; };
  L.info = { clearinghouseState: rec("ch", ch([["ETH", -1]])), spotClearinghouseState: rec("spot", spot), allMids: rec("mids", { ETH: "100" }),
    frontendOpenOrders: rec("oo", [{ coin: "ETH", oid: 1, reduceOnly: true, side: "B", isTrigger: false, sz: "1" }]), userAbstraction: rec("mode", "unifiedAccount") };
  L._mode = { v: "unifiedAccount", at: Date.now() };
  return L;
};
// 1) WebSocket fresco: cero consultas REST para la cuenta, precios y órdenes
{
  const L = mk(), t = Date.now();
  L.wsu = { ch: ch([["SOL", -2]]), chAt: t, spot, spotAt: t, oo: [{ coin: "SOL", oid: 7, reduceOnly: true, side: "B", isTrigger: true, sz: "2" }], ooAt: t, mids: { SOL: "50" }, midsAt: t };
  const st = await L.read(true);
  assert.deepEqual(L.rest, []); assert.ok(st.pos.has("SOL")); assert.equal(st.account, 275.5); assert.equal(st.orders.get("SOL")[0].oid, 7);
  assert.equal(L.src.ws, 1);
}
// 2) WebSocket viejo (> 30 s) o ausente: REST, como antes
{
  const L = mk(), t = Date.now() - 60_000;
  L.wsu = { ch: ch(), chAt: t, spot, spotAt: t, oo: [], ooAt: t, mids: {}, midsAt: t };
  const st = await L.read(true);
  assert.deepEqual(L.rest.sort(), ["ch", "mids", "oo", "spot"]); assert.ok(st.pos.has("ETH"));
  const L2 = mk(); await L2.read(); assert.ok(L2.rest.includes("ch"));
}
// 3) órdenes del WebSocket anteriores a la última acción → se piden por REST
{
  const L = mk(), t = Date.now();
  L.wsu = { ch: ch(), chAt: t, spot, spotAt: t, oo: [], ooAt: t - 3000, mids: {}, midsAt: t };
  L.lastAction = t - 1000;
  await L.read(true);
  assert.deepEqual(L.rest, ["oo"]);
}
// 4) acción con 429: se reintenta y no se pierde; un error distinto no se reintenta
{
  const L = mk(); let n = 0;
  const realSleep = globalThis.setTimeout; // las esperas son 2 s, 4 s…: se acortan para la prueba
  globalThis.setTimeout = (f, ms, ...a) => realSleep(f, Math.min(ms, 5), ...a);
  const r = await L.act(async () => { if (++n < 3) throw new Error("429 Too Many Requests - null"); return "ok"; });
  assert.equal(r, "ok"); assert.equal(n, 3); assert.equal(L.e429.length, 2); assert.ok(L.lastAction > 0);
  let m = 0; await assert.rejects(L.act(async () => { m++; throw new Error("Insufficient margin"); })); assert.equal(m, 1);
  globalThis.setTimeout = realSleep;
}
// 5) cierre de vela: si la lectura falla, usa la última buena (< 2 min) en vez de perder la vela
{
  const L = mk(); const t = Date.now();
  L.meta = new Map([["ETH", { id: 1, szDec: 4, maxLev: 25 }]]);
  L.coins = () => ["ETH"]; L.candles = { ETH: [] };
  L.lastSt = { pos: new Map(), orders: new Map(), mids: {}, free: 100, account: 200 }; L.lastStAt = t - 20_000;
  L.read = async () => { throw new Error("429 Too Many Requests - null"); };
  const logs = []; const cl = console.log; console.log = (m) => logs.push(m);
  await L.onBarClose(Math.floor(t / 900_000) * 900_000);
  console.log = cl;
  assert.ok(logs.some((m) => /cierre de vela con la lectura de hace/.test(m)));
  L.lastStAt = t - 300_000; L.lastBar = 0;
  await assert.rejects(L.onBarClose(Math.floor(t / 900_000) * 900_000 + 900_000));
}
// 6) órdenes "sin posición": no se cancelan si la lista de órdenes y las posiciones son de horas distintas
{
  const L = mk(); const t = Date.now(); let cancels = 0;
  L.meta = new Map([["AVAX", { id: 6, szDec: 2, maxLev: 10 }]]);
  L.ex = { cancel: async () => { cancels++; throw new Error("cancel 0: Order was never placed, already canceled, or filled. asset=6"); }, order: async () => ({ response: { data: { statuses: [] } } }) };
  L.updFunding = async () => {}; L.paperSummary = async () => null; L.summarize = async () => ({});
  L.newFills = async () => [];
  const orders = new Map([["AVAX", [{ coin: "AVAX", oid: 9, reduceOnly: true, side: "B", isTrigger: true, sz: "6" }]]]);
  L.read = async () => ({ pos: new Map(), orders, mids: {}, posAt: t, ordersAt: t - 45_000, free: 1, account: 1 });
  await L.tick(); assert.equal(cancels, 0);
  L.read = async () => ({ pos: new Map(), orders, mids: {}, posAt: t, ordersAt: t - 2000, free: 1, account: 1 });
  const logs = []; const cl = console.log; console.log = (m) => logs.push(m);
  await L.tick(); console.log = cl;
  assert.equal(cancels, 1); assert.ok(!logs.some((m) => /LIVE ERROR cancelar/.test(m)), "el 'ya se llenó' no es error");
}
assert.ok(benignCancel(new Error("cancel 0: Order was never placed, already canceled, or filled. asset=81")));
assert.ok(!benignCancel(new Error("Insufficient margin")));
console.log("ok test_techolive_ws");
process.exit(0);
