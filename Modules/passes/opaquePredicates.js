// opaquePredicates.js — inject semantically-always-true predicate blocks whose
// bodies hold junk computations. Concept from catph steps/OpaquePredicates.lua;
// kept chunk-level so it cannot alter control flow of the original script.
(function () {
  function run(src, rng, factory, count) {
    count = count || 3;
    var blocks = [];
    for (var i = 0; i < count; i++) {
      var a = rng.int(3, 0xffff), b = rng.int(3, 0xffff);
      var junkA = factory.next(rng), junkB = factory.next(rng);
      blocks.push(
        "if ((" + a + " - " + a + ") == 0) then " +
        "local " + junkA + " = {" + b + ", " + (b + 1) + "}\n" +
        "  local " + junkB + " = " + junkA + "[2] - " + b + "\n" +
        "  if " + junkB + " ~= 0 then " + junkA + " = nil end\n" +
        "end"
      );
    }
    return blocks.join("\n") + "\n" + src;
  }
  var Mod = { name: "opaque-predicates", run: run };
  if (typeof module !== "undefined" && module.exports) module.exports = Mod;
  if (typeof self !== "undefined") self.AirOpaquePredicates = Mod;
})();
