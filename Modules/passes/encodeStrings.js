// encodeStrings.js — pool char-shift string decoder; eligible plain ASCII
// string literals become decoder calls. Combines Oxyfuscator EncodeStringsPass
// with the Air core's call-sugar guard (`f "x"` must not be turned into two
// statements) and strBlend-style splitting for long literals.
(function () {
  function tokenize(src) {
    if (typeof AirTokenizer !== "undefined") return AirTokenizer.tokenize(src);
    return require("../air-tokenizer.js").tokenize(src);
  }

  function precededByCallable(tokens, idx) {
    for (var i = idx - 1; i >= 0; i--) {
      var t = tokens[i];
      if (t.kind === "whitespace" || t.kind === "comment") continue;
      return /[A-Za-z0-9_)\]]/.test(t.text.charAt(0));
    }
    return false;
  }

  function decodeQuoted(text) {
    if (text.length < 2) return null;
    var q = text[0];
    if (q !== '"' && q !== "'") return null;
    if (text[text.length - 1] !== q) return null;
    return text.slice(1, -1);
  }

  function run(src, rng, factory, opts) {
    opts = opts || {};
    var tokens = tokenize(src);
    var decoder = factory.next(rng);
    var encoded = 0;
    var parts = [];
    var last = 0;
    for (var i = 0; i < tokens.length; i++) {
      var tok = tokens[i];
      parts.push(src.slice(last, tok.s));
      last = tok.e;
      var eligible = tok.kind === "string" && !(tok.value && tok.value.escaped);
      var text = eligible ? decodeQuoted(tok.text) : null;
      eligible = eligible && text != null && text.length > 0 && text.length <= 1024 &&
        /^[\x20-\x7e]*$/.test(text) && !precededByCallable(tokens, i);
      if (!eligible) { parts.push(tok.text); continue; }

      var key = rng.int(7, 223);
      var bytes = [];
      for (var c = 0; c < text.length; c++) bytes.push((text.charCodeAt(c) + key) % 256);
      if (text.length > 14 && opts.split) {
        var half = Math.ceil(text.length / 2);
        var calls = [];
        [[0, half], [half, text.length]].forEach(function (seg) {
          var segBytes = [];
          for (var c2 = seg[0]; c2 < seg[1]; c2++) segBytes.push((text.charCodeAt(c2) + key) % 256);
          calls.push(decoder + "({" + segBytes.join(",") + "}," + key + ")");
        });
        parts.push(calls.join(" .. "));
      } else {
        parts.push(decoder + "({" + bytes.join(",") + "}," + key + ")");
      }
      encoded++;
    }
    parts.push(src.slice(last));
    var body = parts.join("");
    if (!encoded) return { code: src, stats: { encoded: 0 } };

    var def =
      "local function " + decoder + "(t, k)\n" +
      "  local r = {}\n" +
      "  for i = 1, #t do r[i] = string.char((t[i] - k) % 256) end\n" +
      "  return table.concat(r)\n" +
      "end\n";
    return { code: def + body, stats: { encoded: encoded } };
  }

  var Mod = { name: "encode-strings", run: run };
  if (typeof module !== "undefined" && module.exports) module.exports = Mod;
  if (typeof self !== "undefined") self.AirEncodeStrings = Mod;
})();
