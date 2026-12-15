// Arma el script de un solo archivo que corre el servicio live-techo-lento (SCRIPT_B64 = gzip + base64): junta
// server/tlwallet.mjs, server/techosignal.mjs y server/techolive.mjs (el servicio solo baja /app/techolive.mjs).
// Uso: node test-local/bundle_techolive.mjs <salida.mjs>  → escribe el .mjs y <salida>.b64
import fs from "node:fs"; import zlib from "node:zlib";
const rd = (f) => fs.readFileSync(new URL(`../server/${f}`, import.meta.url), "utf8");
const strip = (src) => src.replace(/^import \{[^}]*\} from "\.\/(tlwallet|techosignal)\.mjs";\n/gm, "");
const out = [rd("tlwallet.mjs"), rd("techosignal.mjs"), strip(rd("techolive.mjs"))].join("\n");
const dst = process.argv[2]; fs.writeFileSync(dst, out);
fs.writeFileSync(`${dst}.b64`, zlib.gzipSync(Buffer.from(out)).toString("base64"));
console.log(dst, out.length, "bytes");
