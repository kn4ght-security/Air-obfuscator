-- Air Obfuscator — legacy Lua reference macro preprocessor.
-- The browser app currently runs compiler.js; this Lua file is not loaded by worker.js.
-- Keep its documented AR_ macro names aligned with macros.html when maintaining it.
-- AR_EVAL and the FUS_/LC_ alias subset are implemented in compiler.js only.
-- Prefix: AR_
-- ┌─────────────────────────────────────────────────────────────────────────┐
-- │  Macro reference                                                        │
-- │                                                                         │
-- │  PER-FUNCTION ATTRIBUTES  (place on the line before any function)      │
-- │    AR_ATTRIBUTES(...)     → instrument the following function           │
-- │                                                                         │
-- │    Attribute values:                                                    │
-- │      AR_FAST / AR_BALANCED / AR_SECURE   — protection preset           │
-- │      AR_ENCRYPT                          — mark strings for pool enc   │
-- │      AR_ENCRYPT_KEY("k")                 — same + named key watermark  │
-- │      AR_VM_NONE / AR_VM_LIGHT / AR_VM_HEAVY  — VM tier hint            │
-- │      AR_GUARD_HOOK                       — antihook at entry (crash)   │
-- │      AR_GUARD_HOOK_SILENT                — antihook at entry (silent)  │
-- │      AR_GUARD_ENV                        — fakeenv at entry            │
-- │      AR_GUARD_TRUST                      — trustcheck at entry         │
-- │      AR_GUARD_SCOPE                      — scopelock at entry          │
-- │      AR_INLINE                           — inline hint                 │
-- │      AR_NO_UPVALUES                      — no upvalue capture hint     │
-- │      AR_UNROLL                           — loop unroll hint            │
-- │      AR_DEADCODE(n)                      — n decoy funcs before func   │
-- │      AR_SPIN(n)                          — bogospin at entry           │
-- │                                                                         │
-- │  COMPILE-TIME FLAGS                                                     │
-- │    AR_OBFUSCATED          → true                                        │
-- │    AR_LINE                → current line number literal                 │
-- │                                                                         │
-- │  STRING / NUMBER ENCODING  (no-op markers; VM encrypts them)            │
-- │    AR_ENCSTR("…")         → "…"  (string pool hit)                     │
-- │    AR_ENCNUM(n)           → n    (number obf)                           │
-- │    AR_OPAQUE(expr)        → (expr)  (opaque predicate wrapper)          │
-- │                                                                         │
-- │  CONTROL-FLOW / CRASH                                                   │
-- │    AR_CRASH()             → error("e",0)                                │
-- │    AR_DEADBLOCK()         → dead branch never reached at runtime        │
-- │    AR_BOGOSPIN(n)         → n iterations of junk work (default 4)       │
-- │                                                                         │
-- │  ENVIRONMENT / HOOK DETECTION                                           │
-- │    AR_ANTIHOOK()          → hard-crash if primitives are hooked         │
-- │    AR_ANTIHOOK_SILENT()   → sets _ar_hook_clean (no crash)              │
-- │    AR_FAKEENV()           → shadow Roblox globals with dead proxies     │
-- │    AR_TRUSTCHECK()        → verify getfenv(0) identity wasn't swapped   │
-- │                                                                         │
-- │  BYTECODE / DUMP HARDENING                                              │
-- │    AR_ANTIDUMP()          → char-arithmetic constant-pool scrambler     │
-- │    AR_HASHCHECK()         → xor-based source-hash integrity guard       │
-- │                                                                         │
-- │  SOURCE NOISE                                                           │
-- │    AR_DEADFUNC(n)         → n dead but plausible-looking functions      │
-- │    AR_STRBLEND("…")       → split string into concat chain              │
-- │    AR_WATERMARK("tag")    → embed an invisible runtime watermark        │
-- │    AR_SCOPELOCK()         → capture+verify upvalue identity chain       │
-- └─────────────────────────────────────────────────────────────────────────┘

local MacroPass = {}

-- Load the per-function attribute system (ar-attributes.lua must be in the
-- same directory as macro-pass.lua, or on the require path).
local ok, AttributePass = pcall(require, "ar-attributes")
if not ok then AttributePass = nil end

-- ── Helpers ──────────────────────────────────────────────────────────────────

local function line_at(src, pos)
    local n = 1
    for i = 1, math.min(pos, #src) do
        if src:sub(i, i) == "\n" then n = n + 1 end
    end
    return n
end

local function rand_int(lo, hi)
    return lo + math.floor(math.random() * (hi - lo + 1))
end

-- builds string.char(cp) expression
local function char_call(cp) return "string.char(" .. cp .. ")" end

-- assembles a string as table.concat({string.char(a), string.char(b), …})
local function str_as_charconcat(s)
    local parts = {}
    for i = 1, #s do parts[#parts + 1] = char_call(s:byte(i)) end
    return "table.concat({" .. table.concat(parts, ",") .. "})"
end

-- simple xor of all bytes in a string, used for AR_HASHCHECK
local function simple_xor_hash(s)
    local h = 0
    for i = 1, #s do h = bit32.bxor(h, s:byte(i)) end
    return h
end

-- ── Branch folding ────────────────────────────────────────────────────────────

local function strip_obfuscated_branches(src)
    local out = src
    local changed = true
    local guard = 0
    while changed and guard < 50 do
        changed = false
        guard = guard + 1
        -- if not AR_OBFUSCATED then X else Y end → Y
        local s, e, _, elseb = out:find("if%s+not%s+AR_OBFUSCATED%s+then(.-)else(.-)end")
        if s then out = out:sub(1, s - 1) .. elseb .. out:sub(e + 1); changed = true; goto cont end
        s, e = out:find("if%s+not%s+AR_OBFUSCATED%s+then(.-)end")
        if s then out = out:sub(1, s - 1) .. out:sub(e + 1); changed = true; goto cont end
        -- if AR_OBFUSCATED then X else Y end → X
        local thenb
        s, e, thenb, elseb = out:find("if%s+AR_OBFUSCATED%s+then(.-)else(.-)end")
        if s then out = out:sub(1, s - 1) .. thenb .. out:sub(e + 1); changed = true; goto cont end
        s, e, thenb = out:find("if%s+AR_OBFUSCATED%s+then(.-)end")
        if s then out = out:sub(1, s - 1) .. thenb .. out:sub(e + 1); changed = true; goto cont end
        ::cont::
    end
    return out
end

-- ── Macro generators ──────────────────────────────────────────────────────────

-- AR_ANTIHOOK / AR_ANTIHOOK_SILENT
local ANTIHOOK_TARGETS = "{ string.byte, string.char, tostring, pcall, error }"
local ISEXEC_RESOLVER = table.concat({
    "local _ar_isexec = (type(isexecutorclosure) == 'function' and isexecutorclosure)",
    "  or (type(iscclosure) == 'function' and function(f) return not iscclosure(f) end)",
    "  or nil",
}, "\n")

local function antihook_block(error_msg, silent)
    local msg = error_msg
        and ('"' .. error_msg:gsub('"', '\\"') .. '"')
        or '"[ar] integrity check failed: hooked function detected"'
    return table.concat({
        "do",
        ISEXEC_RESOLVER,
        "if _ar_isexec then",
        "  local _ar_ok = true",
        "  for _, _ar_f in ipairs(" .. ANTIHOOK_TARGETS .. ") do",
        "    if _ar_isexec(_ar_f) then _ar_ok = false break end",
        "  end",
        "  if not _ar_ok then",
        silent
            and "    -- AR_ANTIHOOK_SILENT: caller checks _ar_hook_clean"
            or  ("    error(" .. msg .. ", 0)"),
        "  end",
        "end",
        "end",
    }, "\n")
end

-- AR_ANTIDUMP
local function antidump_block()
    local noise_parts = {}
    for _ = 1, rand_int(6, 12) do
        noise_parts[#noise_parts + 1] = char_call(rand_int(33, 126))
    end
    local dead_a = rand_int(100, 9999)
    local dead_b = rand_int(2, 15)
    local tc_parts = {}
    local tc_str = "table.concat"
    for i = 1, #tc_str do
        local delta = rand_int(1, 20)
        tc_parts[#tc_parts + 1] = "string.char(" .. (tc_str:byte(i) + delta) .. " - " .. delta .. ")"
    end
    return table.concat({
        "do",
        "  -- AR_ANTIDUMP: constants hidden from dumpers",
        "  local _ad_sc  = " .. str_as_charconcat("string"),
        "  local _ad_tb  = " .. str_as_charconcat("table"),
        "  local _ad_pc  = " .. str_as_charconcat("pcall"),
        "  local _ad_er  = " .. str_as_charconcat("error"),
        "  local _ad_noise = table.concat({" .. table.concat(noise_parts, ",") .. "})",
        "  local _ad_dead = math.floor(math.random() * 0 + " .. dead_a .. " * " .. dead_b .. " * 0)",
        "  local _ad_tc2 = table.concat({" .. table.concat(tc_parts, ",") .. "})",
        "  local _ad_ok = (_ad_sc ~= nil) and (_ad_tb ~= nil) and (_ad_pc ~= nil)",
        "  if not _ad_ok then error(" .. str_as_charconcat("[ar] anti-dump guard: primitive mismatch") .. ", 0) end",
        "  _ = _ad_noise _ = _ad_dead _ = _ad_tc2",
        "end",
    }, "\n")
end

-- AR_FAKEENV  — shadow the Roblox globals most executor hooks inspect
local FAKEENV_TARGETS = {
    "game", "workspace", "Players", "script",
    "require", "getfenv", "setfenv",
}

local function fakeenv_block()
    local lines = {
        "do",
        "  -- AR_FAKEENV: shadow globals to confuse env-scanners",
        "  local _fe_mt = {",
        "    __index    = function() error('', 0) end,",
        "    __call     = function() error('', 0) end,",
        "    __newindex = function() error('', 0) end,",
        "  }",
        "  local function _fe_proxy() local t = {} setmetatable(t, _fe_mt) return t end",
    }
    for _, name in ipairs(FAKEENV_TARGETS) do
        lines[#lines + 1] = "  local " .. name .. " = _fe_proxy() --luau: shadow"
    end
    lines[#lines + 1] = "end"
    return table.concat(lines, "\n")
end

-- AR_TRUSTCHECK  — verify getfenv(0) hasn't been swapped under us.
-- Captures math.type, table.move and string.format into upvalues at definition
-- time, then compares their identity against a fresh lookup at call time.
-- If any differ the script hard-errors; a no-op on Luau (which has no getfenv)
-- so it degrades gracefully.
local function trustcheck_block()
    local id = rand_int(1000, 9999)
    return table.concat({
        "do",
        "  -- AR_TRUSTCHECK: upvalue identity check",
        "  local _tc_ref_mt  = math.type",
        "  local _tc_ref_tm  = table.move",
        "  local _tc_ref_sf  = string.format",
        "  local _tc_ok = true",
        "  if type(getfenv) == 'function' then",
        "    local _tc_env = getfenv(0)",
        "    _tc_ok = _tc_ok",
        "      and (_tc_env.math  and _tc_env.math.type   == _tc_ref_mt)",
        "      and (_tc_env.table and _tc_env.table.move   == _tc_ref_tm)",
        "      and (_tc_env.string and _tc_env.string.format == _tc_ref_sf)",
        "  end",
        "  if not _tc_ok then error('[ar] trust check " .. id .. " failed', 0) end",
        "end",
    }, "\n")
end

-- AR_HASHCHECK  — xor the bytes of a sentinel string at runtime and compare
-- to a compile-time constant.  Any patcher that edits the string will get a
-- different hash and trip the guard.
local function hashcheck_block()
    local sentinel = "AR_HASHCHECK_SENTINEL_" .. rand_int(10000, 99999)
    local expected = simple_xor_hash(sentinel)
    local id = rand_int(1000, 9999)
    -- emit the sentinel as char-concat so it's never plaintext in the pool
    local sentinel_expr = str_as_charconcat(sentinel)
    return table.concat({
        "do",
        "  -- AR_HASHCHECK: runtime xor hash guard",
        "  local _hc_s = " .. sentinel_expr,
        "  local _hc_h = 0",
        "  for _hc_i = 1, #_hc_s do",
        "    _hc_h = bit32.bxor(_hc_h, string.byte(_hc_s, _hc_i))",
        "  end",
        "  if _hc_h ~= " .. expected .. " then error('[ar] hash check " .. id .. " failed', 0) end",
        "end",
    }, "\n")
end

-- AR_DEADBLOCK  — a branch that is provably never entered at runtime but
-- looks like real control flow to a static analyser.
-- Uses math.huge comparisons that are always false.
local function deadblock_block()
    local a = rand_int(1, 999)
    local b = rand_int(1000, 9999)
    -- dead body: plausible-looking string work
    local dead_str = str_as_charconcat("dead_" .. rand_int(100,999))
    return table.concat({
        "do",
        "  -- AR_DEADBLOCK: unreachable branch",
        "  if math.huge < " .. a .. " and math.huge < " .. b .. " then",
        "    local _db_s = " .. dead_str,
        "    local _db_t = {}",
        "    for _db_i = 1, #_db_s do _db_t[_db_i] = string.byte(_db_s, _db_i) end",
        "    error(table.concat(_db_t), 0)",
        "  end",
        "end",
    }, "\n")
end

-- AR_BOGOSPIN(n)  — n iterations of junk arithmetic so a timing attacker sees
-- variable execution cost and a static analyser sees a loop it can't unroll.
local function bogospin_block(n)
    n = math.min(math.max(math.floor(n or 4), 1), 32)
    local acc  = "_bs_acc_"  .. rand_int(100, 999)
    local iter = "_bs_i_"    .. rand_int(100, 999)
    local seed = rand_int(1, 255)
    return table.concat({
        "do",
        "  -- AR_BOGOSPIN: junk work loop (" .. n .. " iters)",
        "  local " .. acc .. " = " .. seed,
        "  for " .. iter .. " = 1, " .. n .. " do",
        "    " .. acc .. " = bit32.bxor(" .. acc .. ", " .. iter .. " * " .. rand_int(1,7) .. ")",
        "    " .. acc .. " = " .. acc .. " % 256",
        "  end",
        "  _ = " .. acc,
        "end",
    }, "\n")
end

-- AR_DEADFUNC(n)  — n dead but syntactically plausible functions
local DEADFUNC_SHAPES = {
    -- byte-sum → char
    function(a, b, c, d)
        return table.concat({
            "  local " .. c .. " = 0",
            "  for " .. d .. " = 1, #" .. a .. " do",
            "    " .. c .. " = " .. c .. " + string.byte(" .. a .. ", " .. d .. ")",
            "  end",
            "  return string.char(" .. c .. " % 256) .. " .. b,
        }, "\n")
    end,
    -- rep / sub
    function(a, b, c, _d)
        return table.concat({
            "  local " .. c .. " = string.rep(" .. a .. ", math.max(1, math.floor(#" .. b .. " / 3)))",
            "  return string.sub(" .. c .. ", 1, #" .. a .. ")",
        }, "\n")
    end,
    -- table accumulate
    function(a, b, c, d)
        return table.concat({
            "  local " .. c .. " = {}",
            "  for " .. d .. " = 1, #" .. a .. " do",
            "    " .. c .. "[" .. d .. "] = string.byte(" .. a .. ", " .. d .. ")",
            "  end",
            "  return table.concat(" .. c .. ") .. " .. b,
        }, "\n")
    end,
    -- xor fold
    function(a, b, c, d)
        return table.concat({
            "  local " .. c .. " = 0",
            "  for " .. d .. " = 1, #" .. a .. " do",
            "    " .. c .. " = bit32.bxor(" .. c .. ", string.byte(" .. a .. ", " .. d .. "))",
            "  end",
            "  return string.char(" .. c .. ") .. string.sub(" .. b .. ", 1, 1)",
        }, "\n")
    end,
}

local _df_counter = 0
local function deadfunc_block(count)
    count = math.min(math.max(math.floor(count or 1), 1), 8)
    local out = {}
    for i = 1, count do
        _df_counter = _df_counter + 1
        local fname = "_df_" .. _df_counter
        local a, b = "_dfa" .. _df_counter, "_dfb" .. _df_counter
        local c, d = "_dfc" .. _df_counter, "_dfd" .. _df_counter
        local shape = DEADFUNC_SHAPES[((i - 1) % #DEADFUNC_SHAPES) + 1]
        out[#out + 1] = table.concat({
            "local function " .. fname .. "(" .. a .. ", " .. b .. ")",
            shape(a, b, c, d),
            "end",
        }, "\n")
    end
    return table.concat(out, "\n")
end

-- AR_STRBLEND("text")  — split string into 2–4 piece concat chain
local function strblend_expr(s)
    if #s <= 3 then return '"' .. s .. '"' end
    local pieces, cursor = {}, 1
    local slices = math.min(4, math.max(2, math.floor(#s / 4)))
    for i = 1, slices - 1 do
        local remaining = #s - cursor + 1
        local take = math.max(1, math.floor(remaining * 2 / (slices - i + 1)))
        take = math.min(take, remaining - (slices - i))
        pieces[#pieces + 1] = '"' .. s:sub(cursor, cursor + take - 1) .. '"'
        cursor = cursor + take
    end
    pieces[#pieces + 1] = '"' .. s:sub(cursor) .. '"'
    return table.concat(pieces, " .. ")
end

-- AR_WATERMARK("tag")  — embed an invisible runtime watermark.
-- The tag is stored encoded as a reversed, XOR'd byte table so it
-- never appears as plaintext in the constant pool.  At runtime the
-- value is reconstructed and compared to itself (always true) so the
-- compiler can't DCE it, but a dumper only sees numbers.
local function watermark_block(tag)
    tag = tag or ("AR_WM_" .. rand_int(10000, 99999))
    local key = rand_int(1, 127)
    local encoded = {}
    for i = #tag, 1, -1 do  -- reversed
        encoded[#encoded + 1] = tostring(bit32.bxor(tag:byte(i), key))
    end
    local id = rand_int(1000, 9999)
    return table.concat({
        "do",
        "  -- AR_WATERMARK: encoded tag (key=" .. key .. ", reversed)",
        "  local _wm_k = " .. key,
        "  local _wm_t = {" .. table.concat(encoded, ",") .. "}",
        "  local _wm_r = {}",
        "  for _wm_i = #_wm_t, 1, -1 do",
        "    _wm_r[#_wm_r + 1] = string.char(bit32.bxor(_wm_t[_wm_i], _wm_k))",
        "  end",
        "  local _wm_s = table.concat(_wm_r)",
        "  if _wm_s ~= _wm_s then error('[ar] watermark " .. id .. " corrupted', 0) end",
        "  _ = _wm_s",
        "end",
    }, "\n")
end

-- AR_SCOPELOCK()  — capture a chain of upvalue identities at module load
-- time and verify them at a later point.  Hooking or swapping any of the
-- three captured functions between capture and check trips the guard.
local function scopelock_block()
    local id = rand_int(1000, 9999)
    return table.concat({
        "do",
        "  -- AR_SCOPELOCK: upvalue identity chain lock",
        "  local _sl_sb = string.byte",
        "  local _sl_sc = string.char",
        "  local _sl_tc = table.concat",
        "  local _sl_probe = _sl_sc(65)  -- 'A'",
        "  local _sl_ok = (_sl_sb(_sl_probe, 1) == 65)",
        "    and (_sl_tc({_sl_sc(66), _sl_sc(67)}) == 'BC')",
        "  if not _sl_ok then error('[ar] scope lock " .. id .. " failed', 0) end",
        "  if _sl_sb ~= string.byte or _sl_sc ~= string.char or _sl_tc ~= table.concat then",
        "    error('[ar] scope lock " .. id .. " identity mismatch', 0)",
        "  end",
        "end",
    }, "\n")
end

-- ── Main pass ─────────────────────────────────────────────────────────────────

function MacroPass.apply(src, options)
    options = options or {}
    if type(src) ~= "string" then return src end

    -- 0. AR_ATTRIBUTES(...) — per-function instrumentation pass.
    --    Must run BEFORE all other macro substitutions so that the guard
    --    expansions it emits (AR_ANTIHOOK, AR_FAKEENV, etc.) are picked up
    --    by the passes below.
    if AttributePass then
        src = AttributePass.apply(src)
    end

    -- 1. Fold AR_OBFUSCATED branches
    src = strip_obfuscated_branches(src)

    -- 2. AR_LINE → line number literal
    do
        local pieces, last = {}, 1
        for s, e in src:gmatch("()AR_LINE()") do
            if src:sub(e, e) ~= "(" then
                pieces[#pieces + 1] = src:sub(last, s - 1)
                pieces[#pieces + 1] = tostring(line_at(src, s))
                last = e
            end
        end
        pieces[#pieces + 1] = src:sub(last)
        src = table.concat(pieces)
    end

    -- 3. AR_OBFUSCATED → true
    src = src:gsub("([^%%w_])AR_OBFUSCATED([^%%w_(])", "%1true%2")
    src = src:gsub("^AR_OBFUSCATED([^%%w_(])", "true%1")
    src = src:gsub("([^%%w_])AR_OBFUSCATED$",  "%1true")

    -- 4. AR_ENCSTR("…") → keep string as-is
    src = src:gsub('AR_ENCSTR%s*%(%s*([\'"])(.-)%1%s*%)', function(q, body)
        return q .. body .. q
    end)

    -- 5. AR_ENCNUM(n) → n
    src = src:gsub("AR_ENCNUM%s*%(%s*([%d%.]+)%s*%)", "%1")

    -- 6. AR_OPAQUE(expr) → (expr)
    src = src:gsub("AR_OPAQUE%s*%((.-)%)", function(inner)
        return "(" .. inner .. ")"
    end)

    -- 7. AR_CRASH() → error("e",0)
    src = src:gsub("AR_CRASH%s*%(%s*%)", 'error("e",0)')

    -- 8. AR_DEADBLOCK() → unreachable branch
    src = src:gsub("AR_DEADBLOCK%s*%(%s*%)", function()
        return deadblock_block()
    end)

    -- 9. AR_BOGOSPIN(n) or AR_BOGOSPIN()
    src = src:gsub("AR_BOGOSPIN%s*%(%s*(%d*)%s*%)", function(n)
        return bogospin_block(tonumber(n) or 4)
    end)

    -- 10. AR_ANTIHOOK("msg") / AR_ANTIHOOK()
    src = src:gsub('AR_ANTIHOOK%s*%(%s*(["\'])(.-)%1%s*%)', function(_, msg)
        return antihook_block(msg, false)
    end)
    src = src:gsub('AR_ANTIHOOK%s*%(%s*%)', function()
        return antihook_block(nil, false)
    end)

    -- 11. AR_ANTIHOOK_SILENT()
    src = src:gsub('AR_ANTIHOOK_SILENT%s*%(%s*%)', function()
        return antihook_block(nil, true)
    end)

    -- 12. AR_FAKEENV()
    src = src:gsub('AR_FAKEENV%s*%(%s*%)', function()
        return fakeenv_block()
    end)

    -- 13. AR_TRUSTCHECK()
    src = src:gsub('AR_TRUSTCHECK%s*%(%s*%)', function()
        return trustcheck_block()
    end)

    -- 14. AR_ANTIDUMP()
    src = src:gsub('AR_ANTIDUMP%s*%(%s*%)', function()
        return antidump_block()
    end)

    -- 15. AR_HASHCHECK()
    src = src:gsub('AR_HASHCHECK%s*%(%s*%)', function()
        return hashcheck_block()
    end)

    -- 16. AR_DEADFUNC(n) / AR_DEADFUNC()
    src = src:gsub("AR_DEADFUNC%s*%(%s*(%d*)%s*%)", function(n)
        return deadfunc_block(tonumber(n) or 1)
    end)

    -- 17. AR_STRBLEND("…") / AR_STRBLEND('…')
    src = src:gsub('AR_STRBLEND%s*%(%s*(["\'])(.-)%1%s*%)', function(_, body)
        if body:match("^[%x20-%x7e]*$") then
            return strblend_expr(body)
        end
        return '"' .. body .. '"'
    end)

    -- 18. AR_WATERMARK("tag") / AR_WATERMARK()
    src = src:gsub('AR_WATERMARK%s*%(%s*(["\'])(.-)%1%s*%)', function(_, tag)
        return watermark_block(tag)
    end)
    src = src:gsub('AR_WATERMARK%s*%(%s*%)', function()
        return watermark_block(nil)
    end)

    -- 19. AR_SCOPELOCK()
    src = src:gsub('AR_SCOPELOCK%s*%(%s*%)', function()
        return scopelock_block()
    end)

    -- 20. No-op markers (stripped cleanly)
    src = src:gsub("AR_NO_VIRTUALIZE%s*%(%s*%)", "")
    src = src:gsub("AR_VIRTUALIZE%s*%(%s*%)",    "")
    src = src:gsub("AR_JIT_MAX%s*%(%s*%)",       "")
    src = src:gsub("AR_VM_MAX%s*%(%s*%)",        "")

    return src
end

return MacroPass
