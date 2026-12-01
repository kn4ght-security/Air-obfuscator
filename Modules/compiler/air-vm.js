// air-vm.js — serializer + Lua runtime emitter for the Air custom VM.
// The compiler emits stable opcode names; this module (1) serializes protos to
// plain JSON-able data, (2) remaps opcode ids randomly per build, and
// (3) renders a self-contained Lua runner that executes the bytecode.
//
// Runtime design follows catph/customvm/vm.lua (register file, closure cells,
// CALL/RETURN multi-result convention) but trimmed to the compiler's subset.

(function () {
  var OP, OP_ID;
  if (typeof AirOp !== "undefined") { OP = AirOp.AIR_OP; OP_ID = AirOp.AIR_OP_ID; }
  else { var ax = require("../air-opcodes.js"); OP = ax.AIR_OP; OP_ID = ax.AIR_OP_ID; }
  var U = (typeof AirUtil !== "undefined") ? AirUtil : require("../air-util.js");

  // ---- serialization: strip instruction objects to compact arrays ----
  function serializeProto(proto) {
    var out = { p: proto.p || 0, v: proto.v || 0, k: proto.k || [], c: [], f: [], u: proto.u || [] };
    (proto.code || []).forEach(function (ins) {
      var row = [OP_ID[ins.op] || 0, ins.a || 0, ins.b || 0, ins.c || 0, ins.k || 0, ins.s || 0];
      if (ins.caps && ins.caps.length) row[7] = ins.caps.map(function (cap) {
        return cap.t === "c" ? [2, cap.r] : [1, cap.i];
      });
      out.c.push(row);
    });
    (proto.f || []).forEach(function (f) { out.f.push(serializeProto(f)); });
    return out;
  }

  function luaK(v) {
    if (typeof v === "string") return U.luaStringLiteral(v);
    if (typeof v === "boolean") return v ? "true" : "false";
    return U.luaNumberLiteral(v);
  }

  // Render one proto table literal.
  function renderProto(proto, opMap, indent) {
    var pad = function (n) { return new Array(n + 1).join("  "); };
    var lines = [];
    lines.push("{ p=" + proto.p + ", v=" + proto.v + ",");
    lines.push(pad(indent + 1) + "k={" + proto.k.map(luaK).join(",") + "},");
    lines.push(pad(indent + 1) + "c={");
    proto.c.forEach(function (row, i) {
      var parts = row.slice(0, 6).join(",");
      var tail = i === proto.c.length - 1 ? "" : ",";
      var caps = row[7] ? ",{" + row[7].map(function (q) { return "{" + q[0] + "," + q[1] + "}"; }).join(",") + "}" : "";
      lines.push(pad(indent + 2) + "{" + parts + caps + "}" + tail);
    });
    lines.push(pad(indent + 1) + "},");
    lines.push(pad(indent + 1) + "f={");
    proto.f.forEach(function (f, i) {
      lines.push(pad(indent + 2) + renderProtoInline(f, opMap, indent + 2) + (i === proto.f.length - 1 ? "" : ","));
    });
    lines.push(pad(indent + 1) + "},");
    lines.push(pad(indent + 1) + "u={" + proto.u.map(function (cap) {
      return cap.t === "c" ? "{2," + cap.r + "}" : "{1," + cap.i + "}";
    }).join(",") + "}");
    lines.push(pad(indent) + "}");
    return lines.join("\n");
  }

  function renderProtoInline(proto, opMap, indent) {
    // single-line-ish fallback: reuse renderProto but flattened
    return renderProto(proto, opMap, indent).replace(/\n\s*/g, " ");
  }

  // Remap stable opcode ids to random unique numbers; return { map, tableLit }.
  function buildOpMap(rng) {
    var used = {};
    var map = {};
    Object.keys(OP).forEach(function (name) {
      var n;
      do { n = rng.int(17, 250); } while (used[n]);
      used[n] = true;
      map[OP_ID[OP[name]]] = n;
    });
    return map;
  }

  function remapCode(proto, map) {
    proto.c.forEach(function (row) { row[0] = map[row[0]]; });
    proto.f.forEach(function (f) { remapCode(f, map); });
  }

  var RUNNER = [
    "local function __air_run(proto, env, ups, args)",
    "  local K = proto.k",
    "  local code = proto.c",
    "  local R = {}",
    "  local pc = 1",
    "  local top = 0",
    "  local np = proto.p or 0",
    "  for i = 1, np do R[i - 1] = args[i] end",
    "  local va = {}",
    "  if proto.v == 1 and args.n then",
    "    for i = np + 1, args.n do va[#va + 1] = args[i] end",
    "  end",
    "  local pack = table.pack or function(...) local t = {...}; t.n = select('#', ...); return t end",
    "  local unpack = table.unpack or unpack",
    "  local function makeClosure(k, parentUps, parentR, parentCaps)",
    "    local sub = proto.f[k]",
    "    local newU = {}",
    "    for _, cap in ipairs(parentCaps or {}) do",
    "      if cap[1] == 2 then newU[#newU + 1] = parentR[cap[2]]",
    "      else newU[#newU + 1] = parentUps[cap[2] + 1] end",
    "    end",
    "    return function(...)",
    "      return __air_run(sub, env, newU, pack(...))",
    "    end",
    "  end",
    "  while true do",
    "    local ins = code[pc]",
    "    if not ins then break end",
    "    pc = pc + 1",
    "    local op, a, b, c, kk, s = ins[1], ins[2] or 0, ins[3] or 0, ins[4] or 0, ins[5] or 0, ins[6] or 0",
    "    local cap = ins[7]",
    "    if op == OP.MOVE then R[a] = R[b]",
    "    elseif op == OP.LOADK then R[a] = K[b]",
    "    elseif op == OP.LOADBOOL then R[a] = (b ~= 0)",
    "    elseif op == OP.LOADNIL then R[a] = nil",
    "    elseif op == OP.GETGLOBAL then R[a] = env[K[b]]",
    "    elseif op == OP.SETGLOBAL then env[K[b]] = R[a]",
    "    elseif op == OP.GETUPVAL then R[a] = ups[b + 1] and ups[b + 1].v",
    "    elseif op == OP.SETUPVAL then if ups[b + 1] then ups[b + 1].v = R[a] end",
    "    elseif op == OP.NEWCELL then R[a] = { v = R[a] }",
    "    elseif op == OP.GETCELL then R[a] = R[b].v",
    "    elseif op == OP.SETCELL then R[b].v = R[a]",
    "    elseif op == OP.NEWTABLE then R[a] = {}",
    "    elseif op == OP.GETFIELD then R[a] = R[b][K[c]]",
    "    elseif op == OP.SETFIELD then R[b][K[c]] = R[a]",
    "    elseif op == OP.GETINDEX then R[a] = R[b][R[c]]",
    "    elseif op == OP.SETINDEX then R[b][R[c]] = R[a]",
    "    elseif op == OP.SETLIST then local t = R[a]; for j = 0, c - 1 do t[kk + j] = R[b + j] end",
    "    elseif op == OP.ADD then R[a] = R[b] + R[c]",
    "    elseif op == OP.SUB then R[a] = R[b] - R[c]",
    "    elseif op == OP.MUL then R[a] = R[b] * R[c]",
    "    elseif op == OP.DIV then R[a] = R[b] / R[c]",
    "    elseif op == OP.MOD then R[a] = R[b] % R[c]",
    "    elseif op == OP.POW then R[a] = R[b] ^ R[c]",
    "    elseif op == OP.IDIV then R[a] = math.floor(R[b] / R[c])",
    "    elseif op == OP.CONCAT then local x = R[b]; for r = b + 1, c do x = x .. R[r] end; R[a] = x",
    "    elseif op == OP.NOT then R[a] = not R[b]",
    "    elseif op == OP.NEG then R[a] = -R[b]",
    "    elseif op == OP.LEN then R[a] = #R[b]",
    "    elseif op == OP.JUMP then pc = pc + s",
    "    elseif op == OP.JUMPIF then if R[a] then pc = pc + s end",
    "    elseif op == OP.JUMPIFNOT then if not R[a] then pc = pc + s end",
    "    elseif op == OP.JUMPEQ then if R[a] == R[c] then pc = pc + s end",
    "    elseif op == OP.JUMPLT then if R[a] < R[c] then pc = pc + s end",
    "    elseif op == OP.JUMPLE then if R[a] <= R[c] then pc = pc + s end",
    "    elseif op == OP.CALL then",
    "      local f = R[a]",
    "      local nargs = b == 0 and math.max(0, top - a - 1) or (b - 1)",
    "      local av = {}",
    "      for ai = 1, nargs do av[ai] = R[a + ai] end",
    "      local res = pack(f(unpack(av, 1, nargs)))",
    "      if c == 0 then",
    "        for ri = 1, res.n do R[a + ri - 1] = res[ri] end",
    "        top = a + res.n",
    "      else",
    "        for ri = 1, c - 1 do R[a + ri - 1] = res[ri] end",
    "        top = a + c - 1",
    "      end",
    "    elseif op == OP.RETURN then",
    "      if b == 1 then return",
    "      elseif b == 2 then return R[a]",
    "      elseif b == 0 then local out = {}; for r = a, top - 1 do out[#out + 1] = R[r] end; return unpack(out, 1, #out)",
    "      else local out = {}; for ri = 1, b - 1 do out[ri] = R[a + ri - 1] end; return unpack(out, 1, #out) end",
    "    elseif op == OP.NEWCLOSURE then R[a] = makeClosure(kk, ups, R, cap)",
    "    elseif op == OP.VARARG then",
    "      if b == 0 then for vi = 1, #va do R[a + vi - 1] = va[vi] end",
    "      else for vi = 1, b - 1 do R[a + vi - 1] = va[vi] end end",
    "    elseif op == OP.FORNPREP then",
    "      local init, limit, step = R[a], R[a + 1], R[a + 2]",
    "      if (step > 0 and init > limit) or (step <= 0 and init < limit) then pc = pc + s end",
    "    elseif op == OP.FORNLOOP then",
    "      R[a] = R[a] + R[a + 2]",
    "      local step, limit = R[a + 2], R[a + 1]",
    "      if (step > 0 and R[a] <= limit) or (step <= 0 and R[a] >= limit) then pc = pc + s end",
    "    elseif op == OP.FORGLOOP then",
    "      local gen, state, ctrl = R[a], R[a + 1], R[a + 2]",
    "      local r1, r2 = gen(state, ctrl)",
    "      if r1 == nil then pc = pc + s",
    "      else",
    "        R[a + 2] = r1; R[a + 3] = r1",
    "        if c >= 2 then R[a + 4] = r2 end",
    "      end",
    "    elseif op == OP.SELF then R[a + 1] = R[b]; R[a] = R[b][K[c]]",
    "    end",
    "  end",
    "end",
    "local function __air_make(proto, env, ups)",
    "  return function(...)",
    "    return __air_run(proto, env, ups or {}, pack(...))",
    "  end",
    "end"
  ].join("\n");

  function emitVmBundle(rootProtos, rng, bankName) {
    bankName = bankName || "__air_bank";
    var map = buildOpMap(rng);
    var serial = rootProtos.map(serializeProto);
    serial.forEach(function (p) { remapCode(p, map); });
    var opEntries = Object.keys(OP).map(function (name) {
      return name + "=" + map[OP_ID[OP[name]]];
    }).join(",");
    var opTable = "local OP = {" + opEntries + "}";
    var protosLit = serial.map(function (p, i) {
      return renderProto(p, map, 1);
    }).join(",\n");
    var makeLines = rootProtos.map(function (p, i) {
      return bankName + "[" + (i + 1) + "] = __air_make(P[" + (i + 1) + "], env, {})";
    }).join("\n");
    return [
      opTable,
      "local pack = table.pack or function(...) local t = {...}; t.n = select('#', ...); return t end",
      "local unpack = table.unpack or unpack",
      "local env = (getfenv and getfenv(0)) or _ENV or _G",
      "local __air_env = env",
      "local P = {" + protosLit + "}",
      RUNNER,
      "local " + bankName + " = {}",
      makeLines
    ].join("\n");
  }

  var AirVM = {
    serializeProto: serializeProto,
    buildOpMap: buildOpMap,
    remapCode: remapCode,
    emitVmBundle: emitVmBundle,
    runnerSource: RUNNER
  };

  if (typeof module !== "undefined" && module.exports) module.exports = AirVM;
  if (typeof self !== "undefined") self.AirVM = AirVM;
})();
    
