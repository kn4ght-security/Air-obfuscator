// ═══════════════════════════════════════════════════════════════════════════
//  Air Obfuscator — compiler.js  (macro + attribute pre-processor)
//
//  Pipeline (runs BEFORE obfuscate-core.js):
//    raw Luau source
//      → AttributePass   (AR_ATTRIBUTES — Luraph-style: first-statement,
//                         inherited, scope-aware)
//      → MacroPass       (all AR_ macro expansions)
//      → obfuscate()     (encode / VM / CFF)
//
//  KEY DESIGN DECISIONS matching the Luraph spec:
//  ─────────────────────────────────────────────
//  1. AR_ATTRIBUTES must be the FIRST statement of a function body.
//     The only exception: the file outer scope may have one
//     `if not AR_OBFUSCATED then … end` guard before it.
//  2. Attributes are INHERITED: child functions automatically inherit
//     parent attributes unless they explicitly override with their own
//     AR_ATTRIBUTES call.
//  3. AR_ATTRIBUTES works on:
//       AR_ATTRIBUTES(...)                          ← outer scope
//       local function f() AR_ATTRIBUTES(...) end
//       local f = function() AR_ATTRIBUTES(...) end
//       function M:f() AR_ATTRIBUTES(...) end
//  4. The compiler strips AR_ATTRIBUTES calls from the output — they are
//     compile-time only, like Luraph's LPH_ATTRIBUTES.
//  5. Guard code injected by attributes runs at function entry, after
//     the AR_ATTRIBUTES call is removed.
// ═══════════════════════════════════════════════════════════════════════════

"use strict";

// ── Helpers ───────────────────────────────────────────────────────────────────
function _ri(lo, hi) { return Math.floor(Math.random() * (hi - lo + 1)) + lo; }
function _charCall(cp) { return "string.char(" + cp + ")"; }
function _strAsCC(s) {
  var p = [];
  for (var i = 0; i < s.length; i++) p.push(_charCall(s.charCodeAt(i)));
  return "table.concat({" + p.join(",") + "})";
}
function _xorHash(s) {
  var h = 0;
  for (var i = 0; i < s.length; i++) h = (h ^ s.charCodeAt(i)) >>> 0;
  return h;
}
var _dfC = 0, _nameC = 0;
function _uname() { return "_ac" + (++_nameC).toString(16).padStart(4,"0"); }

// ── Luau source scanner ───────────────────────────────────────────────────────
// Minimal tokeniser that skips strings/comments so we can find real keywords.

function _skipString(src, i) {
  // long string [[...]] or [==[...]==]
  if (src[i] === "[") {
    var eq = 0, j = i + 1;
    while (src[j] === "=") { eq++; j++; }
    if (src[j] === "[") {
      var close = "]" + "=".repeat(eq) + "]";
      var e = src.indexOf(close, j + 1);
      return e < 0 ? src.length : e + close.length;
    }
  }
  // quoted string
  var q = src[i]; j = i + 1;
  while (j < src.length) {
    if (src[j] === "\\") { j += 2; continue; }
    if (src[j] === q) { return j + 1; }
    j++;
  }
  return j;
}

function _skipComment(src, i) {
  // long comment --[[...]]
  if (src[i + 2] === "[") {
    var eq = 0, j = i + 3;
    while (src[j] === "=") { eq++; j++; }
    if (src[j] === "[") {
      var close = "]" + "=".repeat(eq) + "]";
      var e = src.indexOf(close, j + 1);
      return e < 0 ? src.length : e + close.length;
    }
  }
  // line comment
  var e2 = src.indexOf("\n", i + 2);
  return e2 < 0 ? src.length : e2 + 1;
}

// Find matching "end" for a function/do/if/for/while/repeat block.
// `start` is the position right after the opening keyword's header
// (i.e. after the closing ")" of function params, or after "do"/"then").
// Returns position after the matching "end".
function _findEnd(src, start) {
  var i = start, depth = 1, len = src.length;
  while (i < len && depth > 0) {
    var c = src[i];
    if (c === "-" && src[i+1] === "-") { i = _skipComment(src, i); continue; }
    if (c === '"' || c === "'" || (c === "[" && (src[i+1] === "[" || src[i+1] === "="))) {
      i = _skipString(src, i); continue;
    }
    var kw = src.slice(i).match(/^([a-z]+)/);
    if (kw) {
      var k = kw[1];
      if (k === "function" || k === "do" || k === "if" || k === "for" || k === "while" || k === "repeat") depth++;
      else if (k === "end") { depth--; if (depth === 0) return i + 3; }
      else if (k === "until") depth--;
      i += Math.max(1, k.length);
    } else { i++; }
  }
  return i;
}

// Find the balanced end of a parenthesised argument list starting at `i`
// (src[i] must be "("). Returns position after the closing ")".
function _findCloseParen(src, i) {
  var depth = 0, len = src.length;
  while (i < len) {
    var c = src[i];
    if (c === "-" && src[i+1] === "-") { i = _skipComment(src, i); continue; }
    if (c === '"' || c === "'" || (c === "[" && (src[i+1] === "[" || src[i+1] === "="))) {
      i = _skipString(src, i); continue;
    }
    if (c === "(") { depth++; i++; }
    else if (c === ")") { depth--; i++; if (depth === 0) return i; }
    else i++;
  }
  return i;
}

// ═══════════════════════════════════════════════════════════════════════════
//  ATTRIBUTE SYSTEM
// ═══════════════════════════════════════════════════════════════════════════

// Default config — matches what AR_FAST gives you
var _ATTR_DEFAULTS = {
  vm: null,          // "none" | "light" | "heavy"
  guards: {},        // set of guard names → true
  encrypt: false,
  encKey: null,
  inline: false,
  noupvals: false,
  unroll: false,
  deadcode: 0,
  spin: 0,
  errorHandling: true,
  preset: null,      // "fast" | "balanced" | "secure"
};

var _PRESETS = {
  fast:     { vm: "none",  guards: [] },
  balanced: { vm: "light", guards: ["hook_silent"] },
  secure:   { vm: "heavy", guards: ["hook", "scope", "trust"] },
};

function _cloneAttr(a) {
  return {
    vm: a.vm, guards: Object.assign({}, a.guards),
    encrypt: a.encrypt, encKey: a.encKey,
    inline: a.inline, noupvals: a.noupvals, unroll: a.unroll,
    deadcode: a.deadcode, spin: a.spin,
    errorHandling: a.errorHandling, preset: a.preset,
  };
}

function _mergeAttr(parent, child) {
  // Luraph inheritance: child gets parent values for any attr it didn't set.
  // We model this by: if child has vm===null, inherit parent.vm; etc.
  var r = _cloneAttr(child);
  if (r.vm === null && parent.vm !== null) r.vm = parent.vm;
  if (!r.preset && parent.preset) r.preset = parent.preset;
  // inherit individual guards the child didn't mention
  for (var g in parent.guards) {
    if (!(g in r.guards)) r.guards[g] = parent.guards[g];
  }
  if (!r.encrypt && parent.encrypt) { r.encrypt = true; r.encKey = r.encKey || parent.encKey; }
  return r;
}

// Parse the raw text inside AR_ATTRIBUTES(...)
function _parseAttrs(raw, parentCfg) {
  var cfg = _cloneAttr(_ATTR_DEFAULTS);
  // If no explicit overrides in this block, inherit everything from parent
  if (!raw.trim()) return parentCfg ? _mergeAttr(parentCfg, cfg) : cfg;

  var pos = 0;
  while (pos < raw.length) {
    var ws = raw.slice(pos).match(/^[\s,]+/);
    if (ws) { pos += ws[0].length; }
    if (pos >= raw.length) break;
    var id = raw.slice(pos).match(/^([A-Z_][A-Z0-9_]*)/);
    if (!id) { pos++; continue; }
    pos += id[1].length;
    var ident = id[1];
    // read optional (arg)
    var arg = null;
    var argM = raw.slice(pos).match(/^\s*\(([^)]*)\)/);
    if (argM) { arg = argM[1].trim(); pos += argM[0].length; }

    switch (ident) {
      // ── Luraph-style ──────────────────────────────────────────
      case "VM":
        if (arg === "NONE")  cfg.vm = "none";
        else if (arg === "OPAL") cfg.vm = "light";
        else if (arg === "ONYX") cfg.vm = "heavy";
        break;
      case "PRESET":
        if (arg === "FAST")     { cfg.preset = "fast";     cfg.vm = "none";  }
        else if (arg === "BALANCED") { cfg.preset = "balanced"; cfg.vm = "light"; }
        else if (arg === "SECURE")   { cfg.preset = "secure";  cfg.vm = "heavy";
          cfg.guards["hook"] = true; cfg.guards["scope"] = true; cfg.guards["trust"] = true; }
        break;
      case "ERROR_HANDLING":
        cfg.errorHandling = (arg !== "false");
        break;
      case "INLINE":
        cfg.inline = true;
        break;
      case "NO_UPVALUES":
        cfg.noupvals = true;
        break;
      case "UNROLL":
        cfg.unroll = true;
        break;
      case "ENCRYPT":
        cfg.encrypt = true;
        if (arg) cfg.encKey = arg.split(",")[0].replace(/['"]/g, "").trim() || null;
        break;
      case "TRANSFORM":
        // CONTROL_FLOW → CFF hint, EXTRACT → encrypt hint
        if (arg && arg.indexOf("CONTROL_FLOW") >= 0) cfg.vm = "light";
        if (arg && arg.indexOf("EXTRACT") >= 0) cfg.encrypt = true;
        break;
      // ── AR_ style ─────────────────────────────────────────────
      case "AR_FAST":     cfg.vm = "none";  break;
      case "AR_BALANCED": cfg.vm = "light"; cfg.guards["hook_silent"] = true; break;
      case "AR_SECURE":   cfg.vm = "heavy"; cfg.guards["hook"] = true; cfg.guards["scope"] = true; cfg.guards["trust"] = true; break;
      case "AR_ENCRYPT":      cfg.encrypt = true; break;
      case "AR_ENCRYPT_KEY":  cfg.encrypt = true; cfg.encKey = arg ? arg.replace(/['"]/g,"").trim() : null; break;
      case "AR_VM_NONE":  cfg.vm = "none";  break;
      case "AR_VM_LIGHT": cfg.vm = "light"; break;
      case "AR_VM_HEAVY": cfg.vm = "heavy"; break;
      case "AR_GUARD_HOOK":        cfg.guards["hook"] = true;        break;
      case "AR_GUARD_HOOK_SILENT": cfg.guards["hook_silent"] = true; break;
      case "AR_GUARD_ENV":         cfg.guards["env"] = true;         break;
      case "AR_GUARD_TRUST":       cfg.guards["trust"] = true;       break;
      case "AR_GUARD_SCOPE":       cfg.guards["scope"] = true;       break;
      case "AR_INLINE":    cfg.inline = true;    break;
      case "AR_NO_UPVALUES": cfg.noupvals = true; break;
      case "AR_UNROLL":    cfg.unroll = true;    break;
      case "AR_DEADCODE":  cfg.deadcode = Math.min(parseInt(arg)||1, 4); break;
      case "AR_SPIN":      cfg.spin = Math.min(parseInt(arg)||4, 32); break;
    }
  }
  return parentCfg ? _mergeAttr(parentCfg, cfg) : cfg;
}

// ── Guard code generators ─────────────────────────────────────────────────────

var _ISEXEC = [
  "  local _ar_isexec=(type(isexecutorclosure)=='function' and isexecutorclosure)",
  "    or(type(iscclosure)=='function' and function(f) return not iscclosure(f) end) or nil",
].join("\n");

function _gAntihook(silent) {
  var msg = silent
    ? "    -- AR_GUARD_HOOK_SILENT: hook detected"
    : "    error('[ar] hook detected',0)";
  return ["  do",_ISEXEC,"  if _ar_isexec then","    local _ok=true",
    "    for _,_f in ipairs({string.byte,string.char,tostring,pcall,error}) do",
    "      if _ar_isexec(_f) then _ok=false break end","    end",
    "    if not _ok then",msg,"    end","  end","  end"].join("\n");
}
function _gFakeenv() {
  var t=["game","workspace","Players","script","require","getfenv","setfenv"];
  var ls=["  do",
    "    local _mt={__index=function()error('',0)end,__call=function()error('',0)end,__newindex=function()error('',0)end}",
    "    local function _p() local t={} setmetatable(t,_mt) return t end"];
  t.forEach(function(n){ ls.push("    local "+n+"=_p()"); });
  ls.push("  end"); return ls.join("\n");
}
function _gTrust() {
  var id=_ri(1000,9999);
  return ["  do","    local _mt=math.type local _tm=table.move local _sf=string.format",
    "    local _ok=true","    if type(getfenv)=='function' then","      local _e=getfenv(0)",
    "      _ok=_ok and(_e.math and _e.math.type==_mt)",
    "        and(_e.table and _e.table.move==_tm)",
    "        and(_e.string and _e.string.format==_sf)","    end",
    "    if not _ok then error('[ar] trust "+id+"',0) end","  end"].join("\n");
}
function _gScope() {
  var id=_ri(1000,9999);
  return ["  do","    local _sb=string.byte local _sc=string.char local _tc=table.concat",
    "    local _ok=(_sb(_sc(65),1)==65) and(_tc({_sc(66),_sc(67)})=='BC')",
    "    if not _ok then error('[ar] scope "+id+"',0) end",
    "    if _sb~=string.byte or _sc~=string.char or _tc~=table.concat then",
    "      error('[ar] scope id "+id+"',0)","    end","  end"].join("\n");
}
function _gSpin(n) {
  n=Math.min(Math.max(n||4,1),32);
  var a="_s"+_ri(100,999),it="_i"+_ri(100,999);
  return ["  do","    local "+a+"="+_ri(1,255),
    "    for "+it+"=1,"+n+" do",
    "      "+a+"=bit32.bxor("+a+","+it+"*"+_ri(1,7)+")",
    "      "+a+"="+a+"%256","    end","    _="+a,"  end"].join("\n");
}
function _gEncKey(key) {
  var k=_ri(1,127), enc=[];
  for(var i=key.length-1;i>=0;i--) enc.push((key.charCodeAt(i)^k)&0xff);
  var id=_ri(1000,9999);
  return ["  do","    local _k="+k,"    local _t={"+enc.join(",")+"}",
    "    local _r={} for _i=#_t,1,-1 do _r[#_r+1]=string.char(bit32.bxor(_t[_i],_k)) end",
    "    local _s=table.concat(_r)","    if _s~=_s then error('[ar] ek "+id+"',0) end",
    "    _=_s","  end"].join("\n");
}

// ── Dead decoy functions ──────────────────────────────────────────────────────
var _dfShapes = [
  function(f,a,b,c,d){return"local function "+f+"("+a+","+b+")\n  local "+c+"=0\n  for "+d+"=1,#"+a+" do "+c+"="+c+"+string.byte("+a+","+d+") end\n  return string.char("+c+"%256).."+b+"\nend";},
  function(f,a,b,c,_){return"local function "+f+"("+a+","+b+")\n  local "+c+"=string.rep("+a+",math.max(1,math.floor(#"+b+"/3)))\n  return string.sub("+c+",1,#"+a+")\nend";},
  function(f,a,b,c,d){return"local function "+f+"("+a+","+b+")\n  local "+c+"={}\n  for "+d+"=1,#"+a+" do "+c+"["+d+"]=string.byte("+a+","+d+") end\n  return table.concat("+c+").."+b+"\nend";},
  function(f,a,b,c,d){return"local function "+f+"("+a+","+b+")\n  local "+c+"=0\n  for "+d+"=1,#"+a+" do "+c+"=bit32.bxor("+c+",string.byte("+a+","+d+")) end\n  return string.char("+c+")..string.sub("+b+",1,1)\nend";},
];
function _deadfuncs(n) {
  n=Math.min(Math.max(n||1,1),4);
  var out=[];
  for(var i=0;i<n;i++){
    _dfC++;
    var f="_df"+_dfC,a="_a"+_dfC,b="_b"+_dfC,c="_c"+_dfC,d="_d"+_dfC;
    out.push(_dfShapes[i%_dfShapes.length](f,a,b,c,d));
  }
  return out.join("\n");
}

// ── Emit guard block from config ──────────────────────────────────────────────
function _emitGuards(cfg) {
  var lines = [];
  if (cfg.vm === "none")  lines.push("-- @AR_VM:none");
  if (cfg.vm === "light") lines.push("-- @AR_VM:light");
  if (cfg.vm === "heavy") lines.push("-- @AR_VM:heavy");
  if (cfg.noupvals)       lines.push("-- @AR_NO_UPVALUES");
  if (cfg.unroll)         lines.push("-- @AR_UNROLL");
  if (cfg.encrypt)        lines.push("-- @AR_ENCRYPT");
  if (!cfg.errorHandling) lines.push("-- @AR_NO_ERROR_HANDLING");
  if (cfg.deadcode > 0)   lines.push(_deadfuncs(cfg.deadcode));
  // guards — injected as first statements of the function body
  var guards = [];
  if (cfg.guards["hook"])        guards.push(_gAntihook(false));
  else if (cfg.guards["hook_silent"]) guards.push(_gAntihook(true));
  if (cfg.guards["env"])   guards.push(_gFakeenv());
  if (cfg.guards["trust"]) guards.push(_gTrust());
  if (cfg.guards["scope"]) guards.push(_gScope());
  if (cfg.spin > 0)        guards.push(_gSpin(cfg.spin));
  if (cfg.encKey)          guards.push(_gEncKey(cfg.encKey));
  return { hints: lines.join("\n"), guards: guards.join("\n") };
}

// ═══════════════════════════════════════════════════════════════════════════
//  ATTRIBUTE PASS
//  Implements Luraph's attribute semantics:
//  - AR_ATTRIBUTES must be FIRST statement of function body
//  - Attributes are inherited by child functions (scope-stack)
//  - AR_ATTRIBUTES call is stripped from output
//  - Attribute tokens (AR_SECURE, VM, PRESET etc.) inside AR_ATTRIBUTES()
//    are stripped; they never appear in final output
// ═══════════════════════════════════════════════════════════════════════════

var AttributePass = {
  apply: function(src) {
    // We do a single linear scan. Whenever we find a function header,
    // we push a scope. The first real statement in the body is checked
    // for AR_ATTRIBUTES. If found, we parse it, record the cfg, strip
    // the call, and inject guard code. We also handle the outer scope.

    // State: scope stack of cfgs (for inheritance)
    var scopeStack = []; // each entry: cfg
    var out = [], cursor = 0;

    // Check if the outer scope has AR_ATTRIBUTES
    // (after an optional `if not AR_OBFUSCATED then...end` block)
    var outerAttr = _findOuterAttr(src);
    if (outerAttr) {
      // emit everything before the AR_ATTRIBUTES call
      out.push(src.slice(cursor, outerAttr.start));
      var rootCfg = _parseAttrs(outerAttr.raw, null);
      var em = _emitGuards(rootCfg);
      if (em.hints) out.push(em.hints + "\n");
      if (em.guards) out.push(em.guards + "\n");
      // skip the AR_ATTRIBUTES(...) call in source
      cursor = outerAttr.end;
      scopeStack.push(rootCfg);
    } else {
      scopeStack.push(_cloneAttr(_ATTR_DEFAULTS));
    }

    // Now scan for function declarations
    var i = cursor;
    var len = src.length;

    while (i < len) {
      var c = src[i];

      // skip strings
      if (c === '"' || c === "'" || (c === "[" && (src[i+1] === "[" || src[i+1] === "="))) {
        i = _skipString(src, i); continue;
      }
      // skip comments
      if (c === "-" && src[i+1] === "-") { i = _skipComment(src, i); continue; }

      // look for `function` keyword
      var kw = src.slice(i).match(/^function\b/);
      if (!kw) { i++; continue; }

      // find the opening paren for the parameter list
      var parenOpen = src.indexOf("(", i + 8);
      if (parenOpen < 0) { i++; continue; }
      // skip forward through the params
      var parenClose = _findCloseParen(src, parenOpen);
      // skip whitespace after params
      var bodyStart = parenClose;
      while (bodyStart < len && /\s/.test(src[bodyStart])) bodyStart++;

      // current parent scope config
      var parentCfg = scopeStack[scopeStack.length - 1];
      // inherited config for this function (may be overridden)
      var thisCfg = _cloneAttr(parentCfg);

      // Check if the first statement in the body is AR_ATTRIBUTES(...)
      var attrMatch = _findFirstAttr(src, bodyStart);
      var attrEnd = bodyStart;

      if (attrMatch && attrMatch.pos === bodyStart) {
        // Parse and override with this function's explicit attrs
        thisCfg = _parseAttrs(attrMatch.raw, parentCfg);
        attrEnd = attrMatch.end;
      }
      // else thisCfg inherits from parent

      // Emit source up to and including the function header + open paren
      out.push(src.slice(cursor, parenClose));
      cursor = parenClose;

      // If there was an AR_ATTRIBUTES call, skip it and inject guards
      if (attrMatch && attrMatch.pos === bodyStart) {
        // emit the whitespace between params and body start
        out.push(src.slice(cursor, bodyStart));
        // skip the AR_ATTRIBUTES call
        cursor = attrEnd;
        // inject guard code
        var em2 = _emitGuards(thisCfg);
        if (em2.hints) out.push("\n" + em2.hints);
        if (em2.guards) out.push("\n" + em2.guards);
      }
      // If inherited (no explicit AR_ATTRIBUTES), just inject guards silently
      else if (_hasAnyGuard(thisCfg)) {
        out.push(src.slice(cursor, bodyStart));
        cursor = bodyStart;
        var em3 = _emitGuards(thisCfg);
        // only inject hints, no guards unless parent was explicit
        if (em3.hints) out.push("\n" + em3.hints);
        // Don't inject guard code for implicit inheritance — that would
        // duplicate guards on every nested function. Only inject on explicit.
      }

      // Push this function's config as the new scope
      scopeStack.push(thisCfg);

      // We now need to find the matching `end` and pop the scope then.
      // We do this by inserting a sentinel approach: scan for the end.
      // For simplicity, we find the end and insert a scope-pop marker.
      // But since we're doing linear scan we just move i forward.
      i = parenClose;
      // We track scope by counting function/end pairs from here.
      // The _findEnd function does that for us — but we need to continue
      // scanning inside the body for nested functions.
      // Solution: just continue scanning; when we hit the matching `end`
      // at depth 0 we pop the scope.

      // Track depth to know when to pop
      (function trackScope(startPos) {
        var depth = 1, pos = startPos;
        while (pos < len && depth > 0) {
          var ch = src[pos];
          if (ch === "-" && src[pos+1] === "-") { pos = _skipComment(src, pos); continue; }
          if (ch === '"' || ch === "'" || (ch === "[" && (src[pos+1] === "[" || src[pos+1] === "="))) {
            pos = _skipString(src, pos); continue;
          }
          var km = src.slice(pos).match(/^([a-z]+)\b/);
          if (km) {
            var k = km[1];
            if (k==="function"||k==="do"||k==="if"||k==="for"||k==="while"||k==="repeat") depth++;
            else if (k==="end") { depth--; if (depth===0) { scopeStack.pop(); } }
            else if (k==="until") depth--;
            pos += Math.max(1,k.length);
          } else pos++;
        }
      })(parenClose);

      continue;
    }

    out.push(src.slice(cursor));
    return out.join("");
  }
};

// Find AR_ATTRIBUTES at the outer (file) scope.
// Allowed to be preceded by: `if not AR_OBFUSCATED then...end`
function _findOuterAttr(src) {
  // Skip leading whitespace and optional shim guard
  var i = 0, len = src.length;
  while (i < len && /\s/.test(src[i])) i++;
  // optional shim guard
  var shimM = src.slice(i).match(/^if\s+not\s+AR_OBFUSCATED\s+then/);
  if (shimM) {
    // skip to the matching end
    var afterIf = i + shimM[0].length;
    var endPos = _findEnd(src, afterIf);
    i = endPos;
    while (i < len && /\s/.test(src[i])) i++;
  }
  // Now check for AR_ATTRIBUTES(
  var attrM = src.slice(i).match(/^AR_ATTRIBUTES\s*\(/);
  if (!attrM) return null;
  var parenStart = i + attrM[0].length - 1;
  var parenEnd = _findCloseParen(src, parenStart);
  var raw = src.slice(parenStart + 1, parenEnd - 1);
  // skip trailing semicolons/newlines
  var end = parenEnd;
  while (end < len && /[\s;]/.test(src[end])) end++;
  return { start: i, end: end, raw: raw };
}

// Find AR_ATTRIBUTES as the first real statement at bodyStart.
// Returns null if the first non-whitespace token is not AR_ATTRIBUTES.
function _findFirstAttr(src, bodyStart) {
  var i = bodyStart, len = src.length;
  while (i < len && /\s/.test(src[i])) i++;
  if (i >= len) return null;
  // skip comments
  while (i < len && src[i] === "-" && src[i+1] === "-") {
    i = _skipComment(src, i);
    while (i < len && /\s/.test(src[i])) i++;
  }
  var attrM = src.slice(i).match(/^AR_ATTRIBUTES\s*\(/);
  if (!attrM) return null;
  var parenStart = i + attrM[0].length - 1;
  var parenEnd = _findCloseParen(src, parenStart);
  var raw = src.slice(parenStart + 1, parenEnd - 1);
  var end = parenEnd;
  while (end < len && /[\s;]/.test(src[end])) end++;
  return { pos: i, end: end, raw: raw };
}

function _hasAnyGuard(cfg) {
  return cfg.vm || Object.keys(cfg.guards).length || cfg.encrypt ||
    cfg.inline || cfg.noupvals || cfg.unroll || cfg.deadcode || cfg.spin;
}

// ═══════════════════════════════════════════════════════════════════════════
//  MACRO GENERATORS (all AR_ macros)
// ═══════════════════════════════════════════════════════════════════════════

function _antihook(msg, silent) {
  var errLine = silent
    ? "    -- AR_ANTIHOOK_SILENT"
    : "    error("+(msg?'"'+msg.replace(/"/g,'\\"')+'"':'"[ar] hooked function detected"')+",0)";
  return ["do",_ISEXEC,"if _ar_isexec then",
    "  local _ok=true",
    "  for _,_f in ipairs({string.byte,string.char,tostring,pcall,error}) do",
    "    if _ar_isexec(_f) then _ok=false break end","  end",
    "  if not _ok then",errLine,"  end","end","end"].join("\n");
}
function _antidump() {
  var noise=[]; for(var i=0;i<_ri(6,12);i++) noise.push(_charCall(_ri(33,126)));
  var da=_ri(100,9999),db=_ri(2,15);
  var tc="table.concat", tcP=[];
  for(var i2=0;i2<tc.length;i2++){var d=_ri(1,20);tcP.push("string.char("+(tc.charCodeAt(i2)+d)+" - "+d+")");}
  return ["do",
    "  local _sc="+_strAsCC("string"),
    "  local _tb="+_strAsCC("table"),
    "  local _noise=table.concat({"+noise.join(",")+"})",
    "  local _dead=math.floor(math.random()*0+"+da+"*"+db+"*0)",
    "  local _tc2=table.concat({"+tcP.join(",")+"})",
    "  local _ok=(_sc~=nil) and (_tb~=nil)",
    "  if not _ok then error("+_strAsCC("[ar] anti-dump failed")+",0) end",
    "  _=_noise _=_dead _=_tc2","end"].join("\n");
}
function _fakeenv() {
  var t=["game","workspace","Players","script","require","getfenv","setfenv"];
  var ls=["do",
    "  local _mt={__index=function()error('',0)end,__call=function()error('',0)end,__newindex=function()error('',0)end}",
    "  local function _p() local t={} setmetatable(t,_mt) return t end"];
  t.forEach(function(n){ ls.push("  local "+n+"=_p() --ar:shadow"); });
  ls.push("end"); return ls.join("\n");
}
function _trustcheck() {
  var id=_ri(1000,9999);
  return ["do","  local _mt=math.type local _tm=table.move local _sf=string.format",
    "  local _ok=true","  if type(getfenv)=='function' then","    local _e=getfenv(0)",
    "    _ok=_ok and(_e.math and _e.math.type==_mt)",
    "      and(_e.table and _e.table.move==_tm)",
    "      and(_e.string and _e.string.format==_sf)","  end",
    "  if not _ok then error('[ar] trust "+id+"',0) end","end"].join("\n");
}
function _hashcheck() {
  var s="AR_HCS_"+_ri(10000,99999), exp=_xorHash(s), id=_ri(1000,9999);
  return ["do","  local _s="+_strAsCC(s),"  local _h=0",
    "  for _i=1,#_s do _h=bit32.bxor(_h,string.byte(_s,_i)) end",
    "  if _h~="+exp+" then error('[ar] hash "+id+"',0) end","end"].join("\n");
}
function _deadblock() {
  var a=_ri(1,999),b=_ri(1000,9999),ds=_strAsCC("dead_"+_ri(100,999));
  return ["do","  if math.huge<"+a+" and math.huge<"+b+" then",
    "    local _s="+ds,"    local _t={}",
    "    for _i=1,#_s do _t[_i]=string.byte(_s,_i) end",
    "    error(table.concat(_t),0)","  end","end"].join("\n");
}
function _bogospin(n) {
  n=Math.min(Math.max(n||4,1),32);
  var a="_s"+_ri(100,999),it="_i"+_ri(100,999);
  return ["do","  local "+a+"="+_ri(1,255),
    "  for "+it+"=1,"+n+" do",
    "    "+a+"=bit32.bxor("+a+","+it+"*"+_ri(1,7)+")",
    "    "+a+"="+a+"%256","  end","  _="+a,"end"].join("\n");
}
function _strblend(s) {
  if (s.length<=3) return '"'+s+'"';
  var pieces=[],cursor=0,slices=Math.min(4,Math.max(2,Math.floor(s.length/4)));
  for(var i=0;i<slices-1;i++){
    var rem=s.length-cursor,take=Math.max(1,Math.floor(rem*2/(slices-i)));
    take=Math.min(take,rem-(slices-i-1));
    pieces.push('"'+s.slice(cursor,cursor+take)+'"');
    cursor+=take;
  }
  pieces.push('"'+s.slice(cursor)+'"');
  return pieces.join(" .. ");
}
function _watermark(tag) {
  tag=tag||("AR_WM_"+_ri(10000,99999));
  var key=_ri(1,127),enc=[];
  for(var i=tag.length-1;i>=0;i--) enc.push((tag.charCodeAt(i)^key)&0xff);
  var id=_ri(1000,9999);
  return ["do","  local _k="+key,"  local _t={"+enc.join(",")+"}","  local _r={}",
    "  for _i=#_t,1,-1 do _r[#_r+1]=string.char(bit32.bxor(_t[_i],_k)) end",
    "  local _s=table.concat(_r)","  if _s~=_s then error('[ar] wm "+id+"',0) end",
    "  _=_s","end"].join("\n");
}
function _scopelock() {
  var id=_ri(1000,9999);
  return ["do","  local _sb=string.byte local _sc=string.char local _tc=table.concat",
    "  local _ok=(_sb(_sc(65),1)==65) and(_tc({_sc(66),_sc(67)})=='BC')",
    "  if not _ok then error('[ar] scope "+id+"',0) end",
    "  if _sb~=string.byte or _sc~=string.char or _tc~=table.concat then",
    "    error('[ar] scope id "+id+"',0)","  end","end"].join("\n");
}

// Anti-envlogger probes
var _EL_PROBES = [
  ["local lp=game:GetService('Players').LocalPlayer","local char=lp.Character or lp.CharacterAdded:Wait()","local root=char:WaitForChild('HumanoidRootPart')","local hum=char:WaitForChild('Humanoid')","local rs=game:GetService('RunService')","local lp2=root.Position local el=0 local mm=0","repeat rs.Heartbeat:Wait()","  local cur=root.Position local delta=cur-lp2 local md=hum.MoveDirection","  if md.Magnitude>0.1 and delta.Magnitude>0.01 then","    if Vector3.new(md.X,0,md.Z).Unit:Dot(Vector3.new(delta.X,0,delta.Z).Unit)<0.5 then mm+=1 end","  end","  lp2=cur el+=1","until el>60","if mm>10 then error('[ar] env',0) end"],
  ["local lp=game:GetService('Players').LocalPlayer","local rs=game:GetService('RunService')","local s={} local el=0","repeat rs.Heartbeat:Wait()","  table.insert(s,lp:GetNetworkPing()*1000) el+=1","until el>60","if #s==0 then error('[ar] env',0) end","local mn=math.huge local mx=-math.huge","for _,v in ipairs(s) do if v<0 or v>10000 then error('[ar] env',0) end if v<mn then mn=v end if v>mx then mx=v end end","if mn<=0 or mx<=0 then error('[ar] env',0) end"],
  ["local lp=game:GetService('Players').LocalPlayer","local char=lp.Character or lp.CharacterAdded:Wait()","local hum=char:WaitForChild('Humanoid')","if hum.MaxHealth<=0 or type(hum.MaxHealth)~='number' then error('[ar] env',0) end","hum.Health=hum.MaxHealth task.wait(0.1)","if hum.Health~=hum.MaxHealth then error('[ar] env',0) end"],
  ["local vp=workspace.CurrentCamera.ViewportSize","if vp.X<=0 or vp.Y<=0 or vp.X<100 or vp.Y<100 then error('[ar] env',0) end","local uis=game:GetService('UserInputService')","if not uis.KeyboardEnabled and not uis.TouchEnabled and not uis.GamepadEnabled then error('[ar] env',0) end"],
  ["local cam=workspace.CurrentCamera","if typeof(cam.CFrame)~='CFrame' then error('[ar] env',0) end","if cam.CFrame.Position==Vector3.new(0,0,0) then error('[ar] env',0) end","if cam.FieldOfView<=0 or cam.FieldOfView>120 then error('[ar] env',0) end"],
];
function _antiEnvLogger() {
  var count=Math.min(_EL_PROBES.length,_ri(3,6));
  var idx=_EL_PROBES.map(function(_,i){return i;});
  for(var i=idx.length-1;i>0;i--){var j=_ri(0,i);var t=idx[i];idx[i]=idx[j];idx[j]=t;}
  var lines=["do -- AR_ANTI_ENVLOGGER","  local function _el_err() error('[ar] env check failed',0) end"];
  for(var pi=0;pi<count;pi++){
    var probe=_EL_PROBES[idx[pi]],ov="_el_ok_"+pi;
    lines.push("  local "+ov+"=pcall(function()");
    for(var li=0;li<probe.length;li++) lines.push("    "+probe[li]);
    lines.push("  end)","  _="+ov);
  }
  lines.push("end"); return lines.join("\n");
}

// ═══════════════════════════════════════════════════════════════════════════
//  MACRO PASS  — regex-based substitution of all AR_ macros
// ═══════════════════════════════════════════════════════════════════════════

var MacroPass = {
  apply: function(src) {

    // 0. Attribute pass first (structural, regex can't do it)
    src = AttributePass.apply(src);

    // 1. AR_OBFUSCATED branch folding
    var changed=true,guard=0;
    while(changed&&guard++<50){
      changed=false;
      var r;
      r=src.match(/if\s+not\s+AR_OBFUSCATED\s+then([\s\S]*?)else([\s\S]*?)end\b/);
      if(r){src=src.replace(r[0],r[2]);changed=true;continue;}
      r=src.match(/if\s+not\s+AR_OBFUSCATED\s+then([\s\S]*?)end\b/);
      if(r){src=src.replace(r[0],"");changed=true;continue;}
      r=src.match(/if\s+AR_OBFUSCATED\s+then([\s\S]*?)else([\s\S]*?)end\b/);
      if(r){src=src.replace(r[0],r[1]);changed=true;continue;}
      r=src.match(/if\s+AR_OBFUSCATED\s+then([\s\S]*?)end\b/);
      if(r){src=src.replace(r[0],r[1]);changed=true;continue;}
    }

    // 2. AR_LINE
    src=src.replace(/AR_LINE(?!\s*\()/g,function(m,offset){
      var n=1; for(var i=0;i<Math.min(offset,src.length);i++) if(src[i]==="\n")n++;
      return String(n);
    });

    // 3. AR_OBFUSCATED → true
    src=src.replace(/\bAR_OBFUSCATED\b/g,"true");

    // 4. AR_ENCSTR
    src=src.replace(/AR_ENCSTR\s*\(\s*(['"])(.*?)\1\s*\)/g,function(_,q,b){return q+b+q;});

    // 5. AR_ENCNUM
    src=src.replace(/AR_ENCNUM\s*\(\s*([\d.]+)\s*\)/g,"$1");

    // 6. AR_OPAQUE
    src=src.replace(/AR_OPAQUE\s*\(([^)]*)\)/g,"($1)");

    // 7. AR_CRASH
    src=src.replace(/AR_CRASH\s*\(\s*\)/g,'error("e",0)');

    // 8. AR_DEADBLOCK
    src=src.replace(/AR_DEADBLOCK\s*\(\s*\)/g,function(){return _deadblock();});

    // 9. AR_BOGOSPIN
    src=src.replace(/AR_BOGOSPIN\s*\(\s*(\d*)\s*\)/g,function(_,n){return _bogospin(parseInt(n)||4);});

    // 10/11. AR_ANTIHOOK / AR_ANTIHOOK_SILENT
    src=src.replace(/AR_ANTIHOOK\s*\(\s*(['"])(.*?)\1\s*\)/g,function(_,__,m){return _antihook(m,false);});
    src=src.replace(/AR_ANTIHOOK\s*\(\s*\)/g,function(){return _antihook(null,false);});
    src=src.replace(/AR_ANTIHOOK_SILENT\s*\(\s*\)/g,function(){return _antihook(null,true);});

    // 12. AR_FAKEENV
    src=src.replace(/AR_FAKEENV\s*\(\s*\)/g,function(){return _fakeenv();});

    // 13. AR_TRUSTCHECK
    src=src.replace(/AR_TRUSTCHECK\s*\(\s*\)/g,function(){return _trustcheck();});

    // 14. AR_ANTIDUMP
    src=src.replace(/AR_ANTIDUMP\s*\(\s*\)/g,function(){return _antidump();});

    // 15. AR_HASHCHECK
    src=src.replace(/AR_HASHCHECK\s*\(\s*\)/g,function(){return _hashcheck();});

    // 16. AR_DEADFUNC
    src=src.replace(/AR_DEADFUNC\s*\(\s*(\d*)\s*\)/g,function(_,n){return _deadfuncs(parseInt(n)||1);});

    // 17. AR_STRBLEND
    src=src.replace(/AR_STRBLEND\s*\(\s*(['"])(.*?)\1\s*\)/g,function(_,__,b){
      return /^[\x20-\x7e]*$/.test(b)?_strblend(b):'"'+b+'"';
    });

    // 18. AR_WATERMARK
    src=src.replace(/AR_WATERMARK\s*\(\s*(['"])(.*?)\1\s*\)/g,function(_,__,t){return _watermark(t);});
    src=src.replace(/AR_WATERMARK\s*\(\s*\)/g,function(){return _watermark(null);});

    // 19. AR_SCOPELOCK
    src=src.replace(/AR_SCOPELOCK\s*\(\s*\)/g,function(){return _scopelock();});

    // 20. AR_ANTI_ENVLOGGER
    src=src.replace(/AR_ANTI_ENVLOGGER\s*\(\s*\)/g,function(){return _antiEnvLogger();});

    // 21. Strip no-op SDK shim definitions (from ar-sdk.lua loaded at dev time)
    // These are global assignments like `AR_CRASH = function() end`
    src=src.replace(/^AR_[A-Z_]+\s*=\s*function[^e]*end\s*$/gm,"");
    src=src.replace(/^AR_[A-Z_]+\s*=\s*nil\s*$/gm,"");
    src=src.replace(/^AR_OBFUSCATED\s*=\s*false\s*$/gm,"");
    src=src.replace(/^AR_LINE\s*=\s*\d+\s*$/gm,"");

    // 22. No-op hint markers — strip
    src=src.replace(/AR_NO_VIRTUALIZE\s*\(\s*\)/g,"");
    src=src.replace(/AR_VIRTUALIZE\s*\(\s*\)/g,"");
    src=src.replace(/AR_JIT_MAX\s*\(\s*\)/g,"");
    src=src.replace(/AR_VM_MAX\s*\(\s*\)/g,"");

    return src;
  }
};

// ── Public API ────────────────────────────────────────────────────────────────
var Compiler = {
  compile: function(src) {
    _dfC = 0; _nameC = 0; // reset counters per compilation
    return MacroPass.apply(src);
  },
  AttributePass: AttributePass,
  MacroPass: MacroPass,
};

(typeof self !== "undefined" ? self : this).Compiler = Compiler;
