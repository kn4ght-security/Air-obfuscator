// renameLocals.js — scope-aware local renaming.
// Adapted from Oxyfuscator renameLocals.ts (token-based lexical scope walk),
// retargeted to the Air tokenizer. Globals and table property names (after
// `.`/`:`) are never renamed.
(function () {
  function tokenize(src) {
    if (typeof AirTokenizer !== "undefined") return AirTokenizer.tokenize(src);
    return require("../air-tokenizer.js").tokenize(src);
  }

  function significant(tokens) {
    var out = [];
    for (var i = 0; i < tokens.length; i++)
      if (tokens[i].kind !== "whitespace" && tokens[i].kind !== "comment") out.push(i);
    return out;
  }
  function prevSignificant(tokens, idx) {
    for (var i = idx - 1; i >= 0; i--)
      if (tokens[i].kind !== "whitespace" && tokens[i].kind !== "comment") return tokens[i];
    return null;
  }
  function isProperty(tokens, idx) {
    var p = prevSignificant(tokens, idx);
    return !!p && (p.text === "." || p.text === ":");
  }
  function resolve(scope, name) {
    while (scope) {
      var b = scope.bindings.get(name);
      if (b) return b;
      scope = scope.parent;
    }
    return null;
  }

  function run(src, rng, factory) {
    var tokens = tokenize(src);
    var sig = significant(tokens);
    factory = factory || new AirUtil.NameFactory(new Set());
    var root = { parent: null, bindings: new Map() };
    var scope = root;
    var tokenScope = new Map();
    var declared = new Set();
    var pendingFor = [];

    function push() { scope = { parent: scope, bindings: new Map() }; }
    function pop() { if (scope.parent) scope = scope.parent; }
    function declare(idx) {
      var tok = tokens[idx];
      if (tok.kind !== "identifier") return;
      var existing = resolve(scope, tok.text);
      if (existing) {
        scope.bindings.set(tok.text, existing);
        declared.add(idx);
        return;
      }
      var binding = { original: tok.text, replacement: factory.next(rng) };
      scope.bindings.set(tok.text, binding);
      declared.add(idx);
      tok.text = binding.replacement;
    }

    for (var s = 0; s < sig.length; s++) {
      var ti = sig[s];
      var tok = tokens[ti];
      tokenScope.set(ti, scope);
      if (tok.kind !== "keyword") continue;

      if (tok.text === "local") {
        if (tokens[sig[s + 1]] && tokens[sig[s + 1]].text === "function") {
          if (tokens[sig[s + 2]]) declare(sig[s + 2]);
          continue;
        }
        var c = s + 1;
        while (c < sig.length) {
          var ci = sig[c], cand = tokens[ci];
          if (cand.kind === "identifier") {
            declare(ci); c++;
            if (tokens[sig[c]] && tokens[sig[c]].text === ",") { c++; continue; }
          }
          break;
        }
        continue;
      }
      if (tok.text === "function") {
        push();
        var p = s + 1;
        while (p < sig.length && tokens[sig[p]].text !== "(") p++;
        if (p < sig.length) {
          p++;
          while (p < sig.length) {
            var pi = sig[p], param = tokens[pi];
            if (param.text === ")") break;
            if (param.kind === "identifier") declare(pi);
            p++;
          }
        }
        continue;
      }
      if (tok.text === "for") {
        pendingFor = [];
        var f = s + 1;
        while (f < sig.length) {
          var fi = sig[f], cand2 = tokens[fi];
          if (cand2.kind === "identifier") {
            pendingFor.push(fi); f++;
            if (tokens[sig[f]] && tokens[sig[f]].text === ",") { f++; continue; }
          }
          break;
        }
        continue;
      }
      if (tok.text === "then" || tok.text === "repeat") { push(); continue; }
      if (tok.text === "do") {
        push();
        pendingFor.forEach(declare);
        pendingFor = [];
        continue;
      }
      if (tok.text === "else") { pop(); push(); continue; }
      if (tok.text === "elseif") { pop(); continue; }
      if (tok.text === "end" || tok.text === "until") { pop(); continue; }
    }

    for (var q = 0; q < sig.length; q++) {
      var qi = sig[q], qtok = tokens[qi];
      var sc = tokenScope.get(qi) || root;
      if (qtok.kind === "identifier" && !declared.has(qi) && !isProperty(tokens, qi)) {
        var b = resolve(sc, qtok.text);
        if (b && b.replacement !== b.original) qtok.text = b.replacement;
      }
    }
    return tokens.map(function (t) { return t.text; }).join("");
  }

  var Mod = { name: "rename-locals", run: run };
  if (typeof module !== "undefined" && module.exports) module.exports = Mod;
  if (typeof self !== "undefined") self.AirRenameLocals = Mod;
})();
