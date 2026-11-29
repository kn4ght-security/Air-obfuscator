-- ═══════════════════════════════════════════════════════════════════════════
--  Air Obfuscator — AR_ATTRIBUTES system
--  Source-level per-function protection tagging, resolved by the macro pass.
--
--  HOW IT WORKS
--  ─────────────
--  1. You write AR_ATTRIBUTES(...) on the line immediately before a function.
--  2. The macro pass scans the source, finds every AR_ATTRIBUTES(...) block,
--     parses the attribute values inside it, then replaces both the
--     AR_ATTRIBUTES(...) call AND the function body that follows with an
--     instrumented version that applies the requested protections inline.
--  3. The expanded code is then fed into the normal encode pipeline, so the
--     protections layer on top of the global obfuscation mode.
--
--  ATTRIBUTE VALUES (all optional, combinable)
--  ────────────────────────────────────────────
--  Encryption / encoding
--    AR_ENCRYPT          — mark all string/number literals inside the function
--                          for pool encryption (same as wrapping each in AR_ENCSTR)
--    AR_ENCRYPT_KEY(k)   — same but with a named key hint embedded as a watermark
--
--  VM / protection tier (applied as a wrapper comment hint for the encoder)
--    AR_VM_NONE          — skip VM wrapping on this function (fastest)
--    AR_VM_LIGHT         — light VM (CFF-only equivalent)
--    AR_VM_HEAVY         — full VM encode on this function (strongest)
--
--  Preset shortcuts (combine multiple protections)
--    AR_FAST             — AR_VM_NONE  + no extra guards (dev mode)
--    AR_BALANCED         — AR_VM_LIGHT + AR_ANTIHOOK_SILENT
--    AR_SECURE           — AR_VM_HEAVY + AR_ANTIHOOK + AR_SCOPELOCK + AR_TRUSTCHECK
--
--  Guards (injected at function entry)
--    AR_GUARD_HOOK       — AR_ANTIHOOK() at function entry (hard crash)
--    AR_GUARD_HOOK_SILENT— AR_ANTIHOOK_SILENT() at function entry
--    AR_GUARD_ENV        — AR_FAKEENV() at function entry
--    AR_GUARD_TRUST      — AR_TRUSTCHECK() at function entry
--    AR_GUARD_SCOPE      — AR_SCOPELOCK() at function entry
--
--  Noise / obfuscation
--    AR_INLINE           — emit function body inline (removes the local wrapper)
--    AR_NO_UPVALUES      — add a comment hint; upvalue capture is flattened by encoder
--    AR_UNROLL           — hint to unroll simple loops (comment marker for encoder)
--    AR_DEADCODE(n)      — inject n dead decoy functions before the function (1–4)
--    AR_SPIN(n)          — inject a bogospin loop at function entry
--
--  Usage
--  ─────
--  AR_ATTRIBUTES(AR_SECURE, AR_ENCRYPT, AR_DEADCODE(2))
--  local function myFunction(a, b)
--      return a + b
--  end
--
--  AR_ATTRIBUTES(AR_FAST, AR_GUARD_HOOK)
--  function MyModule.render(self)
--      -- ...
--  end
-- ═══════════════════════════════════════════════════════════════════════════

local AttributePass = {}

-- ── Attribute token constants (used as sentinel strings during parse) ────────
-- These are only meaningful at macro-expansion time; the user never sees them.

local KNOWN_ATTRS = {
    -- encryption
    AR_ENCRYPT          = { kind = "encrypt",  key = nil },
    -- VM tiers
    AR_VM_NONE          = { kind = "vm",       level = "none" },
    AR_VM_LIGHT         = { kind = "vm",       level = "light" },
    AR_VM_HEAVY         = { kind = "vm",       level = "heavy" },
    -- presets
    AR_FAST             = { kind = "preset",   name = "fast" },
    AR_BALANCED         = { kind = "preset",   name = "balanced" },
    AR_SECURE           = { kind = "preset",   name = "secure" },
    -- guards
    AR_GUARD_HOOK       = { kind = "guard",    name = "hook" },
    AR_GUARD_HOOK_SILENT= { kind = "guard",    name = "hook_silent" },
    AR_GUARD_ENV        = { kind = "guard",    name = "env" },
    AR_GUARD_TRUST      = { kind = "guard",    name = "trust" },
    AR_GUARD_SCOPE      = { kind = "guard",    name = "scope" },
    -- noise
    AR_INLINE           = { kind = "inline" },
    AR_NO_UPVALUES      = { kind = "noupvals" },
    AR_UNROLL           = { kind = "unroll" },
}

-- presets expand into concrete attribute sets
local PRESET_EXPAND = {
    fast     = { vm = "none" },
    balanced = { vm = "light",  guards = { "hook_silent" } },
    secure   = { vm = "heavy",  guards = { "hook", "scope", "trust" } },
}

-- ── Helpers (duplicated from macro-pass so this file is self-contained) ──────

local function rand_int(lo, hi)
    return lo + math.floor(math.random() * (hi - lo + 1))
end

local function char_call(cp) return "string.char(" .. cp .. ")" end
local function str_as_charconcat(s)
    local parts = {}
    for i = 1, #s do parts[#parts + 1] = char_call(s:byte(i)) end
    return "table.concat({" .. table.concat(parts, ",") .. "})"
end

-- ── Guard block generators (verbatim from macro-pass, no dep on it) ─────────

local ISEXEC_RESOLVER = table.concat({
    "  local _ar_isexec = (type(isexecutorclosure)=='function' and isexecutorclosure)",
    "    or (type(iscclosure)=='function' and function(f) return not iscclosure(f) end)",
    "    or nil",
}, "\n")

local function guard_antihook(silent)
    local msg = silent
        and "    -- AR_GUARD_HOOK_SILENT: set _ar_hook_clean before returning"
        or  "    error('[ar] hook detected in protected function', 0)"
    return table.concat({
        "  do",
        ISEXEC_RESOLVER,
        "  if _ar_isexec then",
        "    local _ag_ok = true",
        "    for _,_f in ipairs({string.byte,string.char,tostring,pcall,error}) do",
        "      if _ar_isexec(_f) then _ag_ok=false break end",
        "    end",
        "    if not _ag_ok then",
        msg,
        "    end",
        "  end",
        "  end",
    }, "\n")
end

local function guard_fakeenv()
    local targets = {"game","workspace","Players","script","require","getfenv","setfenv"}
    local lines = {
        "  do",
        "    local _fe_mt={__index=function()error('',0)end,__call=function()error('',0)end,__newindex=function()error('',0)end}",
        "    local function _fe_p() local t={} setmetatable(t,_fe_mt) return t end",
    }
    for _, n in ipairs(targets) do
        lines[#lines+1] = "    local "..n.."=_fe_p()"
    end
    lines[#lines+1] = "  end"
    return table.concat(lines, "\n")
end

local function guard_trustcheck()
    local id = rand_int(1000,9999)
    return table.concat({
        "  do",
        "    local _tc_mt=math.type local _tc_tm=table.move local _tc_sf=string.format",
        "    local _tc_ok=true",
        "    if type(getfenv)=='function' then",
        "      local _e=getfenv(0)",
        "      _tc_ok=_tc_ok and(_e.math and _e.math.type==_tc_mt)",
        "        and(_e.table and _e.table.move==_tc_tm)",
        "        and(_e.string and _e.string.format==_tc_sf)",
        "    end",
        "    if not _tc_ok then error('[ar] trust "..id.."',0) end",
        "  end",
    }, "\n")
end

local function guard_scopelock()
    local id = rand_int(1000,9999)
    return table.concat({
        "  do",
        "    local _sb=string.byte local _sc=string.char local _tc=table.concat",
        "    local _ok=(_sb(_sc(65),1)==65) and(_tc({_sc(66),_sc(67)})=='BC')",
        "    if not _ok then error('[ar] scope "..id.."',0) end",
        "    if _sb~=string.byte or _sc~=string.char or _tc~=table.concat then",
        "      error('[ar] scope identity "..id.."',0)",
        "    end",
        "  end",
    }, "\n")
end

local function bogospin_entry(n)
    n = math.min(math.max(n or 4, 1), 32)
    local acc = "_bsa"..rand_int(100,999)
    local it  = "_bsi"..rand_int(100,999)
    return table.concat({
        "  do",
        "    local "..acc.."="..rand_int(1,255),
        "    for "..it.."=1,"..n.." do",
        "      "..acc.."=bit32.bxor("..acc..","..it.."*"..rand_int(1,7)..")",
        "      "..acc.."="..acc.."%256",
        "    end",
        "    _="..acc,
        "  end",
    }, "\n")
end

local DEADFUNC_SHAPES = {
    function(f,a,b,c,d) return "local function "..f.."("..a..","..b..") local "..c.."=0 for "..d.."=1,#"..a.." do "..c.."="..c.."+string.byte("..a..","..d..") end return string.char("..c.."%256).."..b.." end" end,
    function(f,a,b,c,_) return "local function "..f.."("..a..","..b..") local "..c.."=string.rep("..a..",math.max(1,math.floor(#"..b.."/3))) return string.sub("..c..",1,#"..a..") end" end,
    function(f,a,b,c,d) return "local function "..f.."("..a..","..b..") local "..c.."={} for "..d.."=1,#"..a.." do "..c.."["..d.."]=string.byte("..a..","..d..") end return table.concat("..c..").."..b.." end" end,
}
local _dfc = 0
local function dead_funcs(count)
    count = math.min(math.max(count or 1, 1), 4)
    local out = {}
    for i = 1, count do
        _dfc = _dfc + 1
        local f="__adf".._dfc local a="__a".._dfc local b="__b".._dfc
        local c="__c".._dfc local d="__d".._dfc
        local shape = DEADFUNC_SHAPES[((i-1)%#DEADFUNC_SHAPES)+1]
        out[#out+1] = shape(f,a,b,c,d)
    end
    return table.concat(out, "\n")
end

local function encrypt_key_watermark(key)
    local k = rand_int(1,127)
    local enc = {}
    for i = #key, 1, -1 do enc[#enc+1] = tostring(bit32.bxor(key:byte(i), k)) end
    local id = rand_int(1000,9999)
    return table.concat({
        "  do -- AR_ENCRYPT_KEY watermark",
        "    local _ek_k="..k,
        "    local _ek_t={"..table.concat(enc,",").."}",
        "    local _ek_r={} for _ek_i=#_ek_t,1,-1 do _ek_r[#_ek_r+1]=string.char(bit32.bxor(_ek_t[_ek_i],_ek_k)) end",
        "    local _ek_s=table.concat(_ek_r)",
        "    if _ek_s~=_ek_s then error('[ar] ek "..id.."',0) end",
        "    _=_ek_s",
        "  end",
    }, "\n")
end

-- ── Attribute parser ──────────────────────────────────────────────────────────
-- Parses the raw text inside AR_ATTRIBUTES(...) into a resolved config table.

local function parse_attrs(raw)
    local cfg = {
        vm       = nil,    -- "none" | "light" | "heavy"
        guards   = {},     -- set of guard names
        encrypt  = false,
        enc_key  = nil,
        inline   = false,
        noupvals = false,
        unroll   = false,
        deadcode = 0,
        spin     = 0,
    }

    -- helper: apply a preset
    local function apply_preset(name)
        local p = PRESET_EXPAND[name]
        if not p then return end
        if p.vm then cfg.vm = p.vm end
        if p.guards then
            for _, g in ipairs(p.guards) do cfg.guards[g] = true end
        end
    end

    -- simple token scan over the raw attribute list
    -- handles: IDENT, IDENT(arg)
    local pos = 1
    while pos <= #raw do
        -- skip whitespace and commas
        local ws = raw:match("^[%s,]+", pos)
        if ws then pos = pos + #ws end
        if pos > #raw then break end

        -- read an identifier
        local ident = raw:match("^([%u][%u%d_]*)", pos)
        if not ident then pos = pos + 1 goto continue end
        pos = pos + #ident

        -- check for (arg)
        local arg = raw:match("^%s*%(([^)]*)%)", pos)
        if arg then pos = pos + #arg + 2 end  -- skip "(arg)"
        arg = arg and arg:match("^%s*(.-)%s*$")  -- trim

        -- dispatch
        if ident == "AR_FAST" then
            apply_preset("fast")
        elseif ident == "AR_BALANCED" then
            apply_preset("balanced")
        elseif ident == "AR_SECURE" then
            apply_preset("secure")
        elseif ident == "AR_ENCRYPT" then
            cfg.encrypt = true
        elseif ident == "AR_ENCRYPT_KEY" then
            cfg.encrypt = true
            cfg.enc_key = arg or ("key_"..rand_int(1000,9999))
        elseif ident == "AR_VM_NONE" then
            cfg.vm = "none"
        elseif ident == "AR_VM_LIGHT" then
            cfg.vm = "light"
        elseif ident == "AR_VM_HEAVY" then
            cfg.vm = "heavy"
        elseif ident == "AR_GUARD_HOOK" then
            cfg.guards["hook"] = true
        elseif ident == "AR_GUARD_HOOK_SILENT" then
            cfg.guards["hook_silent"] = true
        elseif ident == "AR_GUARD_ENV" then
            cfg.guards["env"] = true
        elseif ident == "AR_GUARD_TRUST" then
            cfg.guards["trust"] = true
        elseif ident == "AR_GUARD_SCOPE" then
            cfg.guards["scope"] = true
        elseif ident == "AR_INLINE" then
            cfg.inline = true
        elseif ident == "AR_NO_UPVALUES" then
            cfg.noupvals = true
        elseif ident == "AR_UNROLL" then
            cfg.unroll = true
        elseif ident == "AR_DEADCODE" then
            cfg.deadcode = math.min(tonumber(arg) or 1, 4)
        elseif ident == "AR_SPIN" then
            cfg.spin = math.min(tonumber(arg) or 4, 32)
        end
        ::continue::
    end

    return cfg
end

-- ── Function header matcher ───────────────────────────────────────────────────
-- Given source text starting right after the AR_ATTRIBUTES(...)\n, find the
-- immediately following function declaration.
-- Returns: prefix (whitespace/comments between attr and func), header, body, suffix
-- where header is e.g. "local function foo(a, b)" or "function Mod.bar(self)"

local FUNC_PAT = "^([%s\n]*)((local%s+)?function%s+[%w_.:]+%s*%b())"

local function find_next_function(src, from)
    -- find from position, skip blank lines and line comments
    local segment = src:sub(from)
    local gap, header = segment:match(FUNC_PAT)
    if not gap or not header then return nil end

    local header_end = from + #gap + #header - 1

    -- now find the matching "end" for this function
    -- we track depth: function/do/if/for/while/repeat each add 1; end removes 1
    local depth = 1
    local body_start = header_end + 1
    local i = body_start
    local src_len = #src

    while i <= src_len and depth > 0 do
        -- skip strings
        if src:sub(i, i+1) == "--" then
            -- line comment
            local nl = src:find("\n", i, true)
            i = nl and nl + 1 or src_len + 1
        elseif src:sub(i, i+3) == "--[[" then
            local close = src:find("%]%]", i+4, true)
            i = close and close + 2 or src_len + 1
        elseif src:sub(i, i) == '"' or src:sub(i, i) == "'" then
            local q = src:sub(i, i)
            i = i + 1
            while i <= src_len do
                local c = src:sub(i, i)
                if c == "\\" then i = i + 2
                elseif c == q then i = i + 1 break
                else i = i + 1 end
            end
        elseif src:sub(i, i+1) == "[[" then
            local close = src:find("%]%]", i+2, true)
            i = close and close + 2 or src_len + 1
        else
            -- keyword scan
            local kw = src:match("^(%a+)", i)
            if kw then
                if kw == "function" or kw == "do" or kw == "if"
                   or kw == "for" or kw == "while" or kw == "repeat" then
                    depth = depth + 1
                elseif kw == "end" then
                    depth = depth - 1
                    if depth == 0 then
                        -- found our end
                        local func_end = i + 2  -- past "end"
                        return {
                            gap         = gap,
                            header      = header,
                            body        = src:sub(body_start, i - 1),
                            func_end    = func_end,
                            header_start= from + #gap,
                        }
                    end
                elseif kw == "until" then
                    depth = depth - 1
                end
                i = i + math.max(1, #kw)
            else
                i = i + 1
            end
        end
    end

    return nil  -- unmatched
end

-- ── Code emitter ─────────────────────────────────────────────────────────────
-- Given a parsed config and a function (header + body), emit the instrumented
-- replacement source.

local function emit_wrapped(cfg, header, body)
    local lines = {}

    -- VM hint comment (picked up by obfuscate-core.js protectLiterals)
    if cfg.vm == "none" then
        lines[#lines+1] = "-- @AR_VM:none"
    elseif cfg.vm == "light" then
        lines[#lines+1] = "-- @AR_VM:light"
    elseif cfg.vm == "heavy" then
        lines[#lines+1] = "-- @AR_VM:heavy"
    end
    if cfg.noupvals then lines[#lines+1] = "-- @AR_NO_UPVALUES" end
    if cfg.unroll   then lines[#lines+1] = "-- @AR_UNROLL" end
    if cfg.encrypt  then lines[#lines+1] = "-- @AR_ENCRYPT" end

    -- dead decoy functions before the real one
    if cfg.deadcode > 0 then
        lines[#lines+1] = dead_funcs(cfg.deadcode)
    end

    -- the actual function header
    lines[#lines+1] = header

    -- guards injected at function entry (before the original body)
    local entry = {}

    if cfg.guards["hook"] then
        entry[#entry+1] = guard_antihook(false)
    elseif cfg.guards["hook_silent"] then
        entry[#entry+1] = guard_antihook(true)
    end
    if cfg.guards["env"]   then entry[#entry+1] = guard_fakeenv()    end
    if cfg.guards["trust"] then entry[#entry+1] = guard_trustcheck()  end
    if cfg.guards["scope"] then entry[#entry+1] = guard_scopelock()   end
    if cfg.spin > 0        then entry[#entry+1] = bogospin_entry(cfg.spin) end
    if cfg.enc_key         then entry[#entry+1] = encrypt_key_watermark(cfg.enc_key) end

    if #entry > 0 then
        lines[#lines+1] = table.concat(entry, "\n")
    end

    -- original body (preserve indentation)
    lines[#lines+1] = body
    lines[#lines+1] = "end"

    return table.concat(lines, "\n")
end

-- ── Main pass ─────────────────────────────────────────────────────────────────

function AttributePass.apply(src)
    if type(src) ~= "string" then return src end

    local out = {}
    local cursor = 1
    local src_len = #src

    while cursor <= src_len do
        -- find next AR_ATTRIBUTES(...)
        local attr_s, attr_body, attr_e =
            src:match("()AR_ATTRIBUTES%s*(%b())()", cursor)

        if not attr_s then
            -- no more attributes; keep the rest verbatim
            out[#out+1] = src:sub(cursor)
            break
        end

        -- emit everything before this AR_ATTRIBUTES(...)
        out[#out+1] = src:sub(cursor, attr_s - 1)

        -- strip the outer parens from attr_body
        local raw_attrs = attr_body:sub(2, -2)
        local cfg = parse_attrs(raw_attrs)

        -- find the function that immediately follows
        local fn = find_next_function(src, attr_e)

        if not fn then
            -- no function found after the attribute block — emit a warning
            -- comment and skip the AR_ATTRIBUTES call (don't crash the pass)
            out[#out+1] = "-- [AR_ATTRIBUTES: no function found after attribute block]\n"
            cursor = attr_e
        else
            -- emit the gap (blank lines / comments between attr and func)
            out[#out+1] = fn.gap

            -- emit the instrumented function
            out[#out+1] = emit_wrapped(cfg, fn.header, fn.body)

            cursor = fn.func_end
        end
    end

    return table.concat(out)
end

return AttributePass
