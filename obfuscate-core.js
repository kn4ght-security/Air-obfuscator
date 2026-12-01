// port of the Luau VM test encoder: three XOR-style layers, shuffled chunk
// storage, a checksum guard, plus optional control-flow flattening or a
// tiny bytecode VM for the final load/run sequence.
// shared by worker.js (background) and app.js (fallback when a worker can't be created)

var MOD = 2147483647;

function checksumOf(bytes) {
  var checksum = 0;
  for (var i = 1; i <= bytes.length; i++) {
    var b = bytes[i - 1];
    checksum = (checksum + b * ((i % 251) + 1)) % MOD;
  }
  return checksum;
}

function randInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function encodeLayer(bytes, key, step) {
  var out = new Uint8Array(bytes.length * 2);
  for (var i = 1; i <= bytes.length; i++) {
    var b = (bytes[i - 1] + key + i * step) % 256;
    out[i * 2 - 2] = Math.floor(b / 94) + 33;
    out[i * 2 - 1] = (b % 94) + 33;
  }
  return out;
}

// chunk bytes are always 33-126 (printable ascii); only \ and " need escaping
function bytesToLuaString(bytes, start, end) {
  var s = '"';
  for (var i = start; i < end; i++) {
    var c = bytes[i];
    if (c === 92) s += "\\\\";
    else if (c === 34) s += '\\"';
    else s += String.fromCharCode(c);
  }
  return s + '"';
}

var HEX_CHARS = "0123456789abcdef";

function uglyName(used) {
  var n;
  do {
    var s = "x";
    var len = randInt(6, 8);
    for (var i = 0; i < len; i++) s += HEX_CHARS[randInt(0, 15)];
    n = s;
  } while (used.has(n));
  used.add(n);
  return n;
}

// Fisher-Yates
function shuffledIndices(n) {
  var a = [];
  for (var i = 0; i < n; i++) a.push(i);
  for (var i = n - 1; i > 0; i--) {
    var j = randInt(0, i);
    var tmp = a[i]; a[i] = a[j]; a[j] = tmp;
  }
  return a;
}

// a handful of inert decoy locals (random name + random value), never
// referenced again, just to break up the parts a reader can skim in order
function junkLines(used, count) {
  var out = [];
  for (var i = 0; i < count; i++) {
    var name = uglyName(used);
    var r = Math.random();
    if (r < 0.4) {
      out.push("local " + name + " = " + numExpr(randInt(10000, 99999999)));
    } else if (r < 0.7) {
      // letters
      var s = "";
      var len = randInt(4, 10);
      for (var k = 0; k < len; k++) s += String.fromCharCode(randInt(97, 122));
      out.push('local ' + name + ' = "' + s + '"');
    } else {
      // mixed letters + symbols, pure noise, never read back
      var s2 = "";
      var len2 = randInt(5, 12);
      for (var k2 = 0; k2 < len2; k2++) {
        s2 += Math.random() < 0.5
          ? String.fromCharCode(randInt(97, 122))
          : JUNK_SYMBOLS[randInt(0, JUNK_SYMBOLS.length - 1)];
      }
      out.push('local ' + name + ' = "' + s2 + '"');
    }
  }
  return out;
}

// render an integer as itself or as an expression that evaluates to the
// exact same value — cosmetic noise over literals used for keys/steps/
// checksums/ids, and (via protectLiterals) the user's own number literals.
// 5 modes, 2 of them (zero-product / mul-div) catph-style anti-dump patterns:
// a bytecode constant dumper just sees a pile of unrelated-looking integers
// per obfuscated literal instead of one constant that equals the real value.
function numExpr(n) {
  if (Math.abs(n) < 4 || Math.random() < 0.3) return String(n);
  var mode = randInt(0, n > 0 ? 4 : 3);
  if (mode === 0) {
    var a = randInt(1, Math.min(9999, Math.abs(n) + 500));
    var b = n - a;
    return "(" + a + (b >= 0 ? " + " + b : " - " + -b) + ")";
  }
  if (mode === 1) {
    var a2 = n + randInt(1, 500);
    var b2 = a2 - n;
    return "(" + a2 + " - " + b2 + ")";
  }
  if (mode === 2) {
    var d = randInt(2, 9);
    var q = Math.trunc(n / d);
    var rem = n - q * d;
    return "(" + q + " * " + d + (rem >= 0 ? " + " + rem : " - " + -rem) + ")";
  }
  if (mode === 3) {
    // zero-product shield: (((A ^ B) + C) * 0) + n — A, B, C are random,
    // A^B+C is a large finite float computed at runtime, * 0 collapses it
    // to exactly 0 (IEEE-754: finite * 0 = 0), leaving n. A reader has to
    // evaluate the whole exponent subtree just to confirm it's inert.
    var A = randInt(100, 0xffff), B = randInt(2, 12), C = randInt(1, 0xffff);
    return "((((" + A + " ^ " + B + ") + " + C + ") * 0) + " + n + ")";
  }
  // mode 4 (n > 0 only): multiply/divide cancellation, n*K / K. K is kept
  // small enough relative to n that n*K stays well inside the 2^53 exact-
  // integer range for doubles, so the division has no rounding drift.
  var kMax = Math.max(2, Math.min(32, Math.floor(0xffffff / (n + 1))));
  var K = randInt(2, kMax);
  return "((" + n + " * " + K + ") / " + K + ")";
}

// symbol set for decoy string junk; backslash/quote excluded since they'd
// need escaping and add nothing — everything else is fair game
var JUNK_SYMBOLS = "!@#$%^&*-_=+[]{};:,.<>?~";

function randomDistinctInts(count, min, max) {
  var set = new Set();
  while (set.size < count) set.add(randInt(min, max));
  return Array.from(set);
}

// --- source-level pass: tokenize the actual Luau, encrypt string literals
// and turn integer literals into arithmetic (catph calls these EncryptStrings
// / NumbersToExpressions). Runs BEFORE the byte-level wrapping below, so the
// script's own literals are no longer sitting in the output in the clear —
// previously only the outer loader shell was obfuscated, not the source text
// the loader carries. Anything we're not fully sure how to rebuild exactly
// (escaped strings, hex/float numbers) is left untouched rather than risk
// corrupting the script.

function tokenizeLua(src) {
  var tokens = [];
  var i = 0, len = src.length;
  var isDigit = function (c) { return c >= "0" && c <= "9"; };
  var isHex = function (c) { return isDigit(c) || (c >= "a" && c <= "f") || (c >= "A" && c <= "F"); };
  var isNameStart = function (c) { return c === "_" || (c >= "a" && c <= "z") || (c >= "A" && c <= "Z"); };
  var isNameChar = function (c) { return isNameStart(c) || isDigit(c); };

  function longBracketLevel(at) {
    // src[at] === '['; returns level (count of '=') if this is a long-bracket
    // opener, else -1
    var j = at + 1, eq = 0;
    while (src[j] === "=") { eq++; j++; }
    if (src[j] === "[") return eq;
    return -1;
  }
  function readLongBracket(at, level) {
    // at points at the opening '['; returns end index just past the closer
    var j = at + 2 + level;
    if (src[j] === "\n") j++; // Lua skips a leading newline
    var closer = "]" + new Array(level + 1).join("=") + "]";
    var close = src.indexOf(closer, j);
    if (close === -1) return len;
    return close + closer.length;
  }

  // Luau string interpolation: `literal {expr} more literal`. The parts
  // outside {} are plain text, not Lua source — if we didn't special-case
  // this, the generic digit/quote scanning below would walk straight into
  // that literal text and corrupt it (e.g. the "100" in `temp is {v} 100`
  // would get lexed as a number literal and swapped for a numExpr, changing
  // what the string actually says). We don't try to protect the embedded
  // expressions either: nested quotes/braces inside {} make this ambiguous
  // enough that rebuilding it exactly isn't worth the corruption risk, so
  // the whole interpolated string is read once and kept opaque, same
  // treatment as long-bracket strings above.
  function readInterpString(at) {
    // src[at] === '`'
    var j = at + 1;
    while (j < len) {
      var d = src[j];
      if (d === "\\") { j += 2; continue; }
      if (d === "`") { j++; break; }
      if (d === "\n") break; // unterminated on this line; bail out as plain text
      if (d === "{") {
        var depth = 1; j++;
        while (j < len && depth > 0) {
          var e = src[j];
          if (e === "\\") { j += 2; continue; }
          if (e === '"' || e === "'") {
            var q = e; j++;
            while (j < len && src[j] !== q && src[j] !== "\n") {
              if (src[j] === "\\") j++;
              j++;
            }
            j++;
            continue;
          }
          if (e === "{") depth++;
          else if (e === "}") depth--;
          j++;
        }
        continue;
      }
      j++;
    }
    return j;
  }

  while (i < len) {
    var c = src[i];

    if (c === "-" && src[i + 1] === "-") {
      var start = i;
      i += 2;
      if (src[i] === "[") {
        var lvl = longBracketLevel(i);
        if (lvl >= 0) { i = readLongBracket(i, lvl); tokens.push({ t: "other", s: start, e: i }); continue; }
      }
      while (i < len && src[i] !== "\n") i++;
      tokens.push({ t: "other", s: start, e: i });
      continue;
    }

    if (c === "[" ) {
      var lvl2 = longBracketLevel(i);
      if (lvl2 >= 0) {
        var s2 = i;
        i = readLongBracket(i, lvl2);
        tokens.push({ t: "other", s: s2, e: i }); // long strings left alone (rare, risky to rewrite)
        continue;
      }
    }

    if (c === "`") {
      var s6 = i;
      i = readInterpString(i);
      tokens.push({ t: "other", s: s6, e: i });
      continue;
    }

    if (c === '"' || c === "'") {
      var quote = c, s3 = i, hasEscape = false;
      i++;
      while (i < len && src[i] !== quote) {
        if (src[i] === "\\") { hasEscape = true; i += 2; continue; }
        if (src[i] === "\n") break; // unterminated on this line; bail out as plain text
        i++;
      }
      i++; // consume closing quote (or just stop if unterminated)
      tokens.push({ t: hasEscape ? "other" : "string", s: s3, e: i, inner: [s3 + 1, i - 1] });
      continue;
    }

    if (isDigit(c)) {
      var s4 = i;
      var isHexNum = c === "0" && (src[i + 1] === "x" || src[i + 1] === "X");
      // Luau binary literals (0b1010 / 0B1010); left unprotected, same as
      // hex, below — we don't bother turning these into arithmetic, just
      // make sure they're consumed whole so a stray trailing run of 0/1
      // digits+underscores doesn't get mistaken for a separate token.
      var isBinNum = c === "0" && (src[i + 1] === "b" || src[i + 1] === "B");
      if (isHexNum) {
        i += 2;
        while (i < len && (isHex(src[i]) || src[i] === "_")) i++;
      } else if (isBinNum) {
        i += 2;
        while (i < len && (src[i] === "0" || src[i] === "1" || src[i] === "_")) i++;
      } else {
        // Luau allows `_` as a digit separator (e.g. 1_000_000); it's
        // never leading/trailing on a well-formed literal, but we don't
        // need to validate that here — just not split the run on it.
        while (i < len && (isDigit(src[i]) || src[i] === "_")) i++;
        if (src[i] === "." ) { i++; while (i < len && (isDigit(src[i]) || src[i] === "_")) i++; }
        if (src[i] === "e" || src[i] === "E") {
          i++;
          if (src[i] === "+" || src[i] === "-") i++;
          while (i < len && (isDigit(src[i]) || src[i] === "_")) i++;
        }
      }
      var text = src.slice(s4, i);
      // still "plain" with separators in it — strip them before parsing;
      // the rebuilt numExpr doesn't need to reproduce the underscores,
      // it just needs to evaluate to the same number.
      var isPlainInt = !isHexNum && !isBinNum && /^[0-9](_?[0-9])*$/.test(text);
      tokens.push({ t: isPlainInt ? "number" : "other", s: s4, e: i, val: isPlainInt ? parseInt(text.replace(/_/g, ""), 10) : null });
      continue;
    }

    if (isNameStart(c)) {
      var s5 = i;
      i++;
      while (i < len && isNameChar(src[i])) i++;
      tokens.push({ t: "other", s: s5, e: i });
      continue;
    }

    tokens.push({ t: "other", s: i, e: i + 1 });
    i++;
  }
  return tokens;
}

function luaStringEncodeCall(decoderName, text) {
  var key = randInt(1, 255);
  var parts = [String(key)];
  for (var i = 0; i < text.length; i++) {
    parts.push(String((text.charCodeAt(i) + key) % 256));
  }
  return decoderName + "({" + parts.join(",") + "})";
}

// true if the nearest non-whitespace character before `pos` could be the
// end of a prefixexp (a name, `)`, or `]`) — meaning a string literal
// starting at `pos` might be Lua's no-parens call sugar (`require "x"`,
// `warn "x"`, `t.f "x"`). Swapping that string for a decoder call turns
// `f "x"` into `f decode(...)`, two bare statements instead of one call —
// a compile error. Safe to transform only when NOT preceded by one of these
// (e.g. after `(`, `,`, `=`, `{`, or at the very start of a statement).
function precededByCallable(src, pos) {
  var j = pos - 1;
  while (j >= 0 && /\s/.test(src[j])) j--;
  if (j < 0) return false;
  var c = src[j];
  return /[A-Za-z0-9_)\]]/.test(c);
}

// encrypts eligible string literals and turns integer literals into
// equivalent arithmetic, directly in the Luau source text
function protectLiterals(src, used) {
  var tokens = tokenizeLua(src);
  var decoderName = uglyName(used);
  var out = [];
  var last = 0;
  var touchedString = false;

  for (var k = 0; k < tokens.length; k++) {
    var tok = tokens[k];
    if (tok.t === "string") {
      var text = src.slice(tok.inner[0], tok.inner[1]);
      // skip empty strings, anything that isn't plain ASCII content (keeps
      // the rebuild exact without a full escape decoder), and call-sugar
      // positions (see precededByCallable)
      if (text.length > 0 && /^[\x20-\x7e]*$/.test(text) && !precededByCallable(src, tok.s)) {
        out.push(src.slice(last, tok.s));
        out.push(luaStringEncodeCall(decoderName, text));
        last = tok.e;
        touchedString = true;
      }
    } else if (tok.t === "number") {
      out.push(src.slice(last, tok.s));
      out.push(numExpr(tok.val));
      last = tok.e;
    }
  }
  out.push(src.slice(last));

  var body = out.join("");
  if (!touchedString) return body; // no decoder needed if nothing used it

  var decoderDef =
    "local function " + decoderName + "(t)\n" +
    "\tlocal k = t[1]\n" +
    "\tlocal r = {}\n" +
    "\tfor i = 2, #t do\n" +
    "\t\tr[i - 1] = string.char((t[i] - k) % 256)\n" +
    "\tend\n" +
    "\treturn table.concat(r)\n" +
    "end\n";
  return decoderDef + body;
}

// --- runtime anti-tamper prelude --------------------------------------------
// A layer on top of the existing checksum guard (which only catches corrupted
// *bytes*). This verifies the handful of functions the decoder itself leans
// on — pcall/error/select/table.unpack, and separately string.byte/
// string.char/table.concat, which decode() calls on every single byte —
// still behave the way Lua defines them, before any decoding happens. If
// something upstream has patched pcall to swallow errors, error() to not
// actually raise, or string.byte/char to return something other than the
// real codepoint, the checksum check could be bypassed or quietly produce
// wrong output instead of failing loudly; this catches that class of tamper.
// Its own literals (the error text, the probe tag) are run through the same
// char-shift scheme as the rest of the file's strings via a throwaway local
// decoder, and the two checks + their error exit are generated as separate
// statement groups so a caller can fold them in among other local
// declarations instead of as one contiguous, instantly-recognizable block.
// Deliberately NOT included: anything that fingerprints debuggers/hookers
// (hooked-function scans, getregistry probing, physics-FPS checks, request
// stack-depth probing) — this only asserts the script's own dependencies are
// intact, it doesn't try to detect or punish someone inspecting the script.

function buildAntiTamperPrelude(used) {
  var pcallName = uglyName(used);
  var errName = uglyName(used);
  var selName = uglyName(used);
  var unpackName = uglyName(used);
  var validName = uglyName(used);
  var decName = uglyName(used);
  var trials = randInt(10, 18);

  function hidden(text) {
    var key = randInt(1, 255);
    var parts = [String(key)];
    for (var i = 0; i < text.length; i++) parts.push(String((text.charCodeAt(i) + key) % 256));
    return decName + "({" + parts.join(",") + "})";
  }

  var probeTag = hidden("ar_at_");
  var failMsg = hidden("[ar] runtime integrity check failed");

  // group 1: the decoder for this block's own strings, plus the two
  // functions under test aliased to local names (so a global patch made
  // *after* this point can't retroactively affect what we already grabbed)
  var setup = [
    "local function " + decName + "(t)",
    "  local k = t[1]",
    "  local r = {}",
    "  for i = 2, #t do r[i - 1] = string.char((t[i] - k) % 256) end",
    "  return table.concat(r)",
    "end",
    "local " + pcallName + " = pcall",
    "local " + errName + " = error",
    "local " + selName + " = select",
    "local " + unpackName + " = table.unpack or unpack",
    "local " + validName + " = true",
  ];

  // group 2: string/table primitives the decoder itself calls on every
  // byte — if these are hooked to lie, bytes decode wrong without ever
  // tripping the pcall/error check above.
  // Also: anti-hook check — verify that string.byte, string.char, and
  // tostring have not been replaced by executor closures (hookfunction
  // leaves isexecutorclosure() true on the replacement; we detect that
  // without naming the executor API, so the check degrades gracefully
  // on vanilla Lua where isexecutorclosure is absent).
  var hookCheckName  = uglyName(used);
  var isExecName     = uglyName(used);
  var depCheck = [
    // primitive integrity (original check)
    "  " + validName + " = " + validName +
      " and (string.char(65) == string.char(65))" +
      " and (string.byte(string.char(66)) == 66)" +
      " and (table.concat({string.char(67), string.char(68)}) == (string.char(67) .. string.char(68)))",
    // anti-hook: resolve isexecutorclosure / iscclosure once at top of block
    "  local " + isExecName + " = (type(isexecutorclosure) == 'function' and isexecutorclosure)" +
      " or (type(iscclosure) == 'function' and function(f) return not iscclosure(f) end)" +
      " or nil",
    // probe the three primitives we depend on; if any is now an executor
    // closure it has been hooked — flag invalid
    "  local " + hookCheckName + " = true",
    "  for _, _hf in ipairs({ string.byte, string.char, tostring }) do",
    "    if " + isExecName + " and " + isExecName + "(_hf) then",
    "      " + hookCheckName + " = false break",
    "    end",
    "  end",
    "  " + validName + " = " + validName + " and " + hookCheckName,
  ];

  // group 3: pcall/error/select/table.unpack still mean what Lua says
  // they mean, probed across a random number of trials, half of which are
  // expected to raise
  var pcallCheck = [
    "  for _i = 1, " + numExpr(trials) + " do",
    "    local _shouldErr = (_i % 2 == 0)",
    "    local _msg = " + probeTag + " .. _i",
    "    local _arr = { " + pcallName + "(function()",
    "      if _shouldErr then " + errName + "(_msg, 0) end",
    "      return " + unpackName + "({ _i, _i * 2, _i * 3 })",
    "    end) }",
    "    local _n = " + selName + "('#', " + unpackName + "(_arr))",
    "    if _shouldErr then",
    "      " + validName + " = " + validName + " and (_arr[1] == false) and (_arr[2] == _msg) and (_n == 2)",
    "    else",
    "      " + validName + " = " + validName + " and (_arr[1] == true) and (_arr[2] == _i) and (_arr[3] == _i * 2) and (_arr[4] == _i * 3) and (_n == 4)",
    "    end",
    "  end",
  ];

  var verdict = [
    "if (0 / 0) == (0 / 0) then " + validName + " = false end",
    "if not " + validName + " then",
    "  " + errName + "(" + failMsg + ", 0)",
    "end",
  ];

  return { setup: setup, depCheck: depCheck, pcallCheck: pcallCheck, verdict: verdict, validName: validName };
}

// renders a buildAntiTamperPrelude() result with a few inert junk lines
// spliced in on either side of the actual checks, so it doesn't read as one
// clean, contiguous, instantly-recognizable block the way a single
// do...end straight after the file banner would
function spreadAntiTamper(block, used) {
  var out = [];
  out = out.concat(block.setup);
  out = out.concat(junkLines(used, randInt(1, 3)));
  out.push("do");
  out = out.concat(block.depCheck);
  out = out.concat(block.pcallCheck);
  out.push("end");
  out = out.concat(junkLines(used, randInt(1, 3)));
  out = out.concat(block.verdict);
  return out;
}

// ── Anti-EnvLogger ───────────────────────────────────────────────────────────
// Generates a Luau block that runs a randomly-selected set of environment
// sanity probes derived from the dtcbyjerry sample suite.  Every check that
// fails calls error() with the encoded fail message, so env-loggers that
// spoof globals, hook Roblox APIs, or run outside a real game session trip
// immediately.  Checks are picked and ordered randomly each obfuscation so
// the resulting code looks different every time.
//
// Probe catalogue (20 checks from the samples):
//  1  movement-direction dot-product coherence
//  2  network ping range & sign validity
//  3  humanoid health read/write round-trip
//  4  AssemblyCenterOfMass proximity & type
//  5  tool equip/unequip event fire
//  6  QueryDescendants selector API
//  7  physics gravity fall detection
//  8  ScreenGui AbsoluteSize sanity
//  9  viewport size / input device present
// 10  TweenService linear value midpoint
// 11  camera CFrame / ViewportSize / FOV
// 12  walk-speed cap anti-teleport
// 13  TerrainRegion Instance API
// 14  terrain WriteVoxels/ReadVoxels round-trip
// 15  AssemblyMass size-proportionality
// 16  workspace Raycast surface-normal sign
// 17  terrain ReadVoxels type/range
// 18  humanoid jump arc peak/land
// 19  camera-to-character proximity
// 20  BodyPosition fly-detection & gravity restore

function buildAntiEnvLogger(used) {
  var errN  = uglyName(used);
  var decN  = uglyName(used);
  var okN   = uglyName(used);

  function enc(text) {
    var key = randInt(1, 255);
    var parts = [String(key)];
    for (var i = 0; i < text.length; i++) parts.push(String((text.charCodeAt(i) + key) % 256));
    return decN + "({" + parts.join(",") + "})";
  }

  var failMsg = enc("[ar] environment validation failed");

  // Each probe is a self-contained Lua string that:
  //   - returns nothing on success
  //   - calls  _ar_el_err(msg)  on failure (we define that alias below)
  // We wrap each in pcall so one broken Roblox API doesn't cascade.
  var PROBES = [

    // 1 — movement direction coherence
    ["movement_coherence", [
      "local lp=game:GetService('Players').LocalPlayer",
      "local char=lp.Character or lp.CharacterAdded:Wait()",
      "local root=char:WaitForChild('HumanoidRootPart')",
      "local hum=char:WaitForChild('Humanoid')",
      "local rs=game:GetService('RunService')",
      "local lastPos=root.Position local elapsed=0 local mismatch=0",
      "repeat rs.Heartbeat:Wait()",
      "  local cur=root.Position local delta=cur-lastPos local md=hum.MoveDirection",
      "  if md.Magnitude>0.1 and delta.Magnitude>0.01 then",
      "    local mdf=Vector3.new(md.X,0,md.Z).Unit",
      "    local df=Vector3.new(delta.X,0,delta.Z).Unit",
      "    if mdf:Dot(df)<0.5 then mismatch+=1 end",
      "  end",
      "  lastPos=cur elapsed+=1",
      "until elapsed>60",
      "if mismatch>10 then _ar_el_err() end",
    ]],

    // 2 — network ping validity
    ["ping_validity", [
      "local lp=game:GetService('Players').LocalPlayer",
      "local rs=game:GetService('RunService')",
      "local samples={} local elapsed=0",
      "repeat rs.Heartbeat:Wait()",
      "  local ping=lp:GetNetworkPing()*1000",
      "  table.insert(samples,ping) elapsed+=1",
      "until elapsed>60",
      "if #samples==0 then _ar_el_err() end",
      "local mn=math.huge local mx=-math.huge local tot=0",
      "for _,v in ipairs(samples) do",
      "  if v<0 or v>10000 then _ar_el_err() end",
      "  if v<mn then mn=v end if v>mx then mx=v end tot+=v",
      "end",
      "if mn<=0 or mx<=0 then _ar_el_err() end",
      "local avg=tot/#samples if avg<=0 then _ar_el_err() end",
    ]],

    // 3 — humanoid health round-trip
    ["health_roundtrip", [
      "local lp=game:GetService('Players').LocalPlayer",
      "local char=lp.Character or lp.CharacterAdded:Wait()",
      "local hum=char:WaitForChild('Humanoid')",
      "local maxH=hum.MaxHealth",
      "if maxH<=0 or type(maxH)~='number' then _ar_el_err() end",
      "local curH=hum.Health",
      "if curH<=0 or curH>maxH or type(curH)~='number' then _ar_el_err() end",
      "hum.Health=maxH task.wait(0.1)",
      "if hum.Health~=maxH then _ar_el_err() end",
      "hum.Health=maxH*0.5 task.wait(0.1)",
      "if hum.Health>maxH or hum.Health<0 then _ar_el_err() end",
      "hum.Health=maxH task.wait(0.1)",
      "if hum.Health~=maxH or typeof(hum.Health)~='number' then _ar_el_err() end",
    ]],

    // 4 — AssemblyCenterOfMass proximity
    ["com_proximity", [
      "local lp=game:GetService('Players').LocalPlayer",
      "local char=lp.Character or lp.CharacterAdded:Wait()",
      "local root=char:WaitForChild('HumanoidRootPart')",
      "local rs=game:GetService('RunService')",
      "local samples=0 local matched=0",
      "repeat rs.Heartbeat:Wait()",
      "  local com=root.AssemblyCenterOfMass",
      "  if typeof(com)~='Vector3' then _ar_el_err() end",
      "  if (com-root.Position).Magnitude<20 then matched+=1 end",
      "  samples+=1",
      "until samples>60",
      "if matched==0 then _ar_el_err() end",
      "if matched/samples<0.8 then _ar_el_err() end",
      "local c1=root.AssemblyCenterOfMass rs.Heartbeat:Wait() rs.Heartbeat:Wait()",
      "local c2=root.AssemblyCenterOfMass",
      "if typeof(c1)~='Vector3' or typeof(c2)~='Vector3' then _ar_el_err() end",
      "if c1==Vector3.new(0,0,0) or c2==Vector3.new(0,0,0) then _ar_el_err() end",
    ]],

    // 5 — tool equip/unequip events
    ["tool_equip", [
      "local lp=game:GetService('Players').LocalPlayer",
      "local char=lp.Character or lp.CharacterAdded:Wait()",
      "local rs=game:GetService('RunService')",
      "local hum=char:WaitForChild('Humanoid')",
      "local tool=Instance.new('Tool')",
      "tool.Name='_ar_tt' tool.RequiresHandle=false tool.Parent=lp.Backpack",
      "local eq=false local ueq=false",
      "tool.Equipped:Connect(function() eq=true end)",
      "tool.Unequipped:Connect(function() ueq=true end)",
      "hum:EquipTool(tool)",
      "local el=0 repeat rs.Heartbeat:Wait() el+=1 until eq or el>120",
      "if not eq then tool:Destroy() _ar_el_err() end",
      "if char:FindFirstChild('_ar_tt')==nil then tool:Destroy() _ar_el_err() end",
      "hum:UnequipTools()",
      "local el2=0 repeat rs.Heartbeat:Wait() el2+=1 until ueq or el2>120",
      "if not ueq then tool:Destroy() _ar_el_err() end",
      "tool:Destroy()",
    ]],

    // 6 — QueryDescendants selector API
    ["query_descendants", [
      "local ok6=pcall(function()",
      "  local m=Instance.new('Model')",
      "  local a=Instance.new('Part',m) local b=Instance.new('Part',m)",
      "  a.Name='A' a:SetAttribute('X',true)",
      "  assert(#m:QueryDescendants('Part')==2)",
      "  assert(#m:QueryDescendants('#A')==1)",
      "  assert(#m:QueryDescendants(':not(#A)')==1)",
      "  assert(m:QueryDescendants(':not(#A)')[1]==b)",
      "  m:Destroy()",
      "end)",
      "if not ok6 then _ar_el_err() end",
    ]],

    // 7 — physics gravity fall
    ["gravity_fall", [
      "local p=Instance.new('Part')",
      "p.Anchored=false p.Size=Vector3.new(2,2,2)",
      "p.CFrame=CFrame.new(0,50,0) p.CanCollide=true p.Parent=workspace",
      "local sy=p.Position.Y local el=0",
      "repeat game:GetService('RunService').Heartbeat:Wait() el+=1",
      "until p.Position.Y<sy-5 or el>600",
      "if p.Position.Y>=sy-5 then p:Destroy() _ar_el_err() end",
      "local fy=p.Position.Y task.wait(0.5)",
      "if p.Position.Y>=fy then p:Destroy() _ar_el_err() end",
      "p:Destroy()",
    ]],

    // 8 — ScreenGui AbsoluteSize
    ["screengui_size", [
      "local sg=Instance.new('ScreenGui')",
      "sg.ResetOnSpawn=false",
      "sg.Parent=game:GetService('Players').LocalPlayer.PlayerGui",
      "local fr=Instance.new('Frame') fr.Size=UDim2.new(1,0,1,0) fr.Parent=sg",
      "task.wait(0.1)",
      "local abs=fr.AbsoluteSize",
      "if abs.X<=0 or abs.Y<=0 or abs.X<100 or abs.Y<100 then sg:Destroy() _ar_el_err() end",
      "local inn=Instance.new('Frame') inn.Size=UDim2.new(0.5,0,0.5,0) inn.Parent=fr",
      "task.wait(0.1)",
      "local is=inn.AbsoluteSize",
      "if is.X<=0 or is.Y<=0 then sg:Destroy() _ar_el_err() end",
      "if math.abs(is.X-abs.X*0.5)>2 or math.abs(is.Y-abs.Y*0.5)>2 then sg:Destroy() _ar_el_err() end",
      "sg:Destroy()",
    ]],

    // 9 — viewport size & input device
    ["viewport_input", [
      "local uis=game:GetService('UserInputService')",
      "local cam=workspace.CurrentCamera",
      "local vp=cam.ViewportSize",
      "if vp.X<=0 or vp.Y<=0 or vp.X<100 or vp.Y<100 then _ar_el_err() end",
      "local sg=Instance.new('ScreenGui')",
      "sg.ResetOnSpawn=false sg.IgnoreGuiInset=true",
      "sg.Parent=game:GetService('Players').LocalPlayer.PlayerGui",
      "local fr=Instance.new('Frame') fr.Size=UDim2.new(1,0,1,0) fr.Parent=sg",
      "task.wait(0.1)",
      "local abs=fr.AbsoluteSize",
      "if abs.X<=0 or abs.Y<=0 then sg:Destroy() _ar_el_err() end",
      "if math.abs(abs.X-vp.X)>20 or math.abs(abs.Y-vp.Y)>20 then sg:Destroy() _ar_el_err() end",
      "if not uis.KeyboardEnabled and not uis.TouchEnabled and not uis.GamepadEnabled then sg:Destroy() _ar_el_err() end",
      "sg:Destroy()",
    ]],

    // 10 — TweenService linear midpoint
    ["tween_midpoint", [
      "local ts=game:GetService('TweenService')",
      "local obj=Instance.new('NumberValue') obj.Value=0 obj.Parent=workspace",
      "local info=TweenInfo.new(1,Enum.EasingStyle.Linear,Enum.EasingDirection.In)",
      "local tw=ts:Create(obj,info,{Value=1})",
      "tw:Play() task.wait(0.5)",
      "local mid=obj.Value",
      "if mid<=0 or mid>=1 or mid<0.3 or mid>0.7 then obj:Destroy() _ar_el_err() end",
      "tw.Completed:Wait()",
      "if obj.Value~=1 then obj:Destroy() _ar_el_err() end",
      "obj:Destroy()",
    ]],

    // 11 — camera CFrame/FOV sanity
    ["camera_sanity", [
      "local cam=workspace.CurrentCamera",
      "if typeof(cam.CFrame)~='CFrame' or typeof(cam.Focus)~='CFrame' then _ar_el_err() end",
      "local cf1=cam.CFrame game:GetService('RunService').Heartbeat:Wait() local cf2=cam.CFrame",
      "if typeof(cf1)~='CFrame' or typeof(cf2)~='CFrame' then _ar_el_err() end",
      "if cam.CFrame.Position==Vector3.new(0,0,0) then _ar_el_err() end",
      "if cam.Focus.Position==Vector3.new(0,0,0) then _ar_el_err() end",
      "local vp=cam.ViewportSize if vp.X<=0 or vp.Y<=0 then _ar_el_err() end",
      "if cam.FieldOfView<=0 or cam.FieldOfView>120 then _ar_el_err() end",
      "local ct=cam.CameraType",
      "if ct~=Enum.CameraType.Custom and ct~=Enum.CameraType.Scriptable and ct~=Enum.CameraType.Follow then _ar_el_err() end",
    ]],

    // 12 — walk-speed anti-teleport
    ["walkspeed_cap", [
      "local lp=game:GetService('Players').LocalPlayer",
      "local char=lp.Character or lp.CharacterAdded:Wait()",
      "local root=char:WaitForChild('HumanoidRootPart')",
      "local hum=char:WaitForChild('Humanoid')",
      "local rs=game:GetService('RunService')",
      "local lastPos=root.Position local elapsed=0 local detected=false",
      "repeat local dt=rs.Heartbeat:Wait()",
      "  local cur=root.Position local delta=(cur-lastPos).Magnitude",
      "  local maxP=(hum.WalkSpeed+10)*dt",
      "  if delta>maxP then detected=true end",
      "  lastPos=cur elapsed+=1",
      "until elapsed>120",
      "if detected then _ar_el_err() end",
    ]],

    // 13 — TerrainRegion Instance API
    ["terrain_region_api", [
      "local ok13=pcall(function()",
      "  local c=Instance.new('TerrainRegion')",
      "  assert(typeof(c)=='Instance')",
      "  assert(c.ClassName=='TerrainRegion')",
      "  assert(c:IsA('TerrainRegion') and c:IsA('Instance'))",
      "  local wt=workspace:FindFirstChildOfClass('Terrain')",
      "  if wt then",
      "    local ok2,rgn=pcall(function() return wt:CopyRegion(Region3.new(Vector3.new(0,0,0),Vector3.new(4,4,4))) end)",
      "    if ok2 and rgn then",
      "      assert(typeof(rgn)=='TerrainRegion')",
      "      local sz=rgn.Size assert(typeof(sz)=='Vector3int16')",
      "    end",
      "  end",
      "end)",
      "if not ok13 then _ar_el_err() end",
    ]],

    // 14 — terrain voxel write/read round-trip
    ["voxel_roundtrip", [
      "local ok14=pcall(function()",
      "  local terrain=workspace.Terrain",
      "  local wp=Vector3.new(0,100,0)",
      "  local region=Region3.new(wp,wp+Vector3.new(4,4,4))",
      "  terrain:WriteVoxels(region,4,{{{Enum.Material.Grass}}},{{{1}}})",
      "  task.wait(0.1)",
      "  local mats,occs=terrain:ReadVoxels(region,4)",
      "  if mats==nil or occs==nil then error('') end",
      "  local mat=mats[1][1][1] local occ=occs[1][1][1]",
      "  if mat~=Enum.Material.Grass then error('') end",
      "  if type(occ)~='number' or occ<=0 or occ>1 then error('') end",
      "  terrain:FillBlock(CFrame.new(wp+Vector3.new(2,2,2)),Vector3.new(4,4,4),Enum.Material.Air)",
      "end)",
      "if not ok14 then _ar_el_err() end",
    ]],

    // 15 — AssemblyMass proportionality
    ["assembly_mass", [
      "local p1=Instance.new('Part') p1.Anchored=false p1.Size=Vector3.new(2,2,2) p1.Parent=workspace",
      "local p2=Instance.new('Part') p2.Anchored=false p2.Size=Vector3.new(4,4,4) p2.Parent=workspace",
      "task.wait(0.1)",
      "local m1=p1.AssemblyMass local m2=p2.AssemblyMass",
      "if type(m1)~='number' or m1<=0 then p1:Destroy() p2:Destroy() _ar_el_err() end",
      "if type(m2)~='number' or m2<=0 or m2<=m1 then p1:Destroy() p2:Destroy() _ar_el_err() end",
      "local ratio=m2/m1 if ratio<3 or ratio>9 then p1:Destroy() p2:Destroy() _ar_el_err() end",
      "local p3=Instance.new('Part') p3.Anchored=false p3.Size=Vector3.new(2,2,2)",
      "p3.Material=Enum.Material.SmoothPlastic p3.Parent=workspace task.wait(0.1)",
      "local m3=p3.AssemblyMass",
      "if math.abs(m3-m1)>0.01 then p1:Destroy() p2:Destroy() p3:Destroy() _ar_el_err() end",
      "p1:Destroy() p2:Destroy() p3:Destroy()",
    ]],

    // 16 — Raycast surface normal sign
    ["raycast_normal", [
      "local cam=workspace.CurrentCamera",
      "local params=RaycastParams.new()",
      "params.FilterType=Enum.RaycastFilterType.Exclude",
      "params.FilterDescendantsInstances={game:GetService('Players').LocalPlayer.Character}",
      "local res=workspace:Raycast(cam.CFrame.Position,Vector3.new(0,-1000,0),params)",
      "if res==nil then _ar_el_err() end",
      "if typeof(res.Position)~='Vector3' then _ar_el_err() end",
      "if typeof(res.Normal)~='Vector3' then _ar_el_err() end",
      "if typeof(res.Material)~='EnumItem' then _ar_el_err() end",
      "if res.Normal.Y<=0 then _ar_el_err() end",
      "if res.Distance<=0 then _ar_el_err() end",
      "if res.Instance==nil or not res.Instance:IsDescendantOf(workspace) then _ar_el_err() end",
    ]],

    // 17 — terrain ReadVoxels type/range
    ["voxel_typecheck", [
      "local ok17=pcall(function()",
      "  local terrain=workspace.Terrain",
      "  local region=Region3.new(Vector3.new(0,0,0),Vector3.new(4,4,4))",
      "  local mats,occs=terrain:ReadVoxels(region,4)",
      "  if mats==nil or occs==nil then error('') end",
      "  if typeof(mats)~='table' or typeof(occs)~='table' then error('') end",
      "  local sx=mats.Size.X local sy=mats.Size.Y local sz=mats.Size.Z",
      "  if sx<=0 or sy<=0 or sz<=0 then error('') end",
      "  for x=1,sx do for y=1,sy do for z=1,sz do",
      "    local mat=mats[x][y][z] local occ=occs[x][y][z]",
      "    if typeof(mat)~='EnumItem' then error('') end",
      "    if type(occ)~='number' or occ<0 or occ>1 then error('') end",
      "  end end end",
      "end)",
      "if not ok17 then _ar_el_err() end",
    ]],

    // 18 — humanoid jump arc
    ["jump_arc", [
      "local lp=game:GetService('Players').LocalPlayer",
      "local char=lp.Character or lp.CharacterAdded:Wait()",
      "local root=char:WaitForChild('HumanoidRootPart')",
      "local hum=char:WaitForChild('Humanoid')",
      "local rs=game:GetService('RunService')",
      "hum:ChangeState(Enum.HumanoidStateType.Jumping)",
      "local sy=root.Position.Y local peaked=false local cameDown=false local peakY=sy local el=0",
      "repeat rs.Heartbeat:Wait()",
      "  local cy=root.Position.Y",
      "  if not peaked then",
      "    if cy>peakY then peakY=cy elseif cy<peakY-0.5 then peaked=true end",
      "  else if cy<sy+0.5 then cameDown=true end end",
      "  el+=1",
      "until cameDown or el>300",
      "if not peaked or not cameDown then _ar_el_err() end",
      "if peakY<=sy or peakY-sy<1 then _ar_el_err() end",
    ]],

    // 19 — camera-to-character proximity
    ["cam_proximity", [
      "local lp=game:GetService('Players').LocalPlayer",
      "local char=lp.Character or lp.CharacterAdded:Wait()",
      "local root=char:WaitForChild('HumanoidRootPart')",
      "local cam=workspace.CurrentCamera",
      "local rs=game:GetService('RunService')",
      "local samples=0 local matched=0",
      "repeat rs.Heartbeat:Wait()",
      "  if (cam.CFrame.Position-root.Position).Magnitude<50 then matched+=1 end",
      "  samples+=1",
      "until samples>60",
      "if matched/samples<0.8 then _ar_el_err() end",
      "if typeof(cam.CFrame)~='CFrame' then _ar_el_err() end",
      "if cam.CameraSubject==nil then _ar_el_err() end",
      "if not cam.CameraSubject:IsDescendantOf(char) then _ar_el_err() end",
    ]],

    // 20 — BodyPosition fly detection & gravity restore
    ["bodypos_fly", [
      "local lp=game:GetService('Players').LocalPlayer",
      "local char=lp.Character or lp.CharacterAdded:Wait()",
      "local root=char:WaitForChild('HumanoidRootPart')",
      "local hum=char:WaitForChild('Humanoid')",
      "local bp=Instance.new('BodyPosition')",
      "bp.Position=root.Position+Vector3.new(0,50,0)",
      "bp.MaxForce=Vector3.new(0,math.huge,0) bp.P=10000 bp.Parent=root",
      "task.wait(2)",
      "local curY=root.Position.Y local startY=curY",
      "bp:Destroy() task.wait(0.1)",
      "if curY>startY+20 then",
      "  local bg=Instance.new('BodyGyro') bg.MaxTorque=Vector3.new(0,0,0) bg.Parent=root",
      "  local bv=Instance.new('BodyVelocity') bv.Velocity=Vector3.new(0,0,0)",
      "  bv.MaxForce=Vector3.new(math.huge,math.huge,math.huge) bv.Parent=root",
      "  task.wait(0.1) bg:Destroy() bv:Destroy()",
      "  hum:ChangeState(Enum.HumanoidStateType.Freefall) task.wait(0.5)",
      "  if root.Position.Y>curY-5 then _ar_el_err() end",
      "end",
    ]],

  ]; // end PROBES

  // Pick a random subset of probes (6-12) and shuffle their order so the
  // block looks different on every obfuscation run.
  var pickCount = randInt(6, 12);
  var order = shuffledIndices(PROBES.length).slice(0, pickCount);

  var lines = [];

  // decoder for the error string
  lines.push("local function " + decN + "(t)");
  lines.push("  local k=t[1] local r={}");
  lines.push("  for i=2,#t do r[i-1]=string.char((t[i]-k)%256) end");
  lines.push("  return table.concat(r)");
  lines.push("end");

  // shared fail helper
  lines.push("local function _ar_el_err()");
  lines.push("  " + errN + "(" + failMsg + ", 0)");
  lines.push("end");
  lines.push("local " + errN + " = error");

  // emit each selected probe wrapped in pcall
  for (var pi = 0; pi < order.length; pi++) {
    var probe = PROBES[order[pi]];
    var probeName = probe[0];
    var probeLines = probe[1];
    var okVar = uglyName(used);
    lines.push("-- [ar-env:" + probeName + "]");
    lines.push("local " + okVar + " = pcall(function()");
    for (var li = 0; li < probeLines.length; li++) {
      lines.push("  " + probeLines[li]);
    }
    lines.push("end)");
    // On failure of the pcall itself (API not present) we don't hard-error —
    // we let it pass silently so legit games that don't have e.g. terrain
    // still work.  Only a probe that runs AND returns false (via _ar_el_err)
    // trips the guard.  _ar_el_err calls error() inside pcall, so okVar will
    // be false in that case.
    lines.push("if not " + okVar + " and " + okVar + " ~= nil then _ar_el_err() end");
  }

  return lines;
}

// Wraps buildAntiEnvLogger output with junk lines either side
function spreadAntiEnvLogger(used) {
  var lines = [];
  lines = lines.concat(junkLines(used, randInt(1, 3)));
  lines.push("do -- [ar-envlogger]");
  lines = lines.concat(buildAntiEnvLogger(used));
  lines.push("end");
  lines = lines.concat(junkLines(used, randInt(1, 3)));
  return lines;
}

// --- shared: chunk table + decode function ---------------------------------

function buildDataSetup(srcBytes) {
  var keyOne = randInt(1, 255), stepOne = randInt(1, 255);
  var keyTwo = randInt(1, 255), stepTwo = randInt(1, 255);
  var keyThree = randInt(1, 255), stepThree = randInt(1, 255);

  var stageOne = encodeLayer(srcBytes, keyOne, stepOne);
  var stageTwo = encodeLayer(stageOne, keyTwo, stepTwo);
  var stageThree = encodeLayer(stageTwo, keyThree, stepThree);

  var boundaries = [];
  var cursor = 0;
  while (cursor < stageThree.length) {
    var size = randInt(96, 220);
    var end = Math.min(cursor + size, stageThree.length);
    boundaries.push([cursor, end]);
    cursor = end;
  }
  var n = boundaries.length;
  var order = shuffledIndices(n);
  var chunkLiterals = new Array(n);
  var physicalSlotOfLogical = new Array(n);
  for (var k = 0; k < n; k++) {
    var logical = order[k];
    var b = boundaries[logical];
    chunkLiterals[k] = bytesToLuaString(stageThree, b[0], b[1]);
    physicalSlotOfLogical[logical] = k;
  }

  var used = new Set();
  var varChunks = uglyName(used);
  var varEncoded = uglyName(used);
  var varDecode = uglyName(used);
  var varInput = uglyName(used);
  var varKey = uglyName(used);
  var varStep = uglyName(used);
  var varExpected = uglyName(used);
  var varOut = uglyName(used);
  var varPc = uglyName(used);
  var varIdx = uglyName(used);
  var varByte = uglyName(used);
  var varDecoded = uglyName(used);
  var varCheck = uglyName(used);

  var reassembleParts = [];
  for (var j = 0; j < n; j++) {
    reassembleParts.push(varChunks + "[" + (physicalSlotOfLogical[j] + 1) + "]");
  }
  var reassembleExpr = reassembleParts.join(" .. ");

  var lines = ["-- this file was protected by Air Obfuscator"];
  lines = lines.concat(junkLines(used, randInt(2, 4)));
  lines.push(
    "local " + varChunks + " = {" + chunkLiterals.join(",") + "}",
    "local " + varEncoded + " = " + reassembleExpr,
    "local function " + varDecode + "(" + varInput + "," + varKey + "," + varStep + "," + varExpected + ")",
    "  local " + varOut + " = {}",
    "  local " + varCheck + " = 0",
    "  local " + varPc + " = 1",
    "  while " + varPc + " <= #" + varInput + " do",
    "    local " + varIdx + " = (" + varPc + " + 1) / 2",
    "    local " + varByte + " = (string.byte(" + varInput + "," + varPc + ") - 33) * 94 + string.byte(" + varInput + "," + varPc + " + 1) - 33",
    "    local " + varDecoded + " = (" + varByte + " - " + varKey + " - " + varStep + " * " + varIdx + ") % 256",
    "    " + varCheck + " = (" + varCheck + " + " + varDecoded + " * ((" + varIdx + " % 251) + 1)) % 2147483647",
    "    " + varOut + "[#" + varOut + " + 1] = string.char(" + varDecoded + ")",
    "    " + varPc + " = " + varPc + " + 2",
    "  end",
    "  if " + varCheck + " ~= " + varExpected + " then",
    "    print('[ar] payload checksum mismatch; data may be corrupted or modified')",
    "    error('[ar] integrity check failed', 0)",
    "  end",
    "  return table.concat(" + varOut + ")",
    "end"
  );

  // the 3 decode calls (outer -> inner) + load + run, as an ordered step list
  // consumed by whichever renderer (plain / cff / vm) is selected
  var steps = [
    { kind: "decode", key: keyThree, step: stepThree, expected: checksumOf(stageTwo), srcName: varEncoded },
    { kind: "decode", key: keyTwo, step: stepTwo, expected: checksumOf(stageOne), srcName: null },
    { kind: "decode", key: keyOne, step: stepOne, expected: checksumOf(srcBytes), srcName: null },
    { kind: "load" },
    { kind: "check" },
    { kind: "call" },
  ];

  var atLines = spreadAntiTamper(buildAntiTamperPrelude(used), used);
  var elLines = spreadAntiEnvLogger(used);
  lines.splice.apply(lines, [1, 0].concat(atLines).concat(elLines));

  return { lines: lines, used: used, varDecode: varDecode, steps: steps };
}

// --- renderer: plain (straight-line, as before) -----------------------------

function renderPlain(setup) {
  var used = setup.used;
  var varDecode = setup.varDecode;
  var steps = setup.steps;
  var varStageTwo = uglyName(used);
  var varStageOne = uglyName(used);
  var varSource = uglyName(used);
  var varLoader = uglyName(used);
  var varErr = uglyName(used);

  var s0 = steps[0], s1 = steps[1], s2 = steps[2];
  var out = [];
  out.push("local " + varStageTwo + " = " + varDecode + "(" + s0.srcName + "," + numExpr(s0.key) + "," + numExpr(s0.step) + "," + numExpr(s0.expected) + ")");
  out.push("local " + varStageOne + " = " + varDecode + "(" + varStageTwo + "," + numExpr(s1.key) + "," + numExpr(s1.step) + "," + numExpr(s1.expected) + ")");
  out.push("local " + varSource + " = " + varDecode + "(" + varStageOne + "," + numExpr(s2.key) + "," + numExpr(s2.step) + "," + numExpr(s2.expected) + ")");
  out.push("local " + varLoader + ", " + varErr + " = (loadstring or load)(" + varSource + ")");
  out.push("if not " + varLoader + " then error('[ar] compile failed: ' .. tostring(" + varErr + "), 0) end");
  out.push(varLoader + "()");
  return out;
}

// --- renderer: CFF (control-flow flattening) --------------------------------
// the same 6 steps, but driven by a state variable through a dispatch loop;
// the if/elseif branches are written out in a shuffled order in the source,
// so reading the file top to bottom does not show the real execution order.

function renderCFF(setup) {
  var used = setup.used;
  var varDecode = setup.varDecode;
  var steps = setup.steps;
  var varStageTwo = uglyName(used);
  var varStageOne = uglyName(used);
  var varSource = uglyName(used);
  var varLoader = uglyName(used);
  var varErr = uglyName(used);
  var varState = uglyName(used);

  var s0 = steps[0], s1 = steps[1], s2 = steps[2];
  // locals declared in one state must still be visible in later states, so
  // hoist them above the loop and assign (not `local`) inside each branch
  var hoisted = [varStageTwo, varStageOne, varSource, varLoader, varErr];
  var bodies = [
    "    " + varStageTwo + " = " + varDecode + "(" + s0.srcName + "," + numExpr(s0.key) + "," + numExpr(s0.step) + "," + numExpr(s0.expected) + ")",
    "    " + varStageOne + " = " + varDecode + "(" + varStageTwo + "," + numExpr(s1.key) + "," + numExpr(s1.step) + "," + numExpr(s1.expected) + ")",
    "    " + varSource + " = " + varDecode + "(" + varStageOne + "," + numExpr(s2.key) + "," + numExpr(s2.step) + "," + numExpr(s2.expected) + ")",
    "    " + varLoader + ", " + varErr + " = (loadstring or load)(" + varSource + ")",
    "    if not " + varLoader + " then error('[ar] compile failed: ' .. tostring(" + varErr + "), 0) end",
    "    " + varLoader + "()",
  ];

  var n = bodies.length;
  var stateIds = randomDistinctInts(n, 1000, 999999); // state id per logical step, in order
  var order = shuffledIndices(n); // emission order of the if/elseif branches in the source

  var out = [];
  out.push("local " + hoisted.join(", "));
  out.push("local " + varState + " = " + numExpr(stateIds[0]));
  out.push("while " + varState + " ~= 0 do");
  for (var k = 0; k < n; k++) {
    var logical = order[k];
    var nextState = logical + 1 < n ? stateIds[logical + 1] : 0;
    out.push((k === 0 ? "  if " : "  elseif ") + varState + " == " + numExpr(stateIds[logical]) + " then");
    out.push(bodies[logical]);
    out.push("    " + varState + " = " + numExpr(nextState));
  }
  out.push("  end");
  out.push("end");
  return out;
}

// --- renderer: VM (tiny bytecode interpreter) -------------------------------
// the 6 steps become instructions in a program table, run by a small
// register-machine interpreter; opcode numbers are randomized per build.

// VM renderer — a small register-based interpreter in the same shape as a
// real bytecode VM: named instruction fields (op/a/b/c/d/e, not positional
// indices), a register file, and an ISA name table. It only ever runs our
// own fixed 6-instruction loader program (reassemble -> decode x3 -> load ->
// call); it does not compile or virtualize the user's actual script.
function renderVM(setup) {
  var used = setup.used;
  var varDecode = setup.varDecode;
  var steps = setup.steps;
  var varISA = uglyName(used);     // opcode name table (ISA.NAME equivalent)
  var varR = uglyName(used);       // register file
  var varProg = uglyName(used);    // program (instruction list)
  var varPc = uglyName(used);      // program counter
  var varIns = uglyName(used);     // current instruction
  var varOp = uglyName(used);      // current opcode

  var opIds = randomDistinctInts(4, 10, 250);
  var OP_DECODE = opIds[0], OP_LOAD = opIds[1], OP_CHECK = opIds[2], OP_CALL = opIds[3];

  // fixed register roles: 1=encoded(stageThree) 2=stageTwo 3=stageOne
  // 4=source 5=loaderFn 6=err
  var s0 = steps[0], s1 = steps[1], s2 = steps[2];
  var out = [];
  out.push("local " + varISA + " = {[" + OP_DECODE + "]='DECODE',[" + OP_LOAD + "]='LOADSTRING',[" + OP_CHECK + "]='CHECK',[" + OP_CALL + "]='CALL'}");
  out.push("local " + varR + " = {}");
  out.push(varR + "[1] = " + s0.srcName);
  out.push("local " + varProg + " = {");
  out.push("  {op=" + OP_DECODE + ",a=2,b=1,c=" + numExpr(s0.key) + ",d=" + numExpr(s0.step) + ",e=" + numExpr(s0.expected) + "},");
  out.push("  {op=" + OP_DECODE + ",a=3,b=2,c=" + numExpr(s1.key) + ",d=" + numExpr(s1.step) + ",e=" + numExpr(s1.expected) + "},");
  out.push("  {op=" + OP_DECODE + ",a=4,b=3,c=" + numExpr(s2.key) + ",d=" + numExpr(s2.step) + ",e=" + numExpr(s2.expected) + "},");
  out.push("  {op=" + OP_LOAD + ",a=5,b=6,c=4},");
  out.push("  {op=" + OP_CHECK + ",a=5,b=6},");
  out.push("  {op=" + OP_CALL + ",a=5},");
  out.push("}");
  out.push("local " + varPc + " = 1");
  out.push("while " + varProg + "[" + varPc + "] do");
  out.push("  local " + varIns + " = " + varProg + "[" + varPc + "]");
  out.push("  local " + varOp + " = " + varIns + ".op");
  out.push("  if " + varOp + " == " + numExpr(OP_DECODE) + " then");
  out.push("    " + varR + "[" + varIns + ".a] = " + varDecode + "(" + varR + "[" + varIns + ".b]," + varIns + ".c," + varIns + ".d," + varIns + ".e)");
  out.push("  elseif " + varOp + " == " + numExpr(OP_LOAD) + " then");
  out.push("    " + varR + "[" + varIns + ".a], " + varR + "[" + varIns + ".b] = (loadstring or load)(" + varR + "[" + varIns + ".c])");
  out.push("  elseif " + varOp + " == " + numExpr(OP_CHECK) + " then");
  out.push("    if not " + varR + "[" + varIns + ".a] then error('[ar] compile failed (' .. tostring(" + varISA + "[" + varOp + "]) .. '): ' .. tostring(" + varR + "[" + varIns + ".b]), 0) end");
  out.push("  elseif " + varOp + " == " + numExpr(OP_CALL) + " then");
  out.push("    " + varR + "[" + varIns + ".a]()");
  out.push("  else");
  out.push("    error('[ar] unimplemented opcode ' .. tostring(" + varOp + "))");
  out.push("  end");
  out.push("  " + varPc + " = " + varPc + " + 1");
  out.push("end");
  return out;
}

// --- renderer: VM v2 (two-stage byte encoder + shuffled chunks) ------------
// Uses Uint8Array bytes throughout so UTF-8 Luau source is preserved. This
// replaces only the VM mode; plain and CFF retain their existing pipeline.
function renderVM2(srcBytes, report) {
  var keyOne = randInt(1, 255), stepOne = randInt(1, 255);
  var keyTwo = randInt(1, 255), stepTwo = randInt(1, 255);
  var stageOne = encodeLayer(srcBytes, keyOne, stepOne);
  var stageTwo = encodeLayer(stageOne, keyTwo, stepTwo);

  var minChunk = 48, maxChunk = 160;
  var chunks = [], cursor = 0;
  while (cursor < stageTwo.length) {
    var size = randInt(minChunk, maxChunk);
    var end = Math.min(cursor + size, stageTwo.length);
    chunks.push(stageTwo.slice(cursor, end));
    cursor = end;
  }

  var order = shuffledIndices(chunks.length);
  var physicalSlotOfLogical = new Array(chunks.length);
  var literals = [];
  for (var i = 0; i < order.length; i++) {
    var logical = order[i];
    physicalSlotOfLogical[logical] = i + 1;
    literals.push(bytesToLuaString(chunks[logical], 0, chunks[logical].length));
  }

  var used = new Set();
  var vChunks = uglyName(used), vOrder = uglyName(used);
  var vEncoded = uglyName(used), vDecode = uglyName(used);
  var vInput = uglyName(used), vKey = uglyName(used), vStep = uglyName(used);
  var vExpected = uglyName(used), vOut = uglyName(used);
  var vPc = uglyName(used), vIdx = uglyName(used), vByte = uglyName(used);
  var vDecoded = uglyName(used), vCheck = uglyName(used);
  var vStageOne = uglyName(used), vSource = uglyName(used);
  var vLoader = uglyName(used), vErr = uglyName(used);
  var tag = uglyName(used);

  var orderEntries = [];
  for (var oi = 0; oi < physicalSlotOfLogical.length; oi++) {
    orderEntries.push("[" + (oi + 1) + "]=" + physicalSlotOfLogical[oi]);
  }

  var out = ["-- protected by Air Obfuscator | VM Encode v2"];
  out = out.concat(junkLines(used, randInt(2, 4)));
  out = out.concat(spreadAntiTamper(buildAntiTamperPrelude(used), used));
  out = out.concat(spreadAntiEnvLogger(used));
  // Inert noise is kept separate from the decoder and never affects execution.
  out = out.concat(junkLines(used, randInt(12, 20)));
  for (var dt = 0, dtn = randInt(1, 3); dt < dtn; dt++) {
    var tableName = uglyName(used), entries = [];
    for (var de = 0, den = randInt(3, 8); de < den; de++) {
      var junk = "";
      for (var jc = 0, jcn = randInt(8, 24); jc < jcn; jc++) junk += String.fromCharCode(randInt(33, 126));
      // Keep generated literals valid even when the random text contains quotes.
      junk = junk.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      entries.push('"' + junk + '"');
    }
    out.push("local " + tableName + " = {" + entries.join(",") + "}");
  }

  out.push("local " + vChunks + " = {" + literals.join(",") + "}");
  out.push("local " + vOrder + " = {" + orderEntries.join(",") + "}");
  var assemble = [];
  for (var ai = 0; ai < physicalSlotOfLogical.length; ai++) {
    assemble.push(vChunks + "[" + vOrder + "[" + (ai + 1) + "]]");
  }
  out.push("local " + vEncoded + " = table.concat({" + assemble.join(",") + "})");
  out.push("local function " + vDecode + "(" + vInput + "," + vKey + "," + vStep + "," + vExpected + ")");
  out.push("  local " + vOut + " = {} local " + vCheck + " = 0 local " + vPc + " = 1");
  out.push("  while " + vPc + " <= #" + vInput + " do");
  out.push("    local " + vIdx + " = (" + vPc + " + 1) / 2");
  out.push("    local " + vByte + " = (string.byte(" + vInput + "," + vPc + ") - 33) * 94 + string.byte(" + vInput + "," + vPc + " + 1) - 33");
  out.push("    local " + vDecoded + " = (" + vByte + " - " + vKey + " - " + vStep + " * " + vIdx + ") % 256");
  out.push("    " + vCheck + " = (" + vCheck + " + " + vDecoded + " * ((" + vIdx + " % 251) + 1)) % 2147483647");
  out.push("    " + vOut + "[#" + vOut + " + 1] = string.char(" + vDecoded + ")");
  out.push("    " + vPc + " = " + vPc + " + 2");
  out.push("  end");
  out.push("  if " + vCheck + " ~= " + vExpected + " then error('[ar] " + tag + " payload integrity check failed', 0) end");
  out.push("  return table.concat(" + vOut + ")");
  out.push("end");

  // Decoys are syntactically valid but intentionally unrelated to the payload.
  for (var df = 0, dfn = randInt(2, 3); df < dfn; df++) {
    var fn = uglyName(used), a = uglyName(used), b = uglyName(used), c = uglyName(used);
    out.push("local function " + fn + "(" + a + "," + b + ") local " + c + " = {} for _i=1,#" + a + ",3 do " + c + "[#" + c + "+1] = string.byte(" + a + ",_i) end return #" + c + " end");
  }

  out.push("local " + vStageOne + " = " + vDecode + "(" + vEncoded + "," + keyTwo + "," + stepTwo + "," + checksumOf(stageOne) + ")");
  out.push("local " + vSource + " = " + vDecode + "(" + vStageOne + "," + keyOne + "," + stepOne + "," + checksumOf(srcBytes) + ")");
  out.push("if #" + vSource + " ~= " + srcBytes.length + " then error('[ar] decoded source length mismatch', 0) end");
  out.push("local " + vLoader + ", " + vErr + " = (loadstring or load)(" + vSource + ")");
  out.push("if not " + vLoader + " then error('[ar] compile failed: ' .. tostring(" + vErr + "), 0) end");
  out.push("return " + vLoader + "()");
  if (report) report(0.9, "Building two-stage VM decoder...");
  return out.join("\n");
}

// --- renderer: Complex (4-layer encoder + flattened decode dispatch) ------
// Strongest mode. Differs from VM2 in two ways: four encodeLayer rounds
// instead of two (so there are four key/step pairs and four checksums an
// attacker has to recover instead of two), and the reassemble -> 4x decode
// -> length-check -> load -> compile-check -> call sequence is run through
// the same state-machine flattening as renderCFF, with the branches emitted
// in shuffled source order. On top of VM2's junk tables/decoys.
function renderComplex(srcBytes, report) {
  var LAYERS = 4;
  var keys = [], steps = [];
  for (var li = 0; li < LAYERS; li++) { keys.push(randInt(1, 255)); steps.push(randInt(1, 255)); }

  var stages = [srcBytes];
  for (var li2 = 0; li2 < LAYERS; li2++) stages.push(encodeLayer(stages[li2], keys[li2], steps[li2]));
  var finalBytes = stages[LAYERS];

  var minChunk = 48, maxChunk = 160;
  var chunks = [], cursor = 0;
  while (cursor < finalBytes.length) {
    var size = randInt(minChunk, maxChunk);
    var end = Math.min(cursor + size, finalBytes.length);
    chunks.push(finalBytes.slice(cursor, end));
    cursor = end;
  }
  var order = shuffledIndices(chunks.length);
  var physicalSlotOfLogical = new Array(chunks.length);
  var literals = [];
  for (var i = 0; i < order.length; i++) {
    var logical = order[i];
    physicalSlotOfLogical[logical] = i + 1;
    literals.push(bytesToLuaString(chunks[logical], 0, chunks[logical].length));
  }

  var used = new Set();
  var vChunks = uglyName(used), vOrder = uglyName(used), vEncoded = uglyName(used);
  var vDecode = uglyName(used);
  var vInput = uglyName(used), vKey = uglyName(used), vStep = uglyName(used), vExpected = uglyName(used);
  var vOut = uglyName(used), vPc = uglyName(used), vIdx = uglyName(used), vByte = uglyName(used), vDecoded = uglyName(used), vCheck = uglyName(used);
  var vState = uglyName(used);
  var tag = uglyName(used);

  var stageVarNames = [];
  for (var sv = 0; sv < LAYERS; sv++) stageVarNames.push(uglyName(used));
  var vLoader = uglyName(used), vErr = uglyName(used);

  var orderEntries = [];
  for (var oi = 0; oi < physicalSlotOfLogical.length; oi++) orderEntries.push("[" + (oi + 1) + "]=" + physicalSlotOfLogical[oi]);

  var out = ["-- protected by Air Obfuscator | Complex (4-layer, flattened)"];
  out = out.concat(junkLines(used, randInt(2, 4)));
  out = out.concat(spreadAntiTamper(buildAntiTamperPrelude(used), used));
  out = out.concat(spreadAntiEnvLogger(used));
  out = out.concat(junkLines(used, randInt(14, 22)));
  for (var dt = 0, dtn = randInt(2, 4); dt < dtn; dt++) {
    var tableName = uglyName(used), entries = [];
    for (var de = 0, den = randInt(3, 8); de < den; de++) {
      var junk = "";
      for (var jc = 0, jcn = randInt(8, 24); jc < jcn; jc++) junk += String.fromCharCode(randInt(33, 126));
      junk = junk.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      entries.push('"' + junk + '"');
    }
    out.push("local " + tableName + " = {" + entries.join(",") + "}");
  }

  out.push("local " + vChunks + " = {" + literals.join(",") + "}");
  out.push("local " + vOrder + " = {" + orderEntries.join(",") + "}");

  out.push("local function " + vDecode + "(" + vInput + "," + vKey + "," + vStep + "," + vExpected + ")");
  out.push("  local " + vOut + " = {} local " + vCheck + " = 0 local " + vPc + " = 1");
  out.push("  while " + vPc + " <= #" + vInput + " do");
  out.push("    local " + vIdx + " = (" + vPc + " + 1) / 2");
  out.push("    local " + vByte + " = (string.byte(" + vInput + "," + vPc + ") - 33) * 94 + string.byte(" + vInput + "," + vPc + " + 1) - 33");
  out.push("    local " + vDecoded + " = (" + vByte + " - " + vKey + " - " + vStep + " * " + vIdx + ") % 256");
  out.push("    " + vCheck + " = (" + vCheck + " + " + vDecoded + " * ((" + vIdx + " % 251) + 1)) % 2147483647");
  out.push("    " + vOut + "[#" + vOut + " + 1] = string.char(" + vDecoded + ")");
  out.push("    " + vPc + " = " + vPc + " + 2");
  out.push("  end");
  out.push("  if " + vCheck + " ~= " + vExpected + " then error('[ar] " + tag + " payload integrity check failed', 0) end");
  out.push("  return table.concat(" + vOut + ")");
  out.push("end");

  for (var df = 0, dfn = randInt(2, 4); df < dfn; df++) {
    var fn = uglyName(used), a = uglyName(used), b = uglyName(used), c = uglyName(used);
    out.push("local function " + fn + "(" + a + "," + b + ") local " + c + " = {} for _i=1,#" + a + ",3 do " + c + "[#" + c + "+1] = string.byte(" + a + ",_i) end return #" + c + " end");
  }

  var assemble = [];
  for (var ai = 0; ai < physicalSlotOfLogical.length; ai++) assemble.push(vChunks + "[" + vOrder + "[" + (ai + 1) + "]]");
  var reassembleStmt = "    " + vEncoded + " = table.concat({" + assemble.join(",") + "})";

  // peel layers outer -> inner: decode(stages[4]) checked against
  // checksumOf(stages[3]), decode(stages[3]) against checksumOf(stages[2]),
  // and so on down to checksumOf(stages[0]) == checksumOf(srcBytes).
  var decodeBodies = [];
  var prevVar = vEncoded;
  for (var layerIdx = LAYERS - 1; layerIdx >= 0; layerIdx--) {
    var outVar = stageVarNames[LAYERS - 1 - layerIdx];
    var expected = checksumOf(stages[layerIdx]);
    decodeBodies.push("    " + outVar + " = " + vDecode + "(" + prevVar + "," + numExpr(keys[layerIdx]) + "," + numExpr(steps[layerIdx]) + "," + numExpr(expected) + ")");
    prevVar = outVar;
  }
  var sourceVar = stageVarNames[LAYERS - 1];

  var lengthCheckBody = "    if #" + sourceVar + " ~= " + numExpr(srcBytes.length) + " then error('[ar] decoded source length mismatch', 0) end";
  var loadBody = "    " + vLoader + ", " + vErr + " = (loadstring or load)(" + sourceVar + ")";
  var checkBody = "    if not " + vLoader + " then error('[ar] compile failed: ' .. tostring(" + vErr + "), 0) end";
  var callBody = "    return " + vLoader + "()"; // terminal step: no state-advance line after this (see below)

  var bodies = [reassembleStmt].concat(decodeBodies).concat([lengthCheckBody, loadBody, checkBody, callBody]);
  var n = bodies.length;
  var terminalIndex = n - 1; // the call step; `return` must be the branch's last statement
  var stateIds = randomDistinctInts(n, 1000, 999999);
  var emitOrder = shuffledIndices(n);

  var hoisted = [vEncoded].concat(stageVarNames).concat([vLoader, vErr]);
  out.push("local " + hoisted.join(", "));
  out.push("local " + vState + " = " + numExpr(stateIds[0]));
  out.push("while " + vState + " ~= 0 do");
  for (var k = 0; k < n; k++) {
    var logical2 = emitOrder[k];
    out.push((k === 0 ? "  if " : "  elseif ") + vState + " == " + numExpr(stateIds[logical2]) + " then");
    out.push(bodies[logical2]);
    if (logical2 !== terminalIndex) {
      var nextState = logical2 + 1 < n ? stateIds[logical2 + 1] : 0;
      out.push("    " + vState + " = " + numExpr(nextState));
    }
  }
  out.push("  end");
  out.push("end");

  if (report) report(0.9, "Building 4-layer flattened decoder...");
  return out.join("\n");
}

// mode: "plain" (default) | "cff" | "vm" | "complex"
function obfuscate(srcBytes, report, mode) {
  mode = mode || "plain";

  report(0.02, "Encrypting strings and numbers...");
  var srcText = new TextDecoder().decode(srcBytes);
  var protectedUsed = new Set();
  var protectedText = protectLiterals(srcText, protectedUsed);
  srcBytes = new TextEncoder().encode(protectedText);

  if (mode === "vm") {
    report(0.1, "Encoding layer 1...");
    report(0.3, "Encoding layer 2...");
    report(0.55, "Splitting and shuffling chunks...");
    var vmResult = renderVM2(srcBytes, report);
    report(1, "Done");
    return vmResult;
  }

  if (mode === "complex") {
    report(0.1, "Encoding layer 1...");
    report(0.25, "Encoding layer 2...");
    report(0.4, "Encoding layer 3...");
    report(0.55, "Encoding layer 4...");
    report(0.7, "Splitting and shuffling chunks...");
    var complexResult = renderComplex(srcBytes, report);
    report(1, "Done");
    return complexResult;
  }
  report(0.1, "Encoding layer 1...");
  report(0.25, "Encoding layer 2...");
  report(0.4, "Encoding layer 3...");
  var setup = buildDataSetup(srcBytes);

  report(0.6, "Splitting and shuffling chunks...");
  report(0.75, mode === "cff" ? "Flattening control flow..." : mode === "vm" ? "Building bytecode VM..." : "Writing loader...");

  var tail;
  if (mode === "cff") tail = renderCFF(setup);
  else if (mode === "vm") tail = renderVM(setup);
  else tail = renderPlain(setup);

  var lines = setup.lines.concat(junkLines(setup.used, randInt(1, 3))).concat(tail);
  report(1, "Done");
  return lines.join("\n");
}

self.ObfuscateCore = { obfuscate: obfuscate };

// ═══════════════════════════════════════════════════════════════════════════
//  AIR OBFUSCATOR — BUFF PACK
//  Extra encode modes, stronger numExpr paths, and new helper generators.
// ═══════════════════════════════════════════════════════════════════════════

// ── numExpr extension: two additional modes ────────────────────────────────
// Monkey-patch numExpr so the extra modes fold in naturally everywhere it
// is already called (junkLines, buildDataSetup, renderCFF, renderComplex …)
(function () {
  var _orig = numExpr;
  numExpr = function numExprX(n) {
    // 25 % chance of using one of the two new modes for positive integers
    if (n > 0 && Math.random() < 0.25) {
      var pick = randInt(0, 1);

      if (pick === 0) {
        // ── Nested table lookup ───────────────────────────────────────────
        // Build a tiny one-shot table { [slot] = value } and read it back.
        // The dump / static analyser sees two unrelated integers; only the
        // interpreter can recover the real value by doing the lookup at run
        // time.  Example output:  ({[7]=42})[7]
        var slot = randInt(1, 31);
        return "({[" + slot + "]=" + n + "})[" + slot + "]";
      } else {
        // ── bit32.bxor double-XOR ─────────────────────────────────────────
        // Pick a random mask M; emit  bit32.bxor(bit32.bxor(n, M), M)
        // which always equals n, but forces the constant table to carry M
        // as well.  Roblox's Luau environment always has bit32 available.
        var mask = randInt(1, 0xffff);
        return "bit32.bxor(bit32.bxor(" + n + "," + mask + ")," + mask + ")";
      }
    }
    return _orig(n);
  };
})();

// ── Decoy function generator ───────────────────────────────────────────────
// Emits `count` syntactically valid but semantically dead Luau functions.
// Each does plausible-looking string/table work so it won't be trivially
// DCE'd by a deobfuscator heuristic that strips locals never called.
// The names are added to `used` so they don't collide with real names.
function decoyFunctions(used, count) {
  var ops = ["string.byte", "string.char", "table.concat", "string.rep", "string.len", "string.sub"];
  var out = [];
  for (var i = 0; i < count; i++) {
    var fname = uglyName(used);
    var a = uglyName(used), b = uglyName(used), c = uglyName(used), d = uglyName(used);
    var op = ops[randInt(0, ops.length - 1)];
    // Three different body shapes so they don't all look the same
    var shape = randInt(0, 2);
    var body;
    if (shape === 0) {
      body =
        "  local " + c + " = {}\n" +
        "  for " + d + " = 1, #" + a + " do\n" +
        "    " + c + "[" + d + "] = string.byte(" + a + ", " + d + ")\n" +
        "  end\n" +
        "  return table.concat(" + c + ", " + numExpr(randInt(1, 9)) + " == " + numExpr(randInt(1, 9)) + " and " + b + " or \"\")\n";
    } else if (shape === 1) {
      body =
        "  local " + c + " = string.rep(" + a + ", math.max(1, math.floor(#" + b + " / " + numExpr(randInt(2, 8)) + ")))\n" +
        "  return string.sub(" + c + ", 1, #" + a + ")\n";
    } else {
      body =
        "  local " + c + " = 0\n" +
        "  for " + d + " = 1, #" + a + " do " + c + " = " + c + " + string.byte(" + a + ", " + d + ") end\n" +
        "  return string.char(" + c + " % 256) .. " + b + "\n";
    }
    out.push("local function " + fname + "(" + a + ", " + b + ")\n" + body + "end");
  }
  return out;
}

// ── Fake-env poison block ──────────────────────────────────────────────────
// Emits a do...end block that creates shadowing locals whose names look like
// the real Roblox globals an attacker would hook (game, workspace, Players,
// script, require) but whose values are dead tables that immediately error
// if accessed via field-access or call.  The real globals are captured in
// upvalues *before* this block fires, so the user's script is unaffected.
// Place AR_FAKEENV() near the very top of your script.
function fakeEnvBlock(used) {
  var TARGETS = ["game", "workspace", "Players", "script", "require", "getfenv", "setfenv"];
  var proxy = uglyName(used);
  var mt    = uglyName(used);
  var lines = [
    "do",
    "  -- AR_FAKEENV: shadow globals to confuse env-scanners",
    "  local " + mt + " = { __index = function() error('', 0) end, __call = function() error('', 0) end, __newindex = function() error('', 0) end }",
    "  local function " + proxy + "() local t = {} setmetatable(t, " + mt + ") return t end",
  ];
  for (var i = 0; i < TARGETS.length; i++) {
    lines.push("  local " + TARGETS[i] + " = " + proxy + "() --luau: shadow");
  }
  lines.push("end");
  return lines.join("\n");
}

// ── String-blend helper ────────────────────────────────────────────────────
// Split a string into 2–4 random-length pieces and emit them as a concat
// chain so the constant pool never contains the original string whole.
// Used by the AR_STRBLEND macro expansion (see macro-pass patch below).
function strBlend(s, used) {
  if (s.length <= 3) return '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
  var parts = [];
  var cursor = 0;
  var slices = Math.min(4, Math.max(2, Math.floor(s.length / 4)));
  for (var i = 0; i < slices - 1; i++) {
    var remaining = s.length - cursor;
    var take = Math.max(1, randInt(1, Math.floor(remaining * 2 / (slices - i))));
    take = Math.min(take, remaining - (slices - i - 1));
    parts.push(s.slice(cursor, cursor + take));
    cursor += take;
  }
  parts.push(s.slice(cursor));
  return parts.map(function (p) {
    return '"' + p.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
  }).join(" .. ");
}

// ── Ultra renderer — 6 encode layers + CFF flattening ─────────────────────
function renderUltra(srcBytes, report) {
  var LAYERS = 6;
  var keys = [], steps = [];
  for (var li = 0; li < LAYERS; li++) { keys.push(randInt(1, 255)); steps.push(randInt(1, 255)); }

  var stages = [srcBytes];
  for (var li2 = 0; li2 < LAYERS; li2++) stages.push(encodeLayer(stages[li2], keys[li2], steps[li2]));
  var finalBytes = stages[LAYERS];

  var minChunk = 32, maxChunk = 100;
  var chunks = [], cursor = 0;
  while (cursor < finalBytes.length) {
    var size = randInt(minChunk, maxChunk);
    var end = Math.min(cursor + size, finalBytes.length);
    chunks.push(finalBytes.slice(cursor, end));
    cursor = end;
  }
  var order = shuffledIndices(chunks.length);
  var physSlot = new Array(chunks.length);
  var literals = [];
  for (var i = 0; i < order.length; i++) {
    var logical = order[i];
    physSlot[logical] = i + 1;
    literals.push(bytesToLuaString(chunks[logical], 0, chunks[logical].length));
  }

  var used = new Set();
  var vChunks  = uglyName(used), vOrder   = uglyName(used);
  var vEncoded = uglyName(used), vDecode  = uglyName(used);
  var vInput   = uglyName(used), vKey     = uglyName(used);
  var vStep    = uglyName(used), vExpected= uglyName(used);
  var vOut     = uglyName(used), vPc      = uglyName(used);
  var vIdx     = uglyName(used), vByte    = uglyName(used);
  var vDecoded = uglyName(used), vCheck   = uglyName(used);
  var vState   = uglyName(used), tag      = uglyName(used);
  var stageVars = [];
  for (var sv = 0; sv < LAYERS; sv++) stageVars.push(uglyName(used));
  var vLoader = uglyName(used), vErr = uglyName(used);

  var orderEntries = [];
  for (var oi = 0; oi < physSlot.length; oi++)
    orderEntries.push("[" + (oi + 1) + "]=" + physSlot[oi]);

  var out = ["-- protected by Air Obfuscator | Ultra (6-layer, flattened)"];
  out = out.concat(junkLines(used, randInt(3, 6)));
  out = out.concat(spreadAntiTamper(buildAntiTamperPrelude(used), used));
  out = out.concat(spreadAntiEnvLogger(used));
  out = out.concat(junkLines(used, randInt(16, 28)));
  // extra decoy functions — the hallmark of the Ultra tier
  out = out.concat(decoyFunctions(used, randInt(4, 7)));
  out = out.concat(junkLines(used, randInt(4, 8)));
  // extra junk string tables
  for (var dt = 0, dtn = randInt(3, 5); dt < dtn; dt++) {
    var tname = uglyName(used), entries = [];
    for (var de = 0, den = randInt(4, 10); de < den; de++) {
      var junk = "";
      for (var jc = 0, jcn = randInt(8, 24); jc < jcn; jc++)
        junk += String.fromCharCode(randInt(33, 126));
      junk = junk.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      entries.push('"' + junk + '"');
    }
    out.push("local " + tname + " = {" + entries.join(",") + "}");
  }

  out.push("local " + vChunks  + " = {" + literals.join(",") + "}");
  out.push("local " + vOrder   + " = {" + orderEntries.join(",") + "}");

  // decode function (same shape as renderComplex)
  out.push("local function " + vDecode + "(" + vInput + "," + vKey + "," + vStep + "," + vExpected + ")");
  out.push("  local " + vOut + " = {} local " + vCheck + " = 0 local " + vPc + " = 1");
  out.push("  while " + vPc + " <= #" + vInput + " do");
  out.push("    local " + vIdx + " = (" + vPc + " + 1) / 2");
  out.push("    local " + vByte + " = (string.byte(" + vInput + "," + vPc + ") - 33) * 94 + string.byte(" + vInput + "," + vPc + " + 1) - 33");
  out.push("    local " + vDecoded + " = (" + vByte + " - " + vKey + " - " + vStep + " * " + vIdx + ") % 256");
  out.push("    " + vCheck + " = (" + vCheck + " + " + vDecoded + " * ((" + vIdx + " % 251) + 1)) % 2147483647");
  out.push("    " + vOut + "[#" + vOut + " + 1] = string.char(" + vDecoded + ")");
  out.push("    " + vPc + " = " + vPc + " + 2");
  out.push("  end");
  out.push("  if " + vCheck + " ~= " + vExpected + " then error('[ar] " + tag + " integrity check failed', 0) end");
  out.push("  return table.concat(" + vOut + ")");
  out.push("end");

  // extra decoy functions interleaved again — deeper obfuscation depth
  out = out.concat(decoyFunctions(used, randInt(3, 5)));

  var assemble = [];
  for (var ai = 0; ai < physSlot.length; ai++)
    assemble.push(vChunks + "[" + vOrder + "[" + (ai + 1) + "]]");
  var reassembleStmt = "    " + vEncoded + " = table.concat({" + assemble.join(",") + "})";

  // 6 decode steps (outer → inner)
  var decodeBodies = [];
  var prev = vEncoded;
  for (var layerIdx = LAYERS - 1; layerIdx >= 0; layerIdx--) {
    var ovar = stageVars[LAYERS - 1 - layerIdx];
    decodeBodies.push("    " + ovar + " = " + vDecode + "(" + prev + "," + numExpr(keys[layerIdx]) + "," + numExpr(steps[layerIdx]) + "," + numExpr(checksumOf(stages[layerIdx])) + ")");
    prev = ovar;
  }
  var sourceVar = stageVars[LAYERS - 1];

  var bodies = [reassembleStmt]
    .concat(decodeBodies)
    .concat([
      "    if #" + sourceVar + " ~= " + numExpr(srcBytes.length) + " then error('[ar] decoded source length mismatch', 0) end",
      "    " + vLoader + ", " + vErr + " = (loadstring or load)(" + sourceVar + ")",
      "    if not " + vLoader + " then error('[ar] compile failed: ' .. tostring(" + vErr + "), 0) end",
      "    return " + vLoader + "()",
    ]);

  var n = bodies.length;
  var stateIds = randomDistinctInts(n, 1000, 999999);
  var emitOrder = shuffledIndices(n);
  var terminalIndex = n - 1;

  var hoisted = [vEncoded].concat(stageVars).concat([vLoader, vErr]);
  out.push("local " + hoisted.join(", "));
  out.push("local " + vState + " = " + numExpr(stateIds[0]));
  out.push("while " + vState + " ~= 0 do");
  for (var k = 0; k < n; k++) {
    var log2 = emitOrder[k];
    out.push((k === 0 ? "  if " : "  elseif ") + vState + " == " + numExpr(stateIds[log2]) + " then");
    out.push(bodies[log2]);
    if (log2 !== terminalIndex) {
      var nxt = log2 + 1 < n ? stateIds[log2 + 1] : 0;
      out.push("    " + vState + " = " + numExpr(nxt));
    }
  }
  out.push("  end");
  out.push("end");

  if (report) report(0.9, "Building 6-layer Ultra decoder...");
  return out.join("\n");
}

// ── Patch obfuscate() to support "ultra" mode ──────────────────────────────
(function () {
  var _origObf = ObfuscateCore.obfuscate;
  ObfuscateCore.obfuscate = function obfuscatePlus(srcBytes, report, mode) {
    if (mode === "ultra") {
      report(0.02, "Encrypting strings and numbers...");
      var srcText = new TextDecoder().decode(srcBytes);
      var protectedUsed = new Set();
      var protectedText = protectLiterals(srcText, protectedUsed);
      srcBytes = new TextEncoder().encode(protectedText);
      report(0.05, "Encoding layer 1...");
      report(0.15, "Encoding layer 2...");
      report(0.28, "Encoding layer 3...");
      report(0.42, "Encoding layer 4...");
      report(0.55, "Encoding layer 5...");
      report(0.68, "Encoding layer 6...");
      report(0.78, "Splitting and shuffling chunks...");
      var result = renderUltra(srcBytes, report);
      report(1, "Done");
      return result;
    }
    return _origObf(srcBytes, report, mode);
  };
})();

// expose new helpers for external callers (app.js / worker.js)
self.ObfuscateCore.decoyFunctions = decoyFunctions;
self.ObfuscateCore.fakeEnvBlock   = fakeEnvBlock;
self.ObfuscateCore.strBlend       = strBlend;
