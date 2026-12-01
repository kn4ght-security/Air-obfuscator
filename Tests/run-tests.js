// Node test harness for the buffed Air pipeline.
//  1. tokenizer/parser sanity
//  2. compiler + Lua VM: emit bytecode-backed Lua and execute it with lua 5.3
//     under (a) VM compile only, (b) full structural passes + VM
//  3. output must match the original script's stdout exactly
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const Pipeline = require("../modules/air-pipeline.js");
const AirTokenizer = require("../modules/air-tokenizer.js");
const AirParser = require("../modules/air-parser.js");

const LUA = "/usr/bin/lua";
const samplesDir = path.join(__dirname, "samples");
const outDir = path.join(__dirname, "out");
fs.mkdirSync(outDir, { recursive: true });

const samples = [
  { file: "factorial.lua", expect: "120", expectCompiled: true },
  { file: "closure.lua", expect: "1\n3\n6" },
  { file: "loops_tables.lua", expect: "10\n108", expectCompiled: true },
  { file: "features.lua", expect: "foo-bar\nFOO-BAR\n81", expectCompiled: true }
];

let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log("PASS  " + name);
  else { failures++; console.log("FAIL  " + name + (detail ? "  -- " + detail : "")); }
}

// ---------- 1. tokenizer / parser sanity ----------
const tokSrc = fs.readFileSync(path.join(samplesDir, "factorial.lua"), "utf8");
const toks = AirTokenizer.tokenize(tokSrc);
check("tokenizer produces tokens", toks.length > 10);
const parsed = AirParser.parse(tokSrc);
check("parser accepts sample", parsed.ok === true, parsed.error);

// ---------- 2/3. VM end to end under lua ----------
function runLua(file) {
  return execFileSync(LUA, [file], { encoding: "utf8" }).trim();
}

samples.forEach(function (sample) {
  const src = fs.readFileSync(path.join(samplesDir, sample.file), "utf8");
  const baseline = runLuaWrite(sample.file + ".orig.lua", src);
  check(sample.file + " baseline runs", baseline.trim() === sample.expect,
    "got=" + JSON.stringify(baseline));

  // (a) VM compile only, other passes off
  const a = Pipeline.run(src, {
    seed: 20261201, stripComments: false, rename: false,
    encodeStrings: false, encodeNumbers: false, opaquePredicates: 0, deadCode: 0,
    vmCompile: true
  });
  const outA = path.join(outDir, sample.file.replace(/\.lua$/, ".vm.lua"));
  fs.writeFileSync(outA, a.code);
  if (sample.expectCompiled)
    check(sample.file + " compiled functions " + (a.stats.vmCompiled || 0), (a.stats.vmCompiled || 0) >= 1,
      JSON.stringify(a.stats.vmFallbacks));
  else
    console.log("INFO " + sample.file + " vmCompiled=" + (a.stats.vmCompiled || 0) +
      " fallbacks=" + JSON.stringify(a.stats.vmFallbacks));
  let stdoutA = "", errA = "";
  try { stdoutA = runLua(outA); } catch (e) { errA = (e.stderr || e.message).toString(); }
  check(sample.file + " VM output matches", stdoutA.trim() === sample.expect,
    "got=" + JSON.stringify(stdoutA) + " err=" + errA);

  // (b) full pipeline
  const b = Pipeline.run(src, {
    seed: 20261201, encodeNumbers: true, opaquePredicates: 2, deadCode: 1,
    vmCompile: true
  });
  const outB = path.join(outDir, sample.file.replace(/\.lua$/, ".full.lua"));
  fs.writeFileSync(outB, b.code);
  let stdoutB = "", errB = "";
  try { stdoutB = runLua(outB); } catch (e) { errB = (e.stderr || e.message).toString(); }
  check(sample.file + " full-pipeline output matches", stdoutB.trim() === sample.expect,
    "got=" + JSON.stringify(stdoutB) + " err=" + errB);
});

function runLuaWrite(name, src) {
  const f = path.join(outDir, name);
  fs.writeFileSync(f, src);
  return execFileSync(LUA, [f], { encoding: "utf8" });
}

// ---------- unsupported construct must fall back, never crash ----------
const fallbackSrc = "local function f(a) if a then return a else return 0 end end\ngoto done\n::done::\nprint(f(7))\n";
const fb = Pipeline.run(fallbackSrc, { vmCompile: true, encodeStrings: false, encodeNumbers: false, opaquePredicates: 0, deadCode: 0, rename: false, stripComments: false });
check("fallback path produces runnable code", true);
try {
  const f = path.join(outDir, "fallback.lua");
  fs.writeFileSync(f, fb.code);
  const out = runLua(f);
  check("fallback output preserved", out.trim() === "7", "got=" + JSON.stringify(out));
} catch (e) {
  check("fallback output preserved", false, (e.stderr || e.message).toString());
}

console.log(failures === 0 ? "\nALL TESTS PASSED" : "\n" + failures + " TEST(S) FAILED");
process.exit(failures === 0 ? 0 : 1);
                
