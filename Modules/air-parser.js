// air-parser.js — recursive-descent Lua/Luau parser for the Air pipeline.
// Produces a compact AST; nodes the custom VM compiler cannot lower are
// flagged `fallback = true` so the pipeline leaves that function as original
// source instead of emitting broken bytecode. Structural passes (rename,
// encode) can still read the whole tree.
//
// Grammar follows Lua 5.3 with lenient Luau additions; unsupported Luau
// syntax (type annotations, goto, compound assignment, attributes) parses far
// enough to keep the token stream valid, and marks the subtree fallback.

(function () {
  var tokenize;
  if (typeof AirTokenizer !== "undefined") tokenize = AirTokenizer.tokenize;
  else if (typeof require === "function") tokenize = require("./air-tokenizer.js").tokenize;

  function ParseError(message, line) {
    this.name = "ParseError";
    this.message = message;
    this.line = line;
  }

  function Parser(tokens) {
    this.tokens = tokens.filter(function (t) {
      return t.kind !== "whitespace" && t.kind !== "comment";
    });
    this.i = 0;
    this.fallbackReasons = [];
  }

  Parser.prototype.cur = function () { return this.tokens[this.i]; };
  Parser.prototype.peek = function (n) { return this.tokens[this.i + (n || 0)]; };
  Parser.prototype.atEnd = function () { return this.i >= this.tokens.length; };

  Parser.prototype.markFallback = function (reason, node) {
    this.fallbackReasons.push(reason);
    if (node) node.fallback = true;
  };

  Parser.prototype.is = function (kind, text) {
    var t = this.cur();
    if (!t) return false;
    if (t.kind !== kind) return false;
    return text === undefined || t.text === text;
  };
  Parser.prototype.isKw = function (word) { return this.is("keyword", word); };
  Parser.prototype.accept = function (kind, text) {
    if (this.is(kind, text)) { this.i++; return true; }
    return false;
  };
  Parser.prototype.acceptKw = function (word) { return this.accept("keyword", word); };
  Parser.prototype.expect = function (kind, text) {
    var t = this.cur();
    if (!t || t.kind !== kind || (text !== undefined && t.text !== text)) {
      throw new ParseError("expected " + (text || kind) + " near '" + (t ? t.text : "<eof>") + "'", t ? t.line : 0);
    }
    this.i++;
    return t;
  };
  Parser.prototype.expectName = function () {
    var t = this.cur();
    if (!t || t.kind !== "identifier") throw new ParseError("expected name near '" + (t ? t.text : "<eof>") + "'", t ? t.line : 0);
    this.i++;
    return t.text;
  };

  // ---------- block / statements ----------

  Parser.prototype.parseBlock = function () {
    var start = this.cur();
    var body = [];
    var node = { type: "Block", body: body, s: start ? start.s : 0, e: start ? start.e : 0 };
    while (!this.atEnd() && !this.isKw("end") && !this.isKw("else") && !this.isKw("elseif") && !this.isKw("until")) {
      if (this.accept("symbol", ";")) continue;
      if (this.isKw("return")) { body.push(this.parseReturn()); break; }
      body.push(this.parseStatement());
    }
    var last = this.tokens[this.i - 1];
    if (last) node.e = last.e;
    return node;
  };

  Parser.prototype.parseReturn = function () {
    var t = this.expect("keyword", "return");
    var exprs = [];
    if (!this.blockEnd()) exprs = this.parseExprList();
    this.accept("symbol", ";");
    return { type: "ReturnStatement", exprs: exprs, s: t.s, e: this.tokens[this.i - 1].e || t.e };
  };

  Parser.prototype.blockEnd = function () {
    var t = this.cur();
    if (!t) return true;
    return t.kind === "keyword" &&
      (t.text === "end" || t.text === "else" || t.text === "elseif" || t.text === "until");
  };

  Parser.prototype.parseStatement = function () {
    var t = this.cur();
    if (this.isKw("local")) return this.parseLocal();
    if (this.isKw("function")) return this.parseFunctionDecl();
    if (this.isKw("if")) return this.parseIf();
    if (this.isKw("while")) return this.parseWhile();
    if (this.isKw("repeat")) return this.parseRepeat();
    if (this.isKw("for")) return this.parseFor();
    if (this.isKw("do")) { this.i++; var b = this.parseBlock(); this.expect("keyword", "end"); return { type: "DoStatement", body: b, s: t.s, e: this.tokens[this.i - 1].e }; }
    if (this.isKw("break")) { this.i++; return { type: "BreakStatement", s: t.s, e: t.e }; }
    if (this.isKw("continue")) { this.i++; var n = { type: "ContinueStatement", s: t.s, e: t.e }; this.markFallback("continue (VM subset)", n); return n; }
    if (this.isKw("goto")) { this.i++; var lbl = this.expectName(); var g = { type: "GotoStatement", label: lbl, s: t.s }; this.markFallback("goto/label", g); return g; }
    if (this.is("symbol", "::")) { this.i++; this.expectName(); this.expect("symbol", "::"); var l = { type: "LabelStatement" }; this.markFallback("goto/label", l); return l; }

    // prefix expression: call statement or assignment
    var prefix = this.parsePrefixExpr();
    if (this.is("symbol", "=") || this.is("symbol", ",") || this.isCompoundAssign()) {
      var targets = [prefix];
      while (this.accept("symbol", ",")) targets.push(this.parsePrefixExpr());
      var compound = this.isCompoundAssign();
      var op = compound ? this.cur().text : null;
      if (compound) this.i++;
      else this.accept("symbol", "=");
      var exprs = this.parseExprList();
      var node = { type: "AssignmentStatement", targets: targets, exprs: exprs, compound: op, s: t.s, e: this.tokens[this.i - 1].e };
      if (compound) this.markFallback("compound assignment " + op, node);
      return node;
    }
    if (prefix.type !== "FunctionCallExpression") {
      throw new ParseError("unexpected symbol near '" + t.text + "'", t.line);
    }
    return { type: "FunctionCallStatement", call: prefix, s: t.s, e: prefix.e };
  };

  Parser.prototype.isCompoundAssign = function () {
    var t = this.cur();
    return t && t.kind === "symbol" && ["+=", "-=", "*=", "/=", "%=", "^=", "..=", "//="].indexOf(t.text) >= 0;
  };

  Parser.prototype.parseLocal = function () {
    var t = this.expect("keyword", "local");
    if (this.acceptKw("function")) {
      var name = this.expectName();
      var func = this.parseFunctionBody();
      return { type: "LocalFunctionDeclaration", name: name, func: func, s: t.s, e: this.tokens[this.i - 1].e };
    }
    var names = [this.expectName()];
    while (this.accept("symbol", ",")) names.push(this.expectName());
    var node = { type: "LocalVariableDeclaration", names: names, exprs: [], s: t.s, e: t.e };
    // Luau attribute `<const>` / `<close>`
    if (this.accept("symbol", "<")) {
      while (!this.atEnd() && !this.is("symbol", ">")) this.i++;
      this.accept("symbol", ">");
      this.markFallback("local attribute <const>/<close>", node);
    }
    // Luau type annotation `local x: number`
    if (this.accept("symbol", ":")) {
      this.skipTypeAnnotation();
      this.markFallback("type annotation", node);
    }
    if (this.accept("symbol", "=")) node.exprs = this.parseExprList();
    node.e = this.tokens[this.i - 1].e || node.e;
    return node;
  };

  Parser.prototype.skipTypeAnnotation = function () {
    // consume tokens up to the next statement separator: '=', ',', ')' or ';'
    while (!this.atEnd()) {
      var t = this.cur();
      if (t.kind === "symbol" && (t.text === "=" || t.text === "," || t.text === ")" || t.text === ";")) break;
      if (t.kind === "keyword" && (t.text === "end" || t.text === "else" || t.text === "elseif")) break;
      this.i++;
    }
  };

  Parser.prototype.parseFunctionDecl = function () {
    var t = this.expect("keyword", "function");
    var base = this.expectName();
    var keys = [];
    var method = null;
    while (this.accept("symbol", ".")) keys.push(this.expectName());
    if (this.accept("symbol", ":")) { method = this.expectName(); keys.push(method); }
    var func = this.parseFunctionBody();
    if (method) func.params.unshift("self");
    return { type: "FunctionDeclaration", base: base, keys: keys, method: !!method, func: func, s: t.s, e: this.tokens[this.i - 1].e };
  };

  Parser.prototype.parseFunctionBody = function () {
    var t = this.cur();
    this.expect("symbol", "(");
    var params = [], vararg = false;
    while (!this.accept("symbol", ")")) {
      if (this.accept("symbol", "...")) { vararg = true; this.expect("symbol", ")"); break; }
      params.push(this.expectName());
      if (this.accept("symbol", ":")) { this.skipTypeAnnotation(); this.markFallback("parameter type annotation"); }
      if (!this.accept("symbol", ",")) { this.expect("symbol", ")"); break; }
    }
    var body = this.parseBlock();
    this.expect("keyword", "end");
    return { type: "FunctionLiteralExpression", params: params, vararg: vararg, body: body, s: t ? t.s : 0, e: this.tokens[this.i - 1].e };
  };

  Parser.prototype.parseIf = function () {
    var t = this.expect("keyword", "if");
    var clauses = [];
    var cond = this.parseExpr();
    this.expect("keyword", "then");
    clauses.push({ cond: cond, body: this.parseBlock() });
    while (this.isKw("elseif")) {
      this.i++;
      var c = this.parseExpr();
      this.expect("keyword", "then");
      clauses.push({ cond: c, body: this.parseBlock() });
    }
    var elseBody = null;
    if (this.acceptKw("else")) { elseBody = this.parseBlock(); }
    this.expect("keyword", "end");
    return { type: "IfStatement", clauses: clauses, elseBody: elseBody, s: t.s, e: this.tokens[this.i - 1].e };
  };

  Parser.prototype.parseWhile = function () {
    var t = this.expect("keyword", "while");
    var cond = this.parseExpr();
    this.expect("keyword", "do");
    var body = this.parseBlock();
    this.expect("keyword", "end");
    return { type: "WhileStatement", cond: cond, body: body, s: t.s, e: this.tokens[this.i - 1].e };
  };

  Parser.prototype.parseRepeat = function () {
    var t = this.expect("keyword", "repeat");
    var body = this.parseBlock();
    this.expect("keyword", "until");
    var cond = this.parseExpr();
    return { type: "RepeatStatement", body: body, cond: cond, s: t.s, e: this.tokens[this.i - 1].e };
  };

  Parser.prototype.parseFor = function () {
    var t = this.expect("keyword", "for");
    var first = this.expectName();
    if (this.accept("symbol", "=")) {
      var start = this.parseExpr();
      this.expect("symbol", ",");
      var limit = this.parseExpr();
      var step = null;
      if (this.accept("symbol", ",")) step = this.parseExpr();
      this.expect("keyword", "do");
      var body = this.parseBlock();
      this.expect("keyword", "end");
      return { type: "ForStatement", var: first, start: start, limit: limit, step: step, body: body, s: t.s, e: this.tokens[this.i - 1].e };
    }
    var names = [first];
    while (this.accept("symbol", ",")) names.push(this.expectName());
    this.expectKw("in");
    var exprs = this.parseExprList();
    this.expect("keyword", "do");
    var body = this.parseBlock();
    this.expect("keyword", "end");
    return { type: "ForInStatement", names: names, exprs: exprs, body: body, s: t.s, e: this.tokens[this.i - 1].e };
  };
  Parser.prototype.expectKw = function (w) { this.expect("keyword", w); };

  // ---------- expressions ----------

  Parser.prototype.parseExprList = function () {
    var list = [this.parseExpr()];
    while (this.accept("symbol", ",")) list.push(this.parseExpr());
    return list;
  };

  Parser.prototype.parseExpr = function () { return this.parseBinary(0); };

  // Lua precedence (higher binds tighter). Right-associative: .. and ^.
  var PREC = [
    { op: "or",            p: 1,  right: false },
    { op: "and",           p: 2,  right: false },
    { op: "<",  p: 3, right: false }, { op: ">",  p: 3, right: false },
    { op: "<=", p: 3, right: false }, { op: ">=", p: 3, right: false },
    { op: "~=", p: 3, right: false }, { op: "==", p: 3, right: false },
    { op: "..", p: 6,  right: true  },
    { op: "+",  p: 7, right: false }, { op: "-", p: 7, right: false },
    { op: "*",  p: 8, right: false }, { op: "/", p: 8, right: false },
    { op: "//", p: 8, right: false }, { op: "%", p: 8, right: false },
    { op: "^",  p: 10, right: true  }
  ];
  var BIN_TYPE = {
    or: "OrExpression", and: "AndExpression", "<": "LessThanExpression",
    ">": "GreaterThanExpression", "<=": "LessThanOrEqualsExpression",
    ">=": "GreaterThanOrEqualsExpression", "~=": "NotEqualsExpression",
    "==": "EqualsExpression", "..": "StrCatExpression", "+": "AddExpression",
    "-": "SubExpression", "*": "MulExpression", "/": "DivExpression",
    "//": "IDivExpression", "%": "ModExpression", "^": "PowExpression"
  };

  Parser.prototype.parseBinary = function (minPrec) {
    var left = this.parseUnary();
    for (;;) {
      var t = this.cur();
      if (!t || t.kind !== "symbol" && !(t.kind === "keyword" && (t.text === "and" || t.text === "or"))) break;
      var opText = t.kind === "keyword" ? t.text : t.text;
      var level = null;
      for (var i = 0; i < PREC.length; i++) if (PREC[i].op === opText) { level = PREC[i]; break; }
      if (!level || level.p < minPrec) break;
      this.i++;
      var right = this.parseBinary(level.right ? level.p : level.p + 1);
      left = { type: BIN_TYPE[opText], op: opText, left: left, right: right, s: left.s, e: right.e };
    }
    return left;
  };

  Parser.prototype.parseUnary = function () {
    var t = this.cur();
    if (t && t.kind === "keyword" && (t.text === "not")) {
      this.i++;
      var operand = this.parseUnary();
      return { type: "NotExpression", op: "not", operand: operand, s: t.s, e: operand.e };
    }
    if (t && t.kind === "symbol" && (t.text === "-" || t.text === "#")) {
      this.i++;
      var o = this.parseUnary();
      var type = t.text === "-" ? "NegateExpression" : "LenExpression";
      return { type: type, op: t.text, operand: o, s: t.s, e: o.e };
    }
    return this.parsePostfix();
  };

  Parser.prototype.parsePostfix = function () {
    var expr = this.parsePrimary();
    for (;;) {
      var t = this.cur();
      if (!t) break;
      if (this.accept("symbol", ".")) {
        var key = this.expectName();
        expr = { type: "IndexExpression", obj: expr, key: key, dot: true, s: expr.s, e: this.tokens[this.i - 1].e };
      } else if (this.accept("symbol", "[")) {
        var k = this.parseExpr();
        this.expect("symbol", "]");
        expr = { type: "IndexExpression", obj: expr, key: k, dot: false, s: expr.s, e: this.tokens[this.i - 1].e };
      } else if (this.accept("symbol", ":")) {
        var method = this.expectName();
        var args = this.parseCallArgs();
        expr = { type: "FunctionCallExpression", callee: expr, method: method, args: args, s: expr.s, e: this.tokens[this.i - 1].e };
      } else if (t.kind === "symbol" && (t.text === "(" || t.text === "{" || t.kind === "string" || t.kind === "longstring")) {
        var args2 = this.parseCallArgs();
        expr = { type: "FunctionCallExpression", callee: expr, method: null, args: args2, s: expr.s, e: this.tokens[this.i - 1].e };
      } else break;
    }
    return expr;
  };

  Parser.prototype.parseCallArgs = function () {
    var t = this.cur();
    if (this.accept("symbol", "(")) {
      var args = [];
      if (!this.accept("symbol", ")")) {
        args = this.parseExprList();
        this.expect("symbol", ")");
      }
      return args;
    }
    if (this.is("symbol", "{")) return [this.parseTable()];
    if (t && (t.kind === "string" || t.kind === "longstring" || t.kind === "interp")) {
      this.i++;
      return [{ type: "StringExpression", raw: t.text, value: t.text.slice(1, -1), s: t.s, e: t.e }];
    }
    throw new ParseError("expected function arguments near '" + (t ? t.text : "<eof>") + "'", t ? t.line : 0);
  };

  Parser.prototype.parsePrimary = function () {
    var t = this.cur();
    if (!t) throw new ParseError("unexpected end of file", 0);
    if (t.kind === "number") {
      this.i++;
      return { type: "NumberExpression", raw: t.text, value: t.value, s: t.s, e: t.e };
    }
    if (t.kind === "string" || t.kind === "longstring") {
      this.i++;
      var inner = t.kind === "longstring" ? t.text.replace(/^\[=*\[/, "").replace(/\]=*\]$/, "") : t.text.slice(1, -1);
      return { type: "StringExpression", raw: t.text, value: inner, long: t.kind === "longstring", s: t.s, e: t.e };
    }
    if (t.kind === "interp") {
      this.i++;
      var n = { type: "StringExpression", raw: t.text, value: t.text, interp: true, s: t.s, e: t.e };
      this.markFallback("string interpolation", n);
      return n;
    }
    if (t.kind === "keyword") {
      if (t.text === "nil") { this.i++; return { type: "NilExpression", s: t.s, e: t.e }; }
      if (t.text === "true" || t.text === "false") { this.i++; return { type: "BooleanExpression", value: t.text === "true", s: t.s, e: t.e }; }
      if (t.text === "function") { this.i++; return this.parseFunctionBody(); }
    }
    if (t.kind === "symbol" && t.text === "...") { this.i++; return { type: "VarargExpression", s: t.s, e: t.e }; }
    if (t.kind === "symbol" && t.text === "(") {
      this.i++;
      var e = this.parseExpr();
      this.expect("symbol", ")");
      return { type: "ParenExpression", expr: e, s: t.s, e: this.tokens[this.i - 1].e };
    }
    if (t.kind === "symbol" && t.text === "{") return this.parseTable();
    if (t.kind === "identifier") { this.i++; return { type: "VariableExpression", name: t.text, s: t.s, e: t.e }; }
    throw new ParseError("unexpected token '" + t.text + "'", t.line);
  };

  Parser.prototype.parsePrefixExpr = function () { return this.parsePostfix(); };

  Parser.prototype.parseTable = function () {
    var t = this.expect("symbol", "{");
    var entries = [];
    while (!this.accept("symbol", "}")) {
      if (this.accept("symbol", "[")) {
        var key = this.parseExpr();
        this.expect("symbol", "]");
        this.expect("symbol", "=");
        var val = this.parseExpr();
        entries.push({ kind: "keyed", key: key, value: val });
      } else if (this.cur() && this.cur().kind === "identifier" && this.peek() && this.peek().text === "=" && this.peek().kind === "symbol") {
        var name = this.cur().text; this.i++; this.expect("symbol", "=");
        var v2 = this.parseExpr();
        entries.push({ kind: "named", name: name, value: v2 });
      } else {
        var v3 = this.parseExpr();
        entries.push({ kind: "array", value: v3 });
      }
      if (!this.accept("symbol", ",") && !this.accept("symbol", ";")) {
        this.expect("symbol", "}");
        break;
      }
    }
    if (this.cur() && this.cur().text === "}") this.accept("symbol", "}");
    return { type: "TableConstructorExpression", entries: entries, s: t.s, e: this.tokens[this.i - 1].e };
  };

  function parse(source) {
    var tokens = (typeof source === "string") ? tokenize(source) : source;
    var p = new Parser(tokens);
    try {
      var block = p.parseBlock();
      if (!p.atEnd()) {
        var extra = p.cur();
        throw new ParseError("unexpected trailing token '" + extra.text + "'", extra.line);
      }
      return { ok: true, ast: { type: "Program", body: block.body }, fallbackReasons: p.fallbackReasons, tokens: tokens };
    } catch (err) {
      return { ok: false, error: err.message, line: err.line, fallbackReasons: p.fallbackReasons, tokens: tokens };
    }
  }

  var AirParser = { parse: parse, Parser: Parser, ParseError: ParseError };
  if (typeof module !== "undefined" && module.exports) module.exports = AirParser;
  if (typeof self !== "undefined") self.AirParser = AirParser;
})();
