// stripComments.js — drop comments, preserve newlines so line references stay
// valid. Adapted from Oxyfuscator stripComments pass; uses the Air tokenizer.
(function () {
  function tokenize(src) {
    if (typeof AirTokenizer !== "undefined") return AirTokenizer.tokenize(src);
    return require("../air-tokenizer.js").tokenize(src);
  }
  function run(src) {
    var tokens = tokenize(src);
    var out = tokens.map(function (t) {
      if (t.kind === "comment") {
        var n = (t.text.match(/\n/g) || []).length;
        return new Array(n + 1).join("\n");
      }
      return t.text;
    });
    return out.join("");
  }
  var Mod = { name: "strip-comments", run: run };
  if (typeof module !== "undefined" && module.exports) module.exports = Mod;
  if (typeof self !== "undefined") self.AirStripComments = Mod;
})();
