// Simulates the browser/worker global environment in Node and exercises the
// full ObfuscateCore.obfuscate() entry for every mode, including the new
// ast / vmheavy modes. Outputs are renderer Lua strings; the runtime truth of
// the VM bytecode itself is covered by run-tests.js against plain lua 5.3.
const fs = require("fs");
const path = require("path");

global.self = global;
const here = path.join(__dirname, "..", "modules");
[
  "air-util.js", "air-opcodes.js", "air-tokenizer.js", "air-parser.js",
  "compiler/air-compiler.js", "compiler/air-vm.js",
  "passes/stripComments.js", "passes/renameLocals.js", "passes/encodeStrings.js",
  "passes/encodeNumbers.js", "passes/opaquePredicates.js", "passes/deadCode.js",
  "air-pipeline.js"
].forEach(function (f) { require(path.join(here, f)); });
require(path.join(__dirname, "..", "obfuscate-core.js"));

const core = global.self.ObfuscateCore;
if (!core || typeof core.obfuscate !== "function") throw new Error("ObfuscateCore missing");

const sample = [
  "-- demo script",
  "local greet = function(name)",
  '  local msg = "hello, " .. name',
  "  print(msg:upper())",
  "  return #msg",
  "end",
  "print(greet('air'))",
  "for i = 1, 3 do print(i * 11) end"
].join("\n");

const bytes = new TextEncoder().encode(sample);
let failures = 0;
["plain", "cff", "vm", "ast", "complex", "vmheavy", "ultra"].forEach(function (mode) {
  try {
    const out = core.obfuscate(bytes, function () {}, mode);
    const ok = typeof out === "string" && out.length > sample.length * 0.5;
    console.log((ok ? "PASS" : "FAIL") + "  mode=" + mode.padEnd(9) + " out=" + out.length + " bytes");
    if (!ok) failures++;
  } catch (e) {
    failures++;
    console.log("FAIL  mode=" + mode + "  " + (e && e.stack || e));
  }
});

// pipeline diagnostics direct call
const r = core.pipeline(sample, { vmCompile: true, encodeNumbers: true, opaquePredicates: 2, deadCode: 1 });
console.log("pipeline stats:", JSON.stringify(r.stats));
if (failures) process.exit(1);
console.log("BROWSER SMOKE OK");
                
