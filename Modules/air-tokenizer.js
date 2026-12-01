// air-tokenizer.js — Luau lexer for the Air pipeline.
// Merges the Oxyfuscator tokenizer structure with the Air core's extra cases:
// long-bracket strings/comments, backtick interpolation (opaque), hex/bin/
// underscore numbers, and Luau-only keywords/operators. Produces a flat token
// list with offsets so both token-level passes (rename, encode) and the AST
// parser can consume it.

var AIR_KEYWORDS = {};
(function () {
  var words = ["and","break","do","else","elseif","end","false","for","function",
    "if","in","local","nil","not","or","repeat","return","then","true","until",
    "while","continue","type","export","readonly","goto"];
  for (var i = 0; i < words.length; i++) AIR_KEYWORDS[words[i]] = true;
})();

var AIR_MULTI_OPS = ["...","..=","//=","<<=",">>=","==","~=","<=",">=","::",
  "+=","-=","*=","/=","%=","^=","//","<<",">>","..","->"];

function isIdentStart(c) { return c === "_" || /[A-Za-z]/.test(c); }
function isIdentChar(c) { return isIdentStart(c) || /[0-9]/.test(c); }
function isDigit(c) { return c >= "0" && c <= "9"; }
function isHexDigit(c) { return isDigit(c) || /[A-Fa-f]/.test(c); }

function longBracketLevel(src, at) {
  if (src[at] !== "[") return -1;
  var j = at + 1, eq = 0;
  while (src[j] === "=") { eq++; j++; }
  return src[j] === "[" ? eq : -1;
}
function readLongBracket(src, at, level) {
  var j = at + 2 + level;
  if (src[j] === "\n") j++;
  var close = "]" + new Array(level + 1).join("=") + "]";
  var end = src.indexOf(close, j);
  return end === -1 ? src.length : end + close.length;
}

function tokenize(src) {
  var tokens = [];
  var i = 0, len = src.length, line = 1;
  function push(kind, text, s, e, value) {
    tokens.push({ kind: kind, text: text, line: line, s: s, e: e, value: value });
    var nl = text.match(/\n/g);
    if (nl) line += nl.length;
  }
  while (i < len) {
    var c = src[i];

    // whitespace
    if (/\s/.test(c)) {
      var j = i + 1;
      while (j < len && /\s/.test(src[j])) j++;
      push("whitespace", src.slice(i, j), i, j);
      i = j; continue;
    }

    // comments
    if (c === "-" && src[i + 1] === "-") {
      var s = i;
      var lb = longBracketLevel(src, i + 2);
      if (lb >= 0) {
        var e2 = readLongBracket(src, i + 2, lb);
        push("comment", src.slice(s, e2), s, e2);
        i = e2; continue;
      }
      while (i < len && src[i] !== "\n") i++;
      push("comment", src.slice(s, i), s, i);
      continue;
    }

    // long bracket string
    var lb2 = longBracketLevel(src, i);
    if (lb2 >= 0) {
      var e3 = readLongBracket(src, i, lb2);
      push("longstring", src.slice(i, e3), i, e3);
      i = e3; continue;
    }

    // backtick interpolation string — kept opaque (embedded expressions are
    // not tokenized; rewriting it risks changing the literal text)
    if (c === "`") {
      var s4 = i; i++;
      while (i < len) {
        if (src[i] === "\\") { i += 2; continue; }
        if (src[i] === "`") { i++; break; }
        if (src[i] === "\n") break;
        i++;
      }
      push("interp", src.slice(s4, i), s4, i);
      continue;
    }

    // quoted strings
    if (c === '"' || c === "'") {
      var q = c, s5 = i, hasEscape = false;
      i++;
      while (i < len && src[i] !== q) {
        if (src[i] === "\\") { hasEscape = true; i += 2; continue; }
        if (src[i] === "\n") break;
        i++;
      }
      if (src[i] === q) i++;
      push("string", src.slice(s5, i), s5, i, { escaped: hasEscape });
      continue;
    }

    // numbers
    if (isDigit(c) || (c === "." && isDigit(src[i + 1]))) {
      var s6 = i;
      var hex = c === "0" && (src[i + 1] === "x" || src[i + 1] === "X");
      var bin = c === "0" && (src[i + 1] === "b" || src[i + 1] === "B");
      if (hex) {
        i += 2;
        while (i < len && (isHexDigit(src[i]) || src[i] === "_")) i++;
      } else if (bin) {
        i += 2;
        while (i < len && (src[i] === "0" || src[i] === "1" || src[i] === "_")) i++;
      } else {
        while (i < len && (isDigit(src[i]) || src[i] === "_")) i++;
        if (src[i] === ".") { i++; while (i < len && (isDigit(src[i]) || src[i] === "_")) i++; }
        if (src[i] === "e" || src[i] === "E") {
          i++;
          if (src[i] === "+" || src[i] === "-") i++;
          while (i < len && (isDigit(src[i]) || src[i] === "_")) i++;
        }
      }
      var raw = src.slice(s6, i);
      var plainInt = !hex && !bin && /^[0-9](_?[0-9])*$/.test(raw);
      push("number", raw, s6, i, plainInt ? parseInt(raw.replace(/_/g, ""), 10) : null);
      continue;
    }

    // identifiers / keywords
    if (isIdentStart(c)) {
      var s7 = i; i++;
      while (i < len && isIdentChar(src[i])) i++;
      var word = src.slice(s7, i);
      push(AIR_KEYWORDS[word] ? "keyword" : "identifier", word, s7, i);
      continue;
    }

    // operators / punctuation
    var multi = null;
    for (var m = 0; m < AIR_MULTI_OPS.length; m++) {
      if (src.startsWith(AIR_MULTI_OPS[m], i)) { multi = AIR_MULTI_OPS[m]; break; }
    }
    if (multi) {
      push("symbol", multi, i, i + multi.length);
      i += multi.length; continue;
    }
    push("symbol", c, i, i + 1);
    i++;
  }
  return tokens;
}

var AirTokenizer = { tokenize: tokenize, KEYWORDS: AIR_KEYWORDS };
if (typeof module !== "undefined" && module.exports) module.exports = AirTokenizer;
if (typeof self !== "undefined") self.AirTokenizer = AirTokenizer;
