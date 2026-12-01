// deadCode.js — decoy function declarations plus an `if false then` dead
// region. Concept from catph steps/DeadCode.lua; bodies only use arithmetic so
// nothing in the dead path can throw at runtime.
(function () {
  function run(src, rng, factory, count) {
    count = count || 2;
    var parts = [];
    for (var i = 0; i < count; i++) {
      var f = factory.next(rng), a = factory.next(rng), b = factory.next(rng);
      parts.push(
        "local function " + f + "(...) local " + a + " = {}\n" +
        "  for " + b + " = 1, 3 do " + a + "[" + b + "] = " + b + " * " + (b + 1) + " end\n" +
        "  return #" + a + " end"
      );
    }
    var dead =
      "if false then\n" +
      "  local " + factory.next(rng) + " = {}\n" +
      "  for " + factory.next(rng) + " = 1, 10 do " + factory.next(rng) + "[" + factory.next(rng) + "] = " + factory.next(rng) + "(" + factory.next(rng) + ")\n" +
      "  end\n" +
      "end\n";
    return parts.join("\n") + "\n" + dead + src;
  }
  var Mod = { name: "dead-code", run: run };
  if (typeof module !== "undefined" && module.exports) module.exports = Mod;
  if (typeof self !== "undefined") module.exports = Mod;
  if (typeof self !== "undefined") self.AirDeadCode = Mod;
})();
