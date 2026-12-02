// ═══════════════════════════════════════════════════════════════════════════
//  Air Obfuscator — compiler.js
//  Source-level macro + attribute compiler.  Runs BEFORE obfuscate-core.js.
//
//  Pipeline:
//    raw Luau source
//      → AttributePass.apply()   (AR_ATTRIBUTES per-function instrumentation)
//      → MacroPass.apply()       (all AR_ macro expansions)
//      → obfuscate()             (encode / VM / CFF)
//
//  This file is a full JS port of macro-pass.lua + ar-attributes.lua so the
//  entire pipeline runs client-side in the browser worker with no Lua runtime.
// ═══════════════════════════════════════════════════════════════════════════

"use strict";

// ── Shared helpers ────────────────────────────────────────────────────────────

function _ri(lo, hi) { return Math.floor(Math.random() * (hi - lo + 1)) + lo; }

function _charCall(cp) { return "string.char(" + cp + ")"; }

function _strAsCharConcat(s) {
  var parts = [];
  for (var i = 0; i < s.length; i++) parts.push(_charCall(s.charCodeAt(i)));
  return "table.concat({" + parts.join(",") + "})";
}

function _xorHash(s) {
  var h = 0;
  for (var i = 0; i < s.length; i++) h = (h ^ s.charCodeAt(i)) >>> 0;
  return h;
}

// ── Line counter ──────────────────────────────────────────────────────────────

function _lineAt(src, pos) {
  var n = 1;
  for (var i = 0; i < Math.min(pos, src.length); i++)
    if (src[i] === "\n") n++;
  return n;
}

// ── Unique name generator (simple counter, different prefix from obf-core) ────

var _nameCounter = 0;
function _uname() {
  _nameCounter++;
  return "_ac" + _nameCounter.toString(16).padStart(4, "0");
}

// ═══════════════════════════════════════════════════════════════════════════
//  MACRO GENERATORS
// ═══════════════════════════════════════════════════════════════════════════

// ── AR_ANTIHOOK / AR_ANTIHOOK_SILENT ─────────────────────────────────────────
var _ISEXEC = [
  "local _ar_isexec = (type(isexecutorclosure) == 'function' and isexecutorclosure)",
  "  or (type(iscclosure) == 'function' and function(f) return not iscclosure(f) end)",
  "  or nil",
].join("\n");

function _antihook(msg, silent) {
  var errLine = silent
    ? "    -- AR_ANTIHOOK_SILENT: set _ar_hook_clean before returning"
    : "    error(" + (msg ? '"' + msg.replace(/"/g, '\\"') + '"' : '"[ar] integrity check failed: hooked function detected"') + ", 0)";
  return [
    "do",
    _ISEXEC,
    "if _ar_isexec then",
    "  local _ar_ok = true",
    "  for _, _ar_f in ipairs({ string.byte, string.char, tostring, pcall, error }) do",
    "    if _ar_isexec(_ar_f) then _ar_ok = false break end",
    "  end",
    "  if not _ar_ok then",
    errLine,
    "  end",
    "end",
    "end",
  ].join("\n");
}

// ── AR_ANTIDUMP ───────────────────────────────────────────────────────────────
function _antidump() {
  var noise = [];
  for (var i = 0; i < _ri(6, 12); i++) noise.push(_charCall(_ri(33, 126)));
  var da = _ri(100, 9999), db = _ri(2, 15);
  var tc = "table.concat";
  var tcParts = [];
  for (var i = 0; i < tc.length; i++) {
    var d = _ri(1, 20);
    tcParts.push("string.char(" + (tc.charCodeAt(i) + d) + " - " + d + ")");
  }
  return [
    "do",
    "  -- AR_ANTIDUMP: constants hidden from dumpers",
    "  local _ad_sc  = " + _strAsCharConcat("string"),
    "  local _ad_tb  = " + _strAsCharConcat("table"),
    "  local _ad_pc  = " + _strAsCharConcat("pcall"),
    "  local _ad_er  = " + _strAsCharConcat("error"),
    "  local _ad_noise = table.concat({" + noise.join(",") + "})",
    "  local _ad_dead = math.floor(math.random() * 0 + " + da + " * " + db + " * 0)",
    "  local _ad_tc2 = table.concat({" + tcParts.join(",") + "})",
    "  local _ad_ok = (_ad_sc ~= nil) and (_ad_tb ~= nil) and (_ad_pc ~= nil)",
    "  if not _ad_ok then error(" + _strAsCharConcat("[ar] anti-dump guard: primitive mismatch") + ", 0) end",
    "  _ = _ad_noise _ = _ad_dead _ = _ad_tc2",
    "end",
  ].join("\n");
}

// ── AR_FAKEENV ────────────────────────────────────────────────────────────────
var _FE_TARGETS = ["game","workspace","Players","script","require","getfenv","setfenv"];
function _fakeenv() {
  var lines = [
    "do",
    "  -- AR_FAKEENV: shadow globals to confuse env-scanners",
    "  local _fe_mt = {",
    "    __index    = function() error('', 0) end,",
    "    __call     = function() error('', 0) end,",
    "    __newindex = function() error('', 0) end,",
    "  }",
    "  local function _fe_proxy() local t = {} setmetatable(t, _fe_mt) return t end",
  ];
  for (var i = 0; i < _FE_TARGETS.length; i++)
    lines.push("  local " + _FE_TARGETS[i] + " = _fe_proxy() --luau: shadow");
  lines.push("end");
  return lines.join("\n");
}

// ── AR_TRUSTCHECK ─────────────────────────────────────────────────────────────
function _trustcheck() {
  var id = _ri(1000, 9999);
  return [
    "do",
    "  -- AR_TRUSTCHECK: upvalue identity check",
    "  local _tc_ref_mt = math.type",
    "  local _tc_ref_tm = table.move",
    "  local _tc_ref_sf = string.format",
    "  local _tc_ok = true",
    "  if type(getfenv) == 'function' then",
    "    local _tc_env = getfenv(0)",
    "    _tc_ok = _tc_ok",
    "      and (_tc_env.math   and _tc_env.math.type     == _tc_ref_mt)",
    "      and (_tc_env.table  and _tc_env.table.move    == _tc_ref_tm)",
    "      and (_tc_env.string and _tc_env.string.format == _tc_ref_sf)",
    "  end",
    "  if not _tc_ok then error('[ar] trust check " + id + " failed', 0) end",
    "end",
  ].join("\n");
}

// ── AR_HASHCHECK ──────────────────────────────────────────────────────────────
function _hashcheck() {
  var sentinel = "AR_HASHCHECK_SENTINEL_" + _ri(10000, 99999);
  var expected = _xorHash(sentinel);
  var id = _ri(1000, 9999);
  return [
    "do",
    "  -- AR_HASHCHECK: runtime xor hash guard",
    "  local _hc_s = " + _strAsCharConcat(sentinel),
    "  local _hc_h = 0",
    "  for _hc_i = 1, #_hc_s do",
    "    _hc_h = bit32.bxor(_hc_h, string.byte(_hc_s, _hc_i))",
    "  end",
    "  if _hc_h ~= " + expected + " then error('[ar] hash check " + id + " failed', 0) end",
    "end",
  ].join("\n");
}

// ── AR_DEADBLOCK ──────────────────────────────────────────────────────────────
function _deadblock() {
  var a = _ri(1, 999), b = _ri(1000, 9999);
  var ds = _strAsCharConcat("dead_" + _ri(100, 999));
  return [
    "do",
    "  -- AR_DEADBLOCK: unreachable branch",
    "  if math.huge < " + a + " and math.huge < " + b + " then",
    "    local _db_s = " + ds,
    "    local _db_t = {}",
    "    for _db_i = 1, #_db_s do _db_t[_db_i] = string.byte(_db_s, _db_i) end",
    "    error(table.concat(_db_t), 0)",
    "  end",
    "end",
  ].join("\n");
}

// ── AR_BOGOSPIN ───────────────────────────────────────────────────────────────
function _bogospin(n) {
  n = Math.min(Math.max(Math.floor(n || 4), 1), 32);
  var acc = "_bs_acc_" + _ri(100, 999), it = "_bs_i_" + _ri(100, 999);
  var seed = _ri(1, 255);
  return [
    "do",
    "  -- AR_BOGOSPIN: junk work loop (" + n + " iters)",
    "  local " + acc + " = " + seed,
    "  for " + it + " = 1, " + n + " do",
    "    " + acc + " = bit32.bxor(" + acc + ", " + it + " * " + _ri(1, 7) + ")",
    "    " + acc + " = " + acc + " % 256",
    "  end",
    "  _ = " + acc,
    "end",
  ].join("\n");
}

// ── AR_DEADFUNC ───────────────────────────────────────────────────────────────
var _dfShapes = [
  function(a,b,c,d){ return "  local "+c+"=0\n  for "+d+"=1,#"+a+" do\n    "+c+"="+c+"+string.byte("+a+","+d+")\n  end\n  return string.char("+c+"%256).."+b; },
  function(a,b,c,_){ return "  local "+c+"=string.rep("+a+",math.max(1,math.floor(#"+b+"/3)))\n  return string.sub("+c+",1,#"+a+")"; },
  function(a,b,c,d){ return "  local "+c+"={}\n  for "+d+"=1,#"+a+" do\n    "+c+"["+d+"]=string.byte("+a+","+d+")\n  end\n  return table.concat("+c+").."+b; },
  function(a,b,c,d){ return "  local "+c+"=0\n  for "+d+"=1,#"+a+" do\n    "+c+"=bit32.bxor("+c+",string.byte("+a+","+d+"))\n  end\n  return string.char("+c+")..string.sub("+b+",1,1)"; },
];
var _dfCounter = 0;
function _deadfunc(count) {
  count = Math.min(Math.max(Math.floor(count || 1), 1), 8);
  var out = [];
  for (var i = 0; i < count; i++) {
    _dfCounter++;
    var fn="_df"+_dfCounter, a="_dfa"+_dfCounter, b="_dfb"+_dfCounter;
    var c="_dfc"+_dfCounter, d="_dfd"+_dfCounter;
    var shape = _dfShapes[i % _dfShapes.length];
    out.push("local function "+fn+"("+a+","+b+")\n"+shape(a,b,c,d)+"\nend");
  }
  return out.join("\n");
}

// ── AR_STRBLEND ───────────────────────────────────────────────────────────────
function _strblend(s) {
  if (s.length <= 3) return '"' + s + '"';
  var pieces = [], cursor = 0;
  var slices = Math.min(4, Math.max(2, Math.floor(s.length / 4)));
  for (var i = 0; i < slices - 1; i++) {
    var remaining = s.length - cursor;
    var take = Math.max(1, Math.floor(remaining * 2 / (slices - i)));
    take = Math.min(take, remaining - (slices - i - 1));
    pieces.push('"' + s.slice(cursor, cursor + take) + '"');
    cursor += take;
  }
  pieces.push('"' + s.slice(cursor) + '"');
  return pieces.join(" .. ");
}

// ── AR_WATERMARK ──────────────────────────────────────────────────────────────
function _watermark(tag) {
  tag = tag || ("AR_WM_" + _ri(10000, 99999));
  var key = _ri(1, 127);
  var encoded = [];
  for (var i = tag.length - 1; i >= 0; i--)
    encoded.push((tag.charCodeAt(i) ^ key) & 0xff);
  var id = _ri(1000, 9999);
  return [
    "do",
    "  -- AR_WATERMARK: encoded tag (key=" + key + ", reversed)",
    "  local _wm_k = " + key,
    "  local _wm_t = {" + encoded.join(",") + "}",
    "  local _wm_r = {}",
    "  for _wm_i = #_wm_t, 1, -1 do",
    "    _wm_r[#_wm_r + 1] = string.char(bit32.bxor(_wm_t[_wm_i], _wm_k))",
    "  end",
    "  local _wm_s = table.concat(_wm_r)",
    "  if _wm_s ~= _wm_s then error('[ar] watermark " + id + " corrupted', 0) end",
    "  _ = _wm_s",
    "end",
  ].join("\n");
}

// ── AR_SCOPELOCK ──────────────────────────────────────────────────────────────
function _scopelock() {
  var id = _ri(1000, 9999);
  return [
    "do",
    "  -- AR_SCOPELOCK: upvalue identity chain lock",
    "  local _sl_sb = string.byte",
    "  local _sl_sc = string.char",
    "  local _sl_tc = table.concat",
    "  local _sl_probe = _sl_sc(65)  -- 'A'",
    "  local _sl_ok = (_sl_sb(_sl_probe, 1) == 65)",
    "    and (_sl_tc({_sl_sc(66), _sl_sc(67)}) == 'BC')",
    "  if not _sl_ok then error('[ar] scope lock " + id + " failed', 0) end",
    "  if _sl_sb ~= string.byte or _sl_sc ~= string.char or _sl_tc ~= table.concat then",
    "    error('[ar] scope lock " + id + " identity mismatch', 0)",
    "  end",
    "end",
  ].join("\n");
}

// ── AR_ANTI_ENVLOGGER ─────────────────────────────────────────────────────────
var _EL_PROBES = [
  // 1 movement direction coherence
  ["local lp=game:GetService('Players').LocalPlayer","local char=lp.Character or lp.CharacterAdded:Wait()","local root=char:WaitForChild('HumanoidRootPart')","local hum=char:WaitForChild('Humanoid')","local rs=game:GetService('RunService')","local lastPos=root.Position local elapsed=0 local mismatch=0","repeat rs.Heartbeat:Wait()","  local cur=root.Position local delta=cur-lastPos local md=hum.MoveDirection","  if md.Magnitude>0.1 and delta.Magnitude>0.01 then","    local mdf=Vector3.new(md.X,0,md.Z).Unit local df=Vector3.new(delta.X,0,delta.Z).Unit","    if mdf:Dot(df)<0.5 then mismatch+=1 end","  end","  lastPos=cur elapsed+=1","until elapsed>60","if mismatch>10 then _ar_el_err() end"],
  // 2 ping validity
  ["local lp=game:GetService('Players').LocalPlayer","local rs=game:GetService('RunService')","local samples={} local elapsed=0","repeat rs.Heartbeat:Wait()","  local ping=lp:GetNetworkPing()*1000","  table.insert(samples,ping) elapsed+=1","until elapsed>60","if #samples==0 then _ar_el_err() end","local mn=math.huge local mx=-math.huge local tot=0","for _,v in ipairs(samples) do","  if v<0 or v>10000 then _ar_el_err() end","  if v<mn then mn=v end if v>mx then mx=v end tot+=v","end","if mn<=0 or mx<=0 then _ar_el_err() end","local avg=tot/#samples if avg<=0 then _ar_el_err() end"],
  // 3 health round-trip
  ["local lp=game:GetService('Players').LocalPlayer","local char=lp.Character or lp.CharacterAdded:Wait()","local hum=char:WaitForChild('Humanoid')","local maxH=hum.MaxHealth","if maxH<=0 or type(maxH)~='number' then _ar_el_err() end","local curH=hum.Health","if curH<=0 or curH>maxH or type(curH)~='number' then _ar_el_err() end","hum.Health=maxH task.wait(0.1)","if hum.Health~=maxH then _ar_el_err() end"],
  // 4 AssemblyCenterOfMass proximity
  ["local lp=game:GetService('Players').LocalPlayer","local char=lp.Character or lp.CharacterAdded:Wait()","local root=char:WaitForChild('HumanoidRootPart')","local rs=game:GetService('RunService')","local samples=0 local matched=0","repeat rs.Heartbeat:Wait()","  local com=root.AssemblyCenterOfMass","  if typeof(com)~='Vector3' then _ar_el_err() end","  if (com-root.Position).Magnitude<20 then matched+=1 end","  samples+=1","until samples>60","if matched==0 or matched/samples<0.8 then _ar_el_err() end"],
  // 5 physics gravity fall
  ["local p=Instance.new('Part')","p.Anchored=false p.Size=Vector3.new(2,2,2)","p.CFrame=CFrame.new(0,50,0) p.CanCollide=true p.Parent=workspace","local sy=p.Position.Y local el=0","repeat game:GetService('RunService').Heartbeat:Wait() el+=1","until p.Position.Y<sy-5 or el>600","if p.Position.Y>=sy-5 then p:Destroy() _ar_el_err() end","p:Destroy()"],
  // 6 ScreenGui AbsoluteSize
  ["local sg=Instance.new('ScreenGui') sg.ResetOnSpawn=false","sg.Parent=game:GetService('Players').LocalPlayer.PlayerGui","local fr=Instance.new('Frame') fr.Size=UDim2.new(1,0,1,0) fr.Parent=sg","task.wait(0.1)","local abs=fr.AbsoluteSize","if abs.X<=0 or abs.Y<=0 or abs.X<100 or abs.Y<100 then sg:Destroy() _ar_el_err() end","sg:Destroy()"],
  // 7 viewport size + input device
  ["local uis=game:GetService('UserInputService')","local vp=workspace.CurrentCamera.ViewportSize","if vp.X<=0 or vp.Y<=0 or vp.X<100 or vp.Y<100 then _ar_el_err() end","if not uis.KeyboardEnabled and not uis.TouchEnabled and not uis.GamepadEnabled then _ar_el_err() end"],
  // 8 TweenService midpoint
  ["local ts=game:GetService('TweenService')","local obj=Instance.new('NumberValue') obj.Value=0 obj.Parent=workspace","local tw=ts:Create(obj,TweenInfo.new(1,Enum.EasingStyle.Linear,Enum.EasingDirection.In),{Value=1})","tw:Play() task.wait(0.5)","local mid=obj.Value","if mid<=0 or mid>=1 or mid<0.3 or mid>0.7 then obj:Destroy() _ar_el_err() end","tw.Completed:Wait() if obj.Value~=1 then obj:Destroy() _ar_el_err() end","obj:Destroy()"],
  // 9 camera CFrame/FOV sanity
  ["local cam=workspace.CurrentCamera","if typeof(cam.CFrame)~='CFrame' then _ar_el_err() end","if cam.CFrame.Position==Vector3.new(0,0,0) then _ar_el_err() end","if cam.FieldOfView<=0 or cam.FieldOfView>120 then _ar_el_err() end"],
  // 10 AssemblyMass proportionality
  ["local p1=Instance.new('Part') p1.Anchored=false p1.Size=Vector3.new(2,2,2) p1.Parent=workspace","local p2=Instance.new('Part') p2.Anchored=false p2.Size=Vector3.new(4,4,4) p2.Parent=workspace","task.wait(0.1)","local m1=p1.AssemblyMass local m2=p2.AssemblyMass","if m1<=0 or m2<=0 or m2<=m1 then p1:Destroy() p2:Destroy() _ar_el_err() end","local ratio=m2/m1 if ratio<3 or ratio>9 then p1:Destroy() p2:Destroy() _ar_el_err() end","p1:Destroy() p2:Destroy()"],
  // 11 Raycast surface normal sign
  ["local cam=workspace.CurrentCamera","local params=RaycastParams.new() params.FilterType=Enum.RaycastFilterType.Exclude","params.FilterDescendantsInstances={game:GetService('Players').LocalPlayer.Character}","local res=workspace:Raycast(cam.CFrame.Position,Vector3.new(0,-1000,0),params)","if res==nil then _ar_el_err() end","if res.Normal.Y<=0 or res.Distance<=0 then _ar_el_err() end"],
  // 12 walk-speed cap
  ["local lp=game:GetService('Players').LocalPlayer","local char=lp.Character or lp.CharacterAdded:Wait()","local root=char:WaitForChild('HumanoidRootPart')","local hum=char:WaitForChild('Humanoid')","local rs=game:GetService('RunService')","local lastPos=root.Position local elapsed=0 local detected=false","repeat local dt=rs.Heartbeat:Wait()","  local delta=(root.Position-lastPos).Magnitude","  if delta>(hum.WalkSpeed+10)*dt then detected=true end","  lastPos=root.Position elapsed+=1","until elapsed>60","if detected then _ar_el_err() end"],
  // 13 camera-to-character proximity
  ["local lp=game:GetService('Players').LocalPlayer","local char=lp.Character or lp.CharacterAdded:Wait()","local root=char:WaitForChild('HumanoidRootPart')","local cam=workspace.CurrentCamera","local rs=game:GetService('RunService')","local s=0 local m=0","repeat rs.Heartbeat:Wait()","  if (cam.CFrame.Position-root.Position).Magnitude<50 then m+=1 end s+=1","until s>60","if m/s<0.8 then _ar_el_err() end","if cam.CameraSubject==nil or not cam.CameraSubject:IsDescendantOf(char) then _ar_el_err() end"],
];

function _antiEnvLogger() {
  var count = Math.min(_EL_PROBES.length, _ri(4, 8));
  // fisher-yates shuffle indices
  var idx = _EL_PROBES.map(function(_,i){return i;});
  for (var i = idx.length - 1; i > 0; i--) {
    var j = _ri(0, i); var t = idx[i]; idx[i] = idx[j]; idx[j] = t;
  }
  var lines = [
    "do -- AR_ANTI_ENVLOGGER",
    "  local function _ar_el_err() error('[ar] env check failed', 0) end",
  ];
  for (var pi = 0; pi < count; pi++) {
    var probe = _EL_PROBES[idx[pi]];
    var okV = "_ar_el_ok_" + pi;
    lines.push("  local " + okV + " = pcall(function()");
    for (var li = 0; li < probe.length; li++) lines.push("    " + probe[li]);
    lines.push("  end)");
    lines.push("  _ = " + okV);
  }
  lines.push("end");
  return lines.join("\n");
}

// ═══════════════════════════════════════════════════════════════════════════
//  ATTRIBUTE PASS  (AR_ATTRIBUTES(...) per-function instrumentation)
// ═══════════════════════════════════════════════════════════════════════════

var _PRESET = {
  fast:     { vm: "none",  guards: [] },
  balanced: { vm: "light", guards: ["hook_silent"] },
  secure:   { vm: "heavy", guards: ["hook", "scope", "trust"] },
};

function _parseAttrs(raw) {
  var cfg = {
    vm: null, guards: {}, encrypt: false, encKey: null,
    inline: false, noupvals: false, unroll: false,
    deadcode: 0, spin: 0,
  };
  var pos = 0;
  while (pos < raw.length) {
    // skip whitespace and commas
    var ws = raw.slice(pos).match(/^[\s,]+/);
    if (ws) { pos += ws[0].length; }
    if (pos >= raw.length) break;
    // read identifier (must start with uppercase for AR_ tokens)
    var id = raw.slice(pos).match(/^([A-Z][A-Z0-9_]*)/);
    if (!id) { pos++; continue; }
    pos += id[1].length;
    var ident = id[1];
    // optional (arg)
    var arg = null;
    var argM = raw.slice(pos).match(/^\s*\(([^)]*)\)/);
    if (argM) { arg = argM[1].trim(); pos += argM[0].length; }

    if      (ident === "AR_FAST")             { var p=_PRESET.fast;     cfg.vm=p.vm; p.guards.forEach(function(g){cfg.guards[g]=true;}); }
    else if (ident === "AR_BALANCED")         { var p=_PRESET.balanced;  cfg.vm=p.vm; p.guards.forEach(function(g){cfg.guards[g]=true;}); }
    else if (ident === "AR_SECURE")           { var p=_PRESET.secure;    cfg.vm=p.vm; p.guards.forEach(function(g){cfg.guards[g]=true;}); }
    else if (ident === "AR_ENCRYPT")          { cfg.encrypt = true; }
    else if (ident === "AR_ENCRYPT_KEY")      { cfg.encrypt = true; cfg.encKey = arg || ("key_"+_ri(1000,9999)); }
    else if (ident === "AR_VM_NONE")          { cfg.vm = "none"; }
    else if (ident === "AR_VM_LIGHT")         { cfg.vm = "light"; }
    else if (ident === "AR_VM_HEAVY")         { cfg.vm = "heavy"; }
    else if (ident === "AR_GUARD_HOOK")       { cfg.guards["hook"] = true; }
    else if (ident === "AR_GUARD_HOOK_SILENT"){ cfg.guards["hook_silent"] = true; }
    else if (ident === "AR_GUARD_ENV")        { cfg.guards["env"] = true; }
    else if (ident === "AR_GUARD_TRUST")      { cfg.guards["trust"] = true; }
    else if (ident === "AR_GUARD_SCOPE")      { cfg.guards["scope"] = true; }
    else if (ident === "AR_INLINE")           { cfg.inline = true; }
    else if (ident === "AR_NO_UPVALUES")      { cfg.noupvals = true; }
    else if (ident === "AR_UNROLL")           { cfg.unroll = true; }
    else if (ident === "AR_DEADCODE")         { cfg.deadcode = Math.min(parseInt(arg)||1, 4); }
    else if (ident === "AR_SPIN")             { cfg.spin = Math.min(parseInt(arg)||4, 32); }
  }
  return cfg;
}

// Guard block generators for attribute injection
function _guardAntihook(silent) {
  var msg = silent
    ? "    -- AR_GUARD_HOOK_SILENT"
    : "    error('[ar] hook detected in protected function', 0)";
  return [
    "  do",
    "  local _ar_isexec = (type(isexecutorclosure)=='function' and isexecutorclosure)",
    "    or (type(iscclosure)=='function' and function(f) return not iscclosure(f) end) or nil",
    "  if _ar_isexec then",
    "    local _ag_ok=true",
    "    for _,_f in ipairs({string.byte,string.char,tostring,pcall,error}) do",
    "      if _ar_isexec(_f) then _ag_ok=false break end",
    "    end",
    "    if not _ag_ok then",
    msg,
    "    end",
    "  end",
    "  end",
  ].join("\n");
}

function _guardFakeenv() {
  var t = ["game","workspace","Players","script","require","getfenv","setfenv"];
  var ls = [
    "  do",
    "    local _fe_mt={__index=function()error('',0)end,__call=function()error('',0)end,__newindex=function()error('',0)end}",
    "    local function _fe_p() local t={} setmetatable(t,_fe_mt) return t end",
  ];
  t.forEach(function(n){ ls.push("    local "+n+"=_fe_p()"); });
  ls.push("  end");
  return ls.join("\n");
}

function _guardTrust() {
  var id = _ri(1000,9999);
  return [
    "  do",
    "    local _tc_mt=math.type local _tc_tm=table.move local _tc_sf=string.format",
    "    local _tc_ok=true",
    "    if type(getfenv)=='function' then",
    "      local _e=getfenv(0)",
    "      _tc_ok=_tc_ok and(_e.math and _e.math.type==_tc_mt)",
    "        and(_e.table and _e.table.move==_tc_tm)",
    "        and(_e.string and _e.string.format==_tc_sf)",
    "    end",
    "    if not _tc_ok then error('[ar] trust "+id+"',0) end",
    "  end",
  ].join("\n");
}

function _guardScope() {
  var id = _ri(1000,9999);
  return [
    "  do",
    "    local _sb=string.byte local _sc=string.char local _tc=table.concat",
    "    local _ok=(_sb(_sc(65),1)==65) and(_tc({_sc(66),_sc(67)})=='BC')",
    "    if not _ok then error('[ar] scope "+id+"',0) end",
    "    if _sb~=string.byte or _sc~=string.char or _tc~=table.concat then",
    "      error('[ar] scope identity "+id+"',0)",
    "    end",
    "  end",
  ].join("\n");
}

function _guardSpin(n) {
  n = Math.min(Math.max(n||4,1),32);
  var acc="_bsa"+_ri(100,999), it="_bsi"+_ri(100,999);
  return [
    "  do",
    "    local "+acc+"="+_ri(1,255),
    "    for "+it+"=1,"+n+" do",
    "      "+acc+"=bit32.bxor("+acc+","+it+"*"+_ri(1,7)+")",
    "      "+acc+"="+acc+"%256",
    "    end",
    "    _="+acc,
    "  end",
  ].join("\n");
}

function _encKeyWatermark(key) {
  var k = _ri(1,127);
  var enc = [];
  for (var i = key.length-1; i >= 0; i--) enc.push((key.charCodeAt(i)^k)&0xff);
  var id = _ri(1000,9999);
  return [
    "  do -- AR_ENCRYPT_KEY watermark",
    "    local _ek_k="+k,
    "    local _ek_t={"+enc.join(",")+"}",
    "    local _ek_r={} for _ek_i=#_ek_t,1,-1 do _ek_r[#_ek_r+1]=string.char(bit32.bxor(_ek_t[_ek_i],_ek_k)) end",
    "    local _ek_s=table.concat(_ek_r)",
    "    if _ek_s~=_ek_s then error('[ar] ek "+id+"',0) end",
    "    _=_ek_s",
    "  end",
  ].join("\n");
}

// Find the matching "end" of a function starting at funcHeaderEnd
function _findFunctionEnd(src, funcHeaderEnd) {
  var depth = 1, i = funcHeaderEnd, len = src.length;
  while (i < len && depth > 0) {
    if (src[i] === "-" && src[i+1] === "-") {
      var nl = src.indexOf("\n", i+2); i = nl < 0 ? len : nl+1; continue;
    }
    if (src[i] === '"' || src[i] === "'") {
      var q = src[i]; i++;
      while (i < len) {
        if (src[i] === "\\") { i+=2; continue; }
        if (src[i] === q) { i++; break; }
        i++;
      }
      continue;
    }
    var kw = src.slice(i).match(/^([a-z]+)/);
    if (kw) {
      var k = kw[1];
      if (k==="function"||k==="do"||k==="if"||k==="for"||k==="while"||k==="repeat") depth++;
      else if (k==="end") { depth--; if(depth===0){return i+3;} }
      else if (k==="until") depth--;
      i += Math.max(1,k.length);
    } else {
      i++;
    }
  }
  return i;
}

// Emit instrumented function given config + header + body
function _emitWrapped(cfg, header, body) {
  var lines = [];
  if (cfg.vm === "none")  lines.push("-- @AR_VM:none");
  if (cfg.vm === "light") lines.push("-- @AR_VM:light");
  if (cfg.vm === "heavy") lines.push("-- @AR_VM:heavy");
  if (cfg.noupvals)       lines.push("-- @AR_NO_UPVALUES");
  if (cfg.unroll)         lines.push("-- @AR_UNROLL");
  if (cfg.encrypt)        lines.push("-- @AR_ENCRYPT");
  if (cfg.deadcode > 0)   lines.push(_deadfunc(cfg.deadcode));
  lines.push(header);
  if (cfg.guards["hook"])        lines.push(_guardAntihook(false));
  else if (cfg.guards["hook_silent"]) lines.push(_guardAntihook(true));
  if (cfg.guards["env"])         lines.push(_guardFakeenv());
  if (cfg.guards["trust"])       lines.push(_guardTrust());
  if (cfg.guards["scope"])       lines.push(_guardScope());
  if (cfg.spin > 0)              lines.push(_guardSpin(cfg.spin));
  if (cfg.encKey)                lines.push(_encKeyWatermark(cfg.encKey));
  lines.push(body);
  lines.push("end");
  return lines.join("\n");
}

// ── AttributePass.apply ───────────────────────────────────────────────────────
var AttributePass = {
  apply: function(src) {
    var out = [], cursor = 0;
    // AR_ATTRIBUTES pattern — match the whole (...) block
    var pat = /AR_ATTRIBUTES\s*(\()/g, m;
    pat.lastIndex = 0;
    while ((m = pat.exec(src)) !== null) {
      var attrStart = m.index;
      // find closing paren (balanced)
      var depth = 1, i = m.index + m[0].length;
      while (i < src.length && depth > 0) {
        if (src[i]==="(") depth++;
        else if (src[i]===")") depth--;
        i++;
      }
      var attrEnd = i; // position after the closing ")"
      var rawAttrs = src.slice(m.index + m[0].length, i - 1);
      var cfg = _parseAttrs(rawAttrs);

      // find function header immediately after (allow blank lines/comments)
      var after = src.slice(attrEnd);
      var gapM = after.match(/^([\s\n]*)/);
      var gap = gapM ? gapM[1] : "";
      var afterGap = after.slice(gap.length);
      var hdrM = afterGap.match(/^((local\s+)?function\s+[\w.:]+\s*\([^)]*\))/);
      if (!hdrM) {
        // no function found — emit as-is with comment
        out.push(src.slice(cursor, attrStart));
        out.push("-- [AR_ATTRIBUTES: no function found]");
        cursor = attrEnd;
        pat.lastIndex = cursor;
        continue;
      }
      var header = hdrM[1];
      var bodyStart = attrEnd + gap.length + header.length;
      var funcEnd = _findFunctionEnd(src, bodyStart);
      var body = src.slice(bodyStart, funcEnd - 3); // strip trailing "end"

      out.push(src.slice(cursor, attrStart));
      out.push(gap);
      out.push(_emitWrapped(cfg, header, body));
      cursor = funcEnd;
      pat.lastIndex = cursor;
    }
    out.push(src.slice(cursor));
    return out.join("");
  }
};

// ═══════════════════════════════════════════════════════════════════════════
//  MACRO PASS
// ═══════════════════════════════════════════════════════════════════════════

var MacroPass = {
  apply: function(src) {
    // 0. Attribute pass first
    src = AttributePass.apply(src);

    // 1. Fold AR_OBFUSCATED branches
    var changed = true, guard = 0;
    while (changed && guard++ < 50) {
      changed = false;
      var r;
      // if not AR_OBFUSCATED then X else Y end → Y
      r = src.match(/if\s+not\s+AR_OBFUSCATED\s+then([\s\S]*?)else([\s\S]*?)end/);
      if (r) { src = src.replace(r[0], r[2]); changed = true; continue; }
      r = src.match(/if\s+not\s+AR_OBFUSCATED\s+then([\s\S]*?)end/);
      if (r) { src = src.replace(r[0], ""); changed = true; continue; }
      // if AR_OBFUSCATED then X else Y end → X
      r = src.match(/if\s+AR_OBFUSCATED\s+then([\s\S]*?)else([\s\S]*?)end/);
      if (r) { src = src.replace(r[0], r[1]); changed = true; continue; }
      r = src.match(/if\s+AR_OBFUSCATED\s+then([\s\S]*?)end/);
      if (r) { src = src.replace(r[0], r[1]); changed = true; continue; }
    }

    // 2. AR_LINE → line number
    src = src.replace(/AR_LINE(?!\s*\()/g, function(m, offset) {
      return String(_lineAt(src, offset));
    });

    // 3. AR_OBFUSCATED → true
    src = src.replace(/\bAR_OBFUSCATED\b/g, "true");

    // 4. AR_ENCSTR("…") → "…"
    src = src.replace(/AR_ENCSTR\s*\(\s*(['"])(.*?)\1\s*\)/g, function(_,q,body){ return q+body+q; });

    // 5. AR_ENCNUM(n) → n
    src = src.replace(/AR_ENCNUM\s*\(\s*([\d.]+)\s*\)/g, "$1");

    // 6. AR_OPAQUE(expr) → (expr)
    src = src.replace(/AR_OPAQUE\s*\(([^)]*)\)/g, "($1)");

    // 7. AR_CRASH() → error("e",0)
    src = src.replace(/AR_CRASH\s*\(\s*\)/g, 'error("e",0)');

    // 8. AR_DEADBLOCK()
    src = src.replace(/AR_DEADBLOCK\s*\(\s*\)/g, function(){ return _deadblock(); });

    // 9. AR_BOGOSPIN(n) / AR_BOGOSPIN()
    src = src.replace(/AR_BOGOSPIN\s*\(\s*(\d*)\s*\)/g, function(_,n){ return _bogospin(parseInt(n)||4); });

    // 10. AR_ANTIHOOK("msg") / AR_ANTIHOOK()
    src = src.replace(/AR_ANTIHOOK\s*\(\s*(['"])(.*?)\1\s*\)/g, function(_,__,msg){ return _antihook(msg,false); });
    src = src.replace(/AR_ANTIHOOK\s*\(\s*\)/g, function(){ return _antihook(null,false); });

    // 11. AR_ANTIHOOK_SILENT()
    src = src.replace(/AR_ANTIHOOK_SILENT\s*\(\s*\)/g, function(){ return _antihook(null,true); });

    // 12. AR_FAKEENV()
    src = src.replace(/AR_FAKEENV\s*\(\s*\)/g, function(){ return _fakeenv(); });

    // 13. AR_TRUSTCHECK()
    src = src.replace(/AR_TRUSTCHECK\s*\(\s*\)/g, function(){ return _trustcheck(); });

    // 14. AR_ANTIDUMP()
    src = src.replace(/AR_ANTIDUMP\s*\(\s*\)/g, function(){ return _antidump(); });

    // 15. AR_HASHCHECK()
    src = src.replace(/AR_HASHCHECK\s*\(\s*\)/g, function(){ return _hashcheck(); });

    // 16. AR_DEADFUNC(n) / AR_DEADFUNC()
    src = src.replace(/AR_DEADFUNC\s*\(\s*(\d*)\s*\)/g, function(_,n){ return _deadfunc(parseInt(n)||1); });

    // 17. AR_STRBLEND("…")
    src = src.replace(/AR_STRBLEND\s*\(\s*(['"])(.*?)\1\s*\)/g, function(_,__,body){
      return /^[\x20-\x7e]*$/.test(body) ? _strblend(body) : '"'+body+'"';
    });

    // 18. AR_WATERMARK("tag") / AR_WATERMARK()
    src = src.replace(/AR_WATERMARK\s*\(\s*(['"])(.*?)\1\s*\)/g, function(_,__,tag){ return _watermark(tag); });
    src = src.replace(/AR_WATERMARK\s*\(\s*\)/g, function(){ return _watermark(null); });

    // 19. AR_SCOPELOCK()
    src = src.replace(/AR_SCOPELOCK\s*\(\s*\)/g, function(){ return _scopelock(); });

    // 20. AR_ANTI_ENVLOGGER()
    src = src.replace(/AR_ANTI_ENVLOGGER\s*\(\s*\)/g, function(){ return _antiEnvLogger(); });

    // 21. No-op markers — strip
    src = src.replace(/AR_NO_VIRTUALIZE\s*\(\s*\)/g, "");
    src = src.replace(/AR_VIRTUALIZE\s*\(\s*\)/g, "");
    src = src.replace(/AR_JIT_MAX\s*\(\s*\)/g, "");
    src = src.replace(/AR_VM_MAX\s*\(\s*\)/g, "");

    return src;
  }
};

// ── Public API ────────────────────────────────────────────────────────────────
// Called by worker.js before passing source to obfuscate-core.js
var Compiler = {
  // Compile src (string) → expanded src (string)
  compile: function(src) {
    _nameCounter = 0; // reset per compilation
    _dfCounter = 0;
    return MacroPass.apply(src);
  },
  // For testing: expose sub-passes
  AttributePass: AttributePass,
  MacroPass: MacroPass,
};

// Works in both a Worker (self) and a plain <script> context
(typeof self !== "undefined" ? self : this).Compiler = Compiler;
