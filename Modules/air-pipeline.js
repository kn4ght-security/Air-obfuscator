// air-pipeline.js — orchestrates the buffed Air obfuscation chain.
//
//   tokenizer -> structural passes (strip comments, rename locals, encode
//   strings, encode numbers, opaque predicates, dead code) -> optional custom
//   bytecode-VM compile of eligible top-level functions -> returned source.
//
// Every stage is best-effort: a stage error or a compiler rejection falls
// back to the code produced so far, so output can never corrupt a script the
// original Air renderer could still handle.
(function () {
  var AirUtil;
  if (typeof AirUtil !== "undefined") AirUtil = AirUtil;
  else AirUtil = require("./air-util.js");

  var AirParser = typeof AirParser !== "undefined" ? AirParser : require("./air-parser.js");
  var AirCompiler = typeof AirCompiler !== "undefined" ? AirCompiler : require("./compiler/air-compiler.js");
  var AirVM = typeof AirVM !== "undefined" ? AirVM : require("./compiler/air-vm.js");

  var Passes = {
    stripComments: typeof AirStripComments !== "undefined" ? AirStripComments : require("./passes/stripComments.js"),
    renameLocals: typeof AirRenameLocals !== "undefined" ? AirRenameLocals : require("./passes/renameLocals.js"),
    encodeStrings: typeof AirEncodeStrings !== "undefined" ? AirEncodeStrings : require("./passes/encodeStrings.js"),
    encodeNumbers: typeof AirEncodeNumbers !== "undefined" ? AirEncodeNumbers : require("./passes/encodeNumbers.js"),
    opaquePredicates: typeof AirOpaquePredicates !== "undefined" ? AirOpaquePredicates : require("./passes/opaquePredicates.js"),
    deadCode: typeof AirDeadCode !== "undefined" ? AirDeadCode : require("./passes/deadCode.js")
  };

  function safe(stats, key, fn, fallback) {
    try { return fn(); }
    catch (e) {
      (stats.errors = stats.errors || []).push({ stage: key, message: e && e.message });
      return fallback;
    }
  }

  var BANK = "__air_bank";

  function collectCandidates(body) {
    var out = [];
    body.forEach(function (st) {
      if (!st || st.fallback) return;
      if (st.type === "LocalFunctionDeclaration") out.push({ st: st, kind: "local", name: st.name });
      else if (st.type === "FunctionDeclaration" && !st.method) out.push({ st: st, kind: "global", name: st.base });
    });
    return out;
  }

  function chunkLocalNames(body) {
    var set = {};
    body.forEach(function (st) {
      if (!st) return;
      if (st.type === "LocalVariableDeclaration") (st.names || []).forEach(function (n) { set[n] = true; });
      if (st.type === "LocalFunctionDeclaration") set[st.name] = true;
    });
    return set;
  }

  function freeNames(node, out) {
    out = out || {};
    if (!node || typeof node !== "object") return out;
    if (node.type === "VariableExpression") { out[node.name] = true; return out; }
    Object.keys(node).forEach(function (k) {
      var v = node[k];
      if (Array.isArray(v)) v.forEach(function (x) { freeNames(x, out); });
      else if (v && typeof v === "object" && v.type) freeNames(v, out);
    });
    return out;
  }

  function buildVmReplacement(code, candidates, protos, rng, stats) {
    var bundle = AirVM.emitVmBundle(protos, rng, BANK);
    var replacements = candidates.map(function (cand, i) {
      var access = BANK + "[" + (i + 1) + "]";
      var rep;
      if (cand.kind === "local") {
        rep = "local " + cand.name + " = " + access;
        if (cand.selfRef) rep += "; __air_env." + cand.name + " = " + access;
      } else if (!cand.st.keys.length) rep = cand.name + " = " + access;
      else rep = cand.name + "." + cand.st.keys.join(".") + " = " + access;
      return { s: cand.st.s, e: cand.st.e, rep: rep };
    }).sort(function (a, b) { return b.s - a.s; });

    var out = code;
    replacements.forEach(function (r) {
      out = out.slice(0, r.s) + r.rep + out.slice(r.e);
    });
    stats.vmCompiled = protos.length;
    return bundle + "\n" + out;
  }

  function run(src, opts) {
    opts = opts || {};
    var rng = new AirUtil.XorShift32(opts.seed || (Date.now() & 0xffffffff));
    var factory = new AirUtil.NameFactory();
    var stats = { errors: [], vmFallbacks: [] };
    var code = src;

    if (opts.stripComments !== false)
      code = safe(stats, "stripComments", function () { return Passes.stripComments.run(code); }, code);

    if (opts.rename !== false)
      code = safe(stats, "renameLocals", function () { return Passes.renameLocals.run(code, rng, factory); }, code);

    // numbers before strings: number pass must not rewrite the integer byte
    // arrays emitted by the string decoder (those need exact integer args to
    // string.char).
    if (opts.encodeNumbers)
      code = safe(stats, "encodeNumbers", function () {
        var r = Passes.encodeNumbers.run(code, rng);
        stats.numbers = r.stats.numbers;
        return r.code;
      }, code);

    if (opts.encodeStrings !== false) {
      code = safe(stats, "encodeStrings", function () {
        var r = Passes.encodeStrings.run(code, rng, factory, { split: true });
        stats.strings = r.stats.encoded;
        return r.code;
      }, code);
    }

    if (opts.opaquePredicates)
      code = safe(stats, "opaquePredicates", function () {
        return Passes.opaquePredicates.run(code, rng, factory, opts.opaquePredicates);
      }, code);

    if (opts.deadCode)
      code = safe(stats, "deadCode", function () {
        return Passes.deadCode.run(code, rng, factory, opts.deadCode);
      }, code);

    if (opts.vmCompile) {
      code = safe(stats, "vmCompile", function () {
        var parsed = AirParser.parse(code);
        stats.parserOk = parsed.ok;
        if (!parsed.ok) {
          stats.parserError = parsed.error;
          return code;
        }
        stats.fallbackReasons = parsed.fallbackReasons;
        var candidates = collectCandidates(parsed.ast.body);
        var locals = chunkLocalNames(parsed.ast.body);
        var protos = [];
        var compiled = [];
        candidates.forEach(function (cand) {
          var free = freeNames(cand.st.func);
          cand.selfRef = !!free[cand.name];
          var leaked = Object.keys(free).filter(function (n) { return locals[n] && n !== cand.name; });
          if (leaked.length) {
            stats.vmFallbacks.push({ name: cand.name, error: "captures chunk-local: " + leaked.join(", ") });
            return;
          }
          try {
            protos.push(AirCompiler.compileFunction(cand.st.func, null, protos.length));
            compiled.push(cand);
          } catch (e) {
            stats.vmFallbacks.push({ name: cand.name, error: e.message });
          }
        });
        if (!protos.length) return code;
        return buildVmReplacement(code, compiled, protos, rng, stats);
      }, code);
    }

    return { code: code, stats: stats };
  }

  var AirPipeline = { run: run };
  if (typeof module !== "undefined" && module.exports) module.exports = AirPipeline;
  if (typeof self !== "undefined") self.AirPipeline = AirPipeline;
})();
