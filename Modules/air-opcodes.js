// air-opcodes.js — shared opcode catalogue for the Air custom compiler + VM.
// The compiler emits stable internal ids here; the VM emitter remaps those
// ids to random per-build numbers (Oxyfuscator-style handler masking) so the
// bytecode constant table never shows the textbook opcode order.
//
// Layout of an emitted instruction:
//   { op, a, b, c, k, s }
//     op  internal opcode name key (compiler) / remapped number (VM output)
//     a,b,c  register operands (meaning depends on op)
//     k    constant-table index (1-based) or proto index
//     s    signed jump offset (instructions, applied to pc)

var AIR_OP = {
  MOVE:        "MOVE",        // R[a] = R[b]
  LOADK:       "LOADK",       // R[a] = K[k]
  LOADBOOL:    "LOADBOOL",     // R[a] = (b ~= 0)
  LOADNIL:     "LOADNIL",      // R[a] = nil
  GETGLOBAL:   "GETGLOBAL",    // R[a] = env[K[k]]
  SETGLOBAL:   "SETGLOBAL",    // env[K[k]] = R[a]
  GETUPVAL:    "GETUPVAL",     // R[a] = ups[b].v
  SETUPVAL:    "SETUPVAL",     // ups[b].v = R[a]
  NEWCELL:     "NEWCELL",      // R[a] = {} (captured-local cell)
  GETCELL:     "GETCELL",      // R[a] = R[b].v
  SETCELL:     "SETCELL",      // R[b].v = R[a]
  NEWTABLE:    "NEWTABLE",     // R[a] = {}
  GETFIELD:    "GETFIELD",     // R[a] = R[b][K[k]]
  SETFIELD:    "SETFIELD",     // R[b][K[k]] = R[a]
  GETINDEX:    "GETINDEX",     // R[a] = R[b][R[c]]
  SETINDEX:    "SETINDEX",     // R[b][R[c]] = R[a]
  SETLIST:     "SETLIST",      // R[a][start .. start+count-1] = R[base ..]
  ADD:         "ADD",          // R[a] = R[b] + R[c]
  SUB:         "SUB",
  MUL:         "MUL",
  DIV:         "DIV",
  MOD:         "MOD",
  POW:         "POW",
  IDIV:        "IDIV",         // R[a] = floor(R[b]/R[c])
  CONCAT:      "CONCAT",       // R[a] = R[b] .. R[b+1] .. .. R[c]
  NOT:         "NOT",         // R[a] = not R[b]
  NEG:         "NEG",          // R[a] = -R[b]
  LEN:         "LEN",          // R[a] = #R[b]
  JUMP:        "JUMP",         // pc += s
  JUMPIF:      "JUMPIF",       // if R[a] then pc += s
  JUMPIFNOT:   "JUMPIFNOT",    // if not R[a] then pc += s
  JUMPEQ:      "JUMPEQ",       // if R[a] == R[c] then pc += s
  JUMPLT:      "JUMPLT",       // if R[a] <  R[c] then pc += s
  JUMPLE:      "JUMPLE",       // if R[a] <= R[c] then pc += s
  CALL:        "CALL",         // R[a](args R[a+1..a+b-1]); b=0 => until top; c=0 => multret
  RETURN:      "RETURN",       // b=1 none, b=2 one, b=0 multret, b=n n-1 values
  NEWCLOSURE:  "NEWCLOSURE",   // R[a] = make(proto[k], caps)
  VARARG:      "VARARG",       // R[a..] = varargs; n=0 => all
  FORNPREP:    "FORNPREP",     // numeric for setup; exit if out of range
  FORNLOOP:    "FORNLOOP",     // numeric for step/back-jump
  FORGLOOP:    "FORGLOOP",     // generic for iterator step
  SELF:        "SELF",         // R[a+1]=R[b]; R[a]=R[b][K[c]] (method call)
  CLOSEUPVALS: "CLOSEUPVALS"   // reserved (no-op under cell model)
};

// stable internal ids (compiler + JS test interpreter); the Lua VM emitter
// remaps these to random numbers per build.
var AIR_OP_ID = {};
(function () {
  var names = Object.keys(AIR_OP);
  for (var i = 0; i < names.length; i++) AIR_OP_ID[AIR_OP[names[i]]] = i + 1;
})();

var AIR_BINOP = {
  AddExpression:     AIR_OP.ADD,
  SubExpression:     AIR_OP.SUB,
  MulExpression:     AIR_OP.MUL,
  DivExpression:     AIR_OP.DIV,
  ModExpression:     AIR_OP.MOD,
  PowExpression:     AIR_OP.POW,
  IDivExpression:    AIR_OP.IDIV
};

var AIR_UNOP = {
  NotExpression: AIR_OP.NOT,
  NegateExpression: AIR_OP.NEG,
  LenExpression:   AIR_OP.LEN
};

if (typeof module !== "undefined" && module.exports) {
  module.exports = { AIR_OP: AIR_OP, AIR_OP_ID: AIR_OP_ID, AIR_BINOP: AIR_BINOP, AIR_UNOP: AIR_UNOP };
}
if (typeof self !== "undefined") {
  self.AirOp = { AIR_OP: AIR_OP, AIR_OP_ID: AIR_OP_ID, AIR_BINOP: AIR_BINOP, AIR_UNOP: AIR_UNOP };
    }
