// air-util.js — shared utilities: seeded XorShift32 RNG, NameFactory for
// generated identifiers, Lua literal renderers. No DOM dependencies; runs in
// the browser worker and under Node.
(function () {
  function XorShift32(seed) {
    this.s = (seed >>> 0) || 0x9e3779b9;
    if (this.s === 0) this.s = 0x9e3779b9;
  }
  XorShift32.prototype.next = function () {
    var x = this.s;
    x ^= (x << 13) >>> 0;
    x ^= x >>> 17;
    x ^= (x << 5) >>> 0;
    this.s = x >>> 0;
    return this.s / 4294967296;
  };
  XorShift32.prototype.int = function (a, b) { return a + Math.floor(this.next() * (b - a + 1)); };
  XorShift32.prototype.pick = function (arr) { return arr[this.int(0, arr.length - 1)]; };

  var LUA_RESERVED = {
    "and": 1, "break": 1, "do": 1, "else": 1, "elseif": 1, "end": 1,
    "false": 1, "for": 1, "function": 1, "if": 1, "in": 1, "local": 1,
    "nil": 1, "not": 1, "or": 1, "repeat": 1, "return": 1, "then": 1,
    "true": 1, "until": 1, "while": 1, "continue": 1, "goto": 1
  };

  function NameFactory(used) {
    this.used = used || new Set();
    this.n = 0;
  }
  NameFactory.prototype.next = function (rng) {
    var name;
    do {
      this.n++;
      if (rng) {
        var letters = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
        var len = rng.int(6, 10);
        name = "_" + letters.charAt(rng.int(0, 51));
        for (var i = 1; i < len; i++) name += (rng.next() < 0.5 ? letters : "0123456789").charAt(rng.int(0, 61));
      } else {
        name = "_a" + this.n;
      }
    } while (LUA_RESERVED[name] || this.used.has(name));
    this.used.add(name);
    return name;
  };

  function luaStringLiteral(v) {
    var s = '"';
    for (var i = 0; i < v.length; i++) {
      var c = v.charCodeAt(i);
      var ch = v[i];
      if (ch === "\\") s += "\\\\";
      else if (ch === '"') s += '\\"';
      else if (ch === "\n") s += "\\n";
      else if (ch === "\r") s += "\\r";
      else if (ch === "\t") s += "\\t";
      else if (c < 32 || c > 126) s += "\\" + c;
      else s += ch;
    }
    return s + '"';
  }

  function luaNumberLiteral(n) {
    if (typeof n !== "number") return "nil";
    if (Number.isNaN(n) || !Number.isFinite(n)) return "0";
    if (Number.isInteger(n)) return String(n);
    return String(Number(n.toPrecision(14)));
  }

  var AirUtil = {
    XorShift32: XorShift32,
    NameFactory: NameFactory,
    reserved: LUA_RESERVED,
    luaStringLiteral: luaStringLiteral,
    luaNumberLiteral: luaNumberLiteral
  };
  if (typeof module !== "undefined" && module.exports) module.exports = AirUtil;
  if (typeof self !== "undefined") self.AirUtil = AirUtil;
})();
