// Reapertura de la arcadia con contrato nuevo (Jose 2026-11-30, "opción 1"): la alberca de Arcadia dejó de prestarle a las cuentas
// versión 3. Tras el cierre (sin posición) y con una etiqueta de apertura nueva, el contrato viejo se archiva, se despliega el
// actual creando una cuenta versión 5 y la cuenta del resultado empieza de cero. Con posición abierta no se toca nada.
import assert from "node:assert/strict";
import fs from "node:fs";
import { ethers } from "ethers";
import { NeutralLp3 } from "../server/neutrallp3.mjs";
const ART = JSON.parse(fs.readFileSync(new URL("../server/artifacts/NeutralLpManagerV3.json", import.meta.url)));
const M = new ethers.Interface(ART.abi);
assert.equal(ART.version, "nlm-v3.1");
assert.ok(M.getFunction("upgradeAccount") && M.getFunction("execute") && M.getFunction("factory"));
assert.equal(M.deploy.inputs.length, 14); assert.equal(M.deploy.inputs.at(-1).name, "_accountVersion");
assert.ok((ART.bytecode.length - 2) / 2 < 24576, "el contrato pasa del límite de tamaño");
const me = "0x000000000000000000000000000000000000dEaD", oldM = "0x00000000000000000000000000000000000000a3", newM = "0x00000000000000000000000000000000000000b3";
function mk(s, tag) {
  process.env.NLP3_OPEN = tag;
  const a = new NeutralLp3({ executor: { mode: "live", wallet: { address: me } }, provider: null, store: null, diag: async () => {} });
  const sent = [], notes = [];
  a.s = { runs: { viejo: { done: true } }, events: [], actions: 0, recenters: 1, transfers: 2, deleverages: 0, manager: oldM, account: "0x00000000000000000000000000000000000000ac", managerVer: "nlm-v3.0", ...s };
  a.note = async (m) => { notes.push(m); }; a.save = async () => {};
  a.send = async (step, tx) => { sent.push({ step, tx }); return { contractAddress: newM, hash: "0x1", logs: [] }; };
  a._p = {}; // la lectura de account() del contrato nuevo no se prueba aquí
  return { a, sent, notes };
}
// 1) con posición abierta: no archiva ni despliega
{
  const { a, sent } = mk({ tokenId: "333" }, "nuevo");
  await a.ensureManager(); assert.equal(sent.length, 0); assert.equal(a.s.manager, oldM);
}
// 2) sin posición pero con la etiqueta ya hecha (o sin etiqueta nueva): tampoco
{
  const { a, sent } = mk({ tokenId: null }, "viejo");
  await a.ensureManager(); assert.equal(sent.length, 0); assert.equal(a.s.manager, oldM);
}
// 3) sin posición y etiqueta nueva: archiva el nlm-v3.0 y despliega el actual con cuenta versión 5
{
  const { a, sent, notes } = mk({ tokenId: null }, "nuevo");
  await a.ensureManager().catch(() => {}); // account() falla sin proveedor: el despliegue ya se envió
  assert.equal(sent.length, 1); assert.match(sent[0].step, /despliegue NeutralLpManagerV3/);
  const args = ethers.AbiCoder.defaultAbiCoder().decode(M.deploy.inputs, "0x" + sent[0].tx.data.slice(ART.bytecode.length));
  assert.equal(args.at(-1), 5n); assert.equal(args[0], me);
  assert.deepEqual(a.s.oldManagers.map((o) => [o.manager, o.ver]), [[oldM, "nlm-v3.0"]]);
  assert.ok(notes.some((m) => /nlm-v3\.0 en .* archivado .* se despliega nlm-v3\.1 con una cuenta de Arcadia versión 5/.test(m)), notes.join("\n"));
}
// 4) mismo contrato (ya nlm-v3.1): no se vuelve a desplegar
{
  const { a, sent } = mk({ tokenId: null, managerVer: "nlm-v3.1" }, "nuevo");
  await a.ensureManager(); assert.equal(sent.length, 0);
}
delete process.env.NLP3_OPEN;
console.log("ok test_nlp3_reopen");
