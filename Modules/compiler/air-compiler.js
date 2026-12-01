// air-compiler.js — custom register-machine compiler for the Air VM.
// Walks the AST and emits serializable protos: { p, v, k, code, f, u }.
// Anything outside the supported subset throws CompilerError; the pipeline
// keeps that function as original Lua source instead of emitting bad bytecode.
//
// Design adapted from catph/customvm (isa.lua, compiler.lua):
//   register file R; constants K; nested protos f; upvalues u
//   captured locals live in cell tables { v } so closures outlive the parent
//   descriptor: { t = "u", i } parent upvalue index | { t = "c", r } cell reg

(function () {
  var OP, OP_ID, BINOP, UNOP;
  if (typeof AirOp !== "undefined") {
    OP = AirOp.AIR_OP; OP_ID = AirOp.AIR_OP_ID; BINOP = AirOp.AIR_BINOP; UNOP = AirOp.AIR_UNOP;
  } else {
    var ax = require("../air-opcodes.js");
    OP = ax.AIR_OP; OP_ID = ax.AIR_OP_ID; BINOP = ax.AIR_BINOP; UNOP = ax.AIR_UNOP;
  }

  function CompilerError(message) { this.name = "CompilerError"; this.message = message; }

  function FuncState(parent, index) {
    this.parent = parent || null;
    this.index = index || 0;
    this.code = [];
    this.k = [];
    this.klookup = {};
    this.protos = [];
    this.upvals = [];
    this.upLookup = {};
    this.locals = [];
    this.scopes = [];
    this.freereg = 0;
    this.lockedCells = {};
    this.params = 0;
    this.vararg = false;
    this.loops = [];
  }

  FuncState.prototype.pushScope = function () { this.scopes.push(this.locals.length); };
  FuncState.prototype.popScope = function () {
    var base = this.scopes.pop();
    while (this.locals.length > base) {
      var l = this.locals.pop();
      if (!l.cell) this.freereg = Math.min(this.freereg, l.reg);
    }
    this.freereg = this._reuse(this.freereg);
  };
  FuncState.prototype._reuse = function (n) { while (this.lockedCells[n]) n++; return n; };
  FuncState.prototype.alloc = function () { var r = this._reuse(this.freereg); this.freereg = r + 1; return r; };
  FuncState.prototype.addK = function (value) {
    var key = typeof value === "string" ? "s:" + value : typeof value + ":" + value;
    if (this.klookup[key]) return this.klookup[key];
    this.k.push(value);
    var idx = this.k.length;
    this.klookup[key] = idx;
    return idx;
  };
  FuncState.prototype.emit = function (op, a, b, c, k, s) {
    var ins = { op: op, a: a || 0, b: b || 0, c: c || 0, k: k || 0, s: s || 0 };
    this.code.push(ins);
    return ins;
  };
  FuncState.prototype.upvalFor = function (name) {
    if (this.upLookup[name] != null) return this.upLookup[name];
    if (!this.parent) return null;
    var p = this.parent.resolveLocal(name);
    if (p) {
      this.parent.markCell(p.reg);
      var idx = this.upvals.push({ t: "c", r: p.reg }) - 1;
      this.upLookup[name] = idx;
      return idx;
    }
    var pu = this.parent.upvalFor(name);
    if (pu == null) return null;
    var idx2 = this.upvals.push({ t: "u", i: pu }) - 1;
    this.upLookup[name] = idx2;
    return idx2;
  };
  FuncState.prototype.resolveLocal = function (name) {
    for (var i = this.locals.length - 1; i >= 0; i--) if (this.locals[i].name === name) return this.locals[i];
    return null;
  };
  FuncState.prototype.markCell = function (reg) {
    for (var i = 0; i < this.locals.length; i++) {
      if (this.locals[i].reg === reg) { this.locals[i].cell = true; this.lockedCells[reg] = true; return; }
    }
  };
  FuncState.prototype.declare = function (name, cell) {
    var reg = this.alloc();
    var entry = { name: name, reg: reg, cell: !!cell };
    this.locals.push(entry);
    return entry;
  };

  // ---------- unsupported-subtree pre-check (safe fallback boundary) -------
  var UNSUPPORTED_TYPES = {
    BreakStatement: "break", ContinueStatement: "continue", GotoStatement: "goto",
    LabelStatement: "label", CompoundExpression: "compound assignment"
  };
  function verifySupported(node, where) {
    if (!node || typeof node !== "object") return;
    if (UNSUPPORTED_TYPES[node.type]) throw new CompilerError(UNSUPPORTED_TYPES[node.type] + " (unsupported subset)");
    if (node.type === "FunctionDeclaration" && node.method) throw new CompilerError("method definition");
    if (node.compound) throw new CompilerError("compound assignment");
    if (node.long || node.interp) throw new CompilerError("long/interpolated string");
    var keys = Object.keys(node);
    for (var i = 0; i < keys.length; i++) {
      var v = node[keys[i]];
      if (Array.isArray(v)) { for (var j = 0; j < v.length; j++) verifySupported(v[j], where); }
      else if (v && typeof v === "object" && v.type) verifySupported(v, where);
    }
  }

  // ---------- free-name analysis: captured locals become cells -----------
  function collectNames(node, out) {
    if (!node || typeof node !== "object") return;
    if (node.type === "VariableExpression") { out[node.name] = true; return; }
    Object.keys(node).forEach(function (k) {
      var v = node[k];
      if (Array.isArray(v)) v.forEach(function (x) { collectNames(x, out); });
      else if (v && typeof v === "object" && v.type) collectNames(v, out);
    });
  }
  function analyzeFree(node, declared, free) {
    (function walk(n) {
      if (!n || typeof n !== "object") return;
      if (n.type === "FunctionLiteralExpression" || n.type === "LocalFunctionDeclaration" || n.type === "FunctionDeclaration") {
        var inner = {};
        collectNames(n, inner);
        Object.keys(inner).forEach(function (name) { if (!declared[name]) free[name] = true; });
        return; // don't descend: inner scope handled by its own analysis
      }
      Object.keys(n).forEach(function (k) {
        var v = n[k];
        if (Array.isArray(v)) v.forEach(walk);
        else if (v && typeof v === "object" && v.type) walk(v);
      });
    })(node);
  }

  function compileFunction(node, parent, index) {
    verifySupported(node, "function");
    var fs = new FuncState(parent, index);
    fs.params = node.params.length;
    fs.vararg = !!node.vararg;

    var declared = {};
    for (var p = 0; p < node.params.length; p++) { fs.declare(node.params[p]); declared[node.params[p]] = true; }
    var free = {};
    analyzeFree(node.body, declared, free);
    Object.keys(free).forEach(function (name) {
      var loc = fs.resolveLocal(name);
      if (loc) fs.markCell(loc.reg);
    });

    for (var q = 0; q < fs.locals.length; q++) {
      var loc = fs.locals[q];
      if (loc.cell) {
        var c = fs.alloc();
        fs.emit(OP.NEWCELL, c);
        fs.emit(OP.SETCELL, c, loc.reg); // seed cell with the argument value
        loc.reg = c;
      }
    }

    compileBlock(fs, node.body);
    fs.emit(OP.RETURN, 0, 1);

    return {
      p: fs.params, v: fs.vararg ? 1 : 0,
      k: fs.k, code: fs.code, f: fs.protos, u: fs.upvals
    };
  }

  function compileBlock(fs, block) {
    fs.pushScope();
    for (var i = 0; i < block.body.length; i++) compileStmt(fs, block.body[i]);
    fs.popScope();
  }

  function compileClosure(fs, node, destReg) {
    var proto = compileFunction(node, fs, fs.protos.length);
    var idx = fs.protos.push(proto) - 1;
    var ins = fs.emit(OP.NEWCLOSURE, destReg, 0, 0, idx);
    ins.caps = proto.u;
    return ins;
  }

  function compileStmt(fs, st) {
    if (!st) return;
    switch (st.type) {
      case "LocalVariableDeclaration": {
        for (var i = 0; i < st.names.length; i++) {
          var entry = fs.declare(st.names[i]);
          var expr = st.exprs[i];
          if (entry.cell) {
            fs.emit(OP.NEWCELL, entry.reg);
            if (expr) { var t = fs.alloc(); emitExpr(fs, expr, t); fs.emit(OP.SETCELL, entry.reg, t); fs.freereg--; }
          } else if (expr) emitExpr(fs, expr, entry.reg);
          else fs.emit(OP.LOADNIL, entry.reg);
        }
        return;
      }
      case "LocalFunctionDeclaration": {
        var entry = fs.declare(st.name);
        var closureReg = entry.cell ? fs.alloc() : entry.reg;
        compileClosure(fs, st.func, closureReg);
        if (entry.cell) {
          fs.emit(OP.NEWCELL, entry.reg);
          fs.emit(OP.SETCELL, entry.reg, closureReg);
          fs.freereg--;
        }
        return;
      }
      case "FunctionDeclaration": {
        compileGlobalFunction(fs, st);
        return;
      }
      case "IfStatement": {
        var condJumps = [], endJumps = [];
        for (var c = 0; c < st.clauses.length; c++) {
          var cl = st.clauses[c];
          var j = emitConditionFalse(fs, cl.cond);
          condJumps.push(j);
          compileBlock(fs, cl.body);
          if (c < st.clauses.length - 1 || st.elseBody) endJumps.push(fs.emit(OP.JUMP).s, fs.code.length);
        }
        condJumps.forEach(function (j) { j.s = fs.code.length - (fs.code.indexOf(j) + 1); });
        if (st.elseBody) compileBlock(fs, st.elseBody);
        endJumps.forEach(function (pair) {
          var ins = fs.code[pair[1] - 1];
          ins.s = fs.code.length - pair[1];
        });
        return;
      }
      case "WhileStatement": {
        var head = fs.code.length;
        var exitJ = emitConditionFalse(fs, st.cond);
        compileBlock(fs, st.body);
        fs.emit(OP.JUMP, 0, 0, 0, 0, head - fs.code.length);
        exitJ.s = fs.code.length - (fs.code.indexOf(exitJ) + 1);
        return;
      }
      case "RepeatStatement": {
        var head2 = fs.code.length;
        compileBlock(fs, st.body);
        var j2 = emitConditionFalse(fs, st.cond);
        j2.s = head2 - (fs.code.indexOf(j2) + 1); // jump back while condition false
        return;
      }
      case "ForStatement": {
        var r0 = fs.alloc(), r1 = fs.alloc(), r2 = fs.alloc();
        emitExpr(fs, st.start, r0);
        emitExpr(fs, st.limit, r1);
        if (st.step) emitExpr(fs, st.step, r2); else fs.emit(OP.LOADK, r2, fs.addK(1));
        fs.locals.push({ name: st.var, reg: r0, cell: false });
        var prep = fs.emit(OP.FORNPREP, r0);
        var bodyHead = fs.code.length;
        compileBlock(fs, st.body);
        var loop = fs.emit(OP.FORNLOOP, r0);
        loop.s = fs.code.indexOf(prep) - fs.code.indexOf(loop) - 1; // back to FORNPREP
        prep.s = fs.code.length - fs.code.indexOf(prep) - 1; // exit jumps past the loop
        fs.locals.pop();
        return;
      }
      case "ForInStatement": {
        var a = fs.alloc(), b = fs.alloc(), c = fs.alloc();
        if (st.exprs[0] && st.exprs[0].type === "FunctionCallExpression")
          compileCall(fs, st.exprs[0], a, 3); // iterator, state, control
        else if (st.exprs[0]) emitExpr(fs, st.exprs[0], a);
        else fs.emit(OP.LOADNIL, a);
        if (st.exprs[1]) emitExpr(fs, st.exprs[1], b); else fs.emit(OP.LOADNIL, b);
        if (st.exprs[2]) emitExpr(fs, st.exprs[2], c); else fs.emit(OP.LOADNIL, c);
        for (var v = 0; v < st.names.length; v++)
          fs.locals.push({ name: st.names[v], reg: a + 3 + v, cell: false });
        var gl = fs.emit(OP.FORGLOOP, a);
        gl.c = st.names.length;
        var gbody = fs.code.length;
        compileBlock(fs, st.body);
        var back = fs.emit(OP.JUMP);
        back.s = fs.code.indexOf(gl) - fs.code.indexOf(back) - 1; // back to FORGLOOP
        gl.s = fs.code.length - fs.code.indexOf(gl) - 1; // nil iterator exits past loop
        for (var v2 = 0; v2 < st.names.length; v2++) fs.locals.pop();
        return;
      }
      case "DoStatement": compileBlock(fs, st.body); return;
      case "ReturnStatement": {
        if (!st.exprs.length) { fs.emit(OP.RETURN, 0, 1); return; }
        var allVararg = st.exprs.length === 1 && st.exprs[0].type === "VarargExpression";
        if (allVararg) { fs.emit(OP.VARARG, 0, 0); fs.emit(OP.RETURN, 0, 0); return; }
        var base = fs.alloc();
        for (var e = 0; e < st.exprs.length; e++) {
          if (st.exprs[e].type === "VarargExpression") { fs.emit(OP.VARARG, base + e, 0); fs.emit(OP.RETURN, base, 0); return; }
          emitExpr(fs, st.exprs[e], base + e);
        }
        fs.emit(OP.RETURN, base, st.exprs.length + 1);
        return;
      }
      case "FunctionCallStatement":
        compileCall(fs, st.call, null, 0);
        return;
      case "AssignmentStatement": {
        for (var t2 = 0; t2 < st.targets.length; t2++) {
          var target = st.targets[t2];
          var vr = fs.alloc();
          emitExpr(fs, st.exprs[t2], vr);
          storeTarget(fs, target, vr);
          fs.freereg--;
        }
        return;
      }
      default:
        throw new CompilerError("unsupported statement " + st.type);
    }
  }

  function storeTarget(fs, target, valueReg) {
    if (target.type === "VariableExpression") {
      var loc = fs.resolveLocal(target.name);
      if (loc) { if (loc.cell) fs.emit(OP.SETCELL, loc.reg, valueReg); else fs.emit(OP.MOVE, loc.reg, valueReg); return; }
      var uv = fs.upvalFor(target.name);
      if (uv != null) { fs.emit(OP.SETUPVAL, valueReg, uv); return; }
      fs.emit(OP.SETGLOBAL, valueReg, fs.addK(target.name));
      return;
    }
    if (target.type === "IndexExpression") {
      var objR = fs.alloc();
      emitExpr(fs, target.obj, objR);
      if (target.dot) fs.emit(OP.SETFIELD, valueReg, objR, fs.addK(target.key));
      else { var kR = fs.alloc(); emitExpr(fs, target.key, kR); fs.emit(OP.SETINDEX, valueReg, objR, kR); fs.freereg--; }
      fs.freereg--;
      return;
    }
    throw new CompilerError("unsupported assignment target");
  }

  function compileGlobalFunction(fs, st) {
    var proto = compileFunction(st.func, fs, fs.protos.length);
    var idx = fs.protos.push(proto) - 1;
    var tmp = fs.alloc();
    var ins = fs.emit(OP.NEWCLOSURE, tmp, 0, 0, idx);
    ins.caps = proto.u;
    if (st.keys.length === 0) {
      fs.emit(OP.SETGLOBAL, tmp, fs.addK(st.base));
    } else {
      var gR = fs.alloc();
      fs.emit(OP.GETGLOBAL, gR, fs.addK(st.base));
      for (var j = 0; j < st.keys.length; j++) {
        var last = j === st.keys.length - 1;
        if (last) fs.emit(OP.SETFIELD, tmp, gR, fs.addK(st.keys[j]));
        else {
          var n2 = fs.alloc();
          fs.emit(OP.GETFIELD, n2, gR, fs.addK(st.keys[j]));
          gR = n2;
        }
      }
      fs.freereg--;
    }
    fs.freereg--;
  }

  function compileCall(fs, call, destReg, retCount) {
    var args = call.args || [];
    if (call.method) {
      var b = fs.alloc();
      emitExpr(fs, call.callee, b);
      fs.emit(OP.SELF, b, b, fs.addK(call.method));
      for (var ai = 0; ai < args.length; ai++) emitExpr(fs, args[ai], b + 1 + ai);
      fs.emit(OP.CALL, b, args.length + 2, (retCount == null ? 0 : retCount + 1));
      return b;
    }
    var a = fs.alloc();
    emitExpr(fs, call.callee, a);
    for (var aj = 0; aj < args.length; aj++) emitExpr(fs, args[aj], a + 1 + aj);
    fs.emit(OP.CALL, a, args.length + 1, (retCount == null ? 0 : retCount + 1));
    return a;
  }

  // ---- expressions ----
  var COMPARE_OP = {
    EqualsExpression: OP.JUMPEQ, NotEqualsExpression: OP.JUMPEQ,
    LessThanExpression: OP.JUMPLT, GreaterThanExpression: OP.JUMPLT,
    LessThanOrEqualsExpression: OP.JUMPLE, GreaterThanOrEqualsExpression: OP.JUMPLE
  };

  function emitExpr(fs, node, d) {
    switch (node.type) {
      case "NumberExpression":
        if (node.value == null) throw new CompilerError("non-plain number literal");
        fs.emit(OP.LOADK, d, fs.addK(node.value)); return;
      case "StringExpression":
        if (node.long || node.interp) throw new CompilerError("long/interpolated string");
        if (/[\\\x00-\x1f]/.test(node.value)) throw new CompilerError("escaped string literal");
        fs.emit(OP.LOADK, d, fs.addK(node.value)); return;
      case "BooleanExpression": fs.emit(OP.LOADBOOL, d, node.value ? 1 : 0); return;
      case "NilExpression": fs.emit(OP.LOADNIL, d); return;
      case "VarargExpression": fs.emit(OP.VARARG, d, 0); return;
      case "VariableExpression": {
        var loc = fs.resolveLocal(node.name);
        if (loc) { if (loc.cell) fs.emit(OP.GETCELL, d, loc.reg); else fs.emit(OP.MOVE, d, loc.reg); return; }
        var uv = fs.upvalFor(node.name);
        if (uv != null) { fs.emit(OP.GETUPVAL, d, uv); return; }
        fs.emit(OP.GETGLOBAL, d, fs.addK(node.name)); return;
      }
      case "ParenExpression": emitExpr(fs, node.expr, d); return;
      case "IndexExpression": {
        var objR = fs.alloc();
        emitExpr(fs, node.obj, objR);
        if (node.dot) fs.emit(OP.GETFIELD, d, objR, fs.addK(node.key));
        else { var kR = fs.alloc(); emitExpr(fs, node.key, kR); fs.emit(OP.GETINDEX, d, objR, kR); fs.freereg--; }
        fs.freereg--; return;
      }
      case "FunctionCallExpression": {
        var r = compileCall(fs, node, d, 1);
        if (r !== d) fs.emit(OP.MOVE, d, r);
        fs.freereg--; return;
      }
      case "FunctionLiteralExpression": compileClosure(fs, node, d); return;
      case "TableConstructorExpression": {
        fs.emit(OP.NEWTABLE, d);
        var base = fs.alloc();
        var count = 0;
        for (var i = 0; i < node.entries.length; i++) {
          var en = node.entries[i];
          if (en.kind === "array") { emitExpr(fs, en.value, base + count); count++; }
          else if (en.kind === "named") {
            var vr = fs.alloc(); emitExpr(fs, en.value, vr);
            fs.emit(OP.SETFIELD, vr, d, fs.addK(en.name)); fs.freereg--;
          } else {
            var k2 = fs.alloc(); emitExpr(fs, en.key, k2);
            var v2 = fs.alloc(); emitExpr(fs, en.value, v2);
            fs.emit(OP.SETINDEX, v2, d, k2); fs.freereg -= 2;
          }
        }
        if (count) fs.emit(OP.SETLIST, d, base, count, 1);
        fs.freereg--; return;
      }
      case "AddExpression": case "SubExpression": case "MulExpression": case "DivExpression":
      case "ModExpression": case "PowExpression": case "IDivExpression": {
        var op = BINOP[node.type];
        var l = fs.alloc(), r2 = fs.alloc();
        emitExpr(fs, node.left, l); emitExpr(fs, node.right, r2);
        fs.emit(op, d, l, r2); fs.freereg -= 2; return;
      }
      case "StrCatExpression": {
        var lc = fs.alloc(), rc = fs.alloc();
        emitExpr(fs, node.left, lc); emitExpr(fs, node.right, rc);
        fs.emit(OP.CONCAT, d, lc, rc); fs.freereg -= 2; return;
      }
      case "NotExpression": case "NegateExpression": case "LenExpression": {
        var op2 = UNOP[node.type];
        var o = fs.alloc(); emitExpr(fs, node.operand, o);
        fs.emit(op2, d, o); fs.freereg--; return;
      }
      case "AndExpression": case "OrExpression": {
        emitExpr(fs, node.left, d);
        var test = node.type === "AndExpression" ? OP.JUMPIFNOT : OP.JUMPIF;
        var j = fs.emit(test, d);
        emitExpr(fs, node.right, d);
        j.s = fs.code.length - (fs.code.indexOf(j) + 1); return;
      }
      case "EqualsExpression": case "NotEqualsExpression": case "LessThanExpression":
      case "GreaterThanExpression": case "LessThanOrEqualsExpression": case "GreaterThanOrEqualsExpression":
        emitCompareValue(fs, node, d); return;
      default:
        throw new CompilerError("unsupported expression " + node.type);
    }
  }

  function emitCompareValue(fs, node, d) {
    if (node.type === "NotEqualsExpression") {
      emitCompareValue(fs, { type: "EqualsExpression", left: node.left, right: node.right }, d);
      fs.emit(OP.NOT, d, d);
      return;
    }
    var l = fs.alloc(), r = fs.alloc();
    emitExpr(fs, node.left, l); emitExpr(fs, node.right, r);
    var op = COMPARE_OP[node.type];
    var swap = node.type === "GreaterThanExpression" || node.type === "GreaterThanOrEqualsExpression";
    if (swap) { var t = l; l = r; r = t; }
    // default true; if the comparison holds keep it, otherwise set false.
    fs.emit(OP.LOADBOOL, d, 1);
    var jt = fs.emit(op, l, 0, r);
    fs.emit(OP.LOADBOOL, d, 0);
    var je = fs.emit(OP.JUMP);
    jt.s = fs.code.length - (fs.code.indexOf(jt) + 1);
    je.s = fs.code.length - (fs.code.indexOf(je) + 1);
    fs.freereg -= 2;
  }

  // emit a jump instruction that fires when the condition is falsy:
  // evaluate the condition into a register, then JUMPIFNOT.
  function emitConditionFalse(fs, node) {
    var t = fs.alloc();
    emitExpr(fs, node, t);
    var j = fs.emit(OP.JUMPIFNOT, t);
    fs.freereg--;
    return j;
  }

  var AirCompiler = {
    compileFunction: compileFunction,
    CompilerError: CompilerError,
    verifySupported: verifySupported
  };

  if (typeof module !== "undefined" && module.exports) module.exports = AirCompiler;
  if (typeof self !== "undefined") self.AirCompiler = AirCompiler;
})();
