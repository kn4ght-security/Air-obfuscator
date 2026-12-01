// encodeNumbers.js — plain integer literals become equivalent arithmetic.
// Merges Oxyfuscator EncodeNumbersPass modes with the Air core's mul/div
// cancellation and zero-product shield modes.
(function () {
  function tokenize(src) {
    if (typeof AirTokenizer !== "undefined") return AirTokenizer.tokenize(src);
    return require("../air-tokenizer.js").tokenize(src);
  }

  function numExpr(n, rng) {
    if (Math.abs(n) < 4 || rng.next() < 0.2) return String(n);
    var mode = rng.int(0, 3);
    if (mode === 0) {
      var d = rng.int(17, 8191);
      return "(" + (n + d) + "-" + d + ")";
    }
    if (mode === 1) {
      var d2 = rng.int(17, 8191);
      return "(" + (n - d2) + "+" + d2 + ")";
    }
    if (mode === 2 && n > 0) {
      var k = rng.int(2, Math.max(2, Math.min(32, Math.floor(0xffffff / (n + 1)))));
      return "((" + n + "*" + k + ")//" + k + ")";
    }
    var A = rng.int(100, 0xffff), C = rng.int(1, 0xffff);
    return "((" + A + " - " + A + ") * " + C + ") + " + n;
  }

  function run(src, rng) {
    var tokens = tokenize(src);
    var out = [], last = 0, changed = 0;
    tokens.forEach(function (tok) {
      out.push(src.slice(last, tok.s));
      last = tok.e;
      if (tok.kind === "number" && tok.value != null && Number.isSafeInteger(tok.value) && Math.abs(tok.value) <= 0x3fffffff) {
        out.push(numExpr(tok.value, rng));
        changed++;
      } else {
        out.push(tok.text);
      }
    });
    out.push(src.slice(last));
    return { code: out.join(""), stats: { numbers: changed } };
  }

  var Mod = { name: "encode-numbers", run: run };
  if (typeof module !== "undefined" && module.exports) module.exports = Mod;
  if (typeof self !== "undefined") self.AirEncodeNumbers = Mod;
})();
