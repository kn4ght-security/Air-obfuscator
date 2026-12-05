-- Air Obfuscator — AR SDK shim
-- Load this BEFORE your script when running unobfuscated (dev/testing).
-- All AR_ macros become safe no-ops so your script runs normally.
--
-- Usage (Roblox):
--   if not AR_OBFUSCATED then
--       loadstring(game:HttpGet("https://raw.githubusercontent.com/kn4ght-security/air-sdk/main/ar-sdk.lua"))()
--   end
--
-- Usage (plain Lua):
--   if not AR_OBFUSCATED then require("ar-sdk") end

if AR_OBFUSCATED then return end   -- already obfuscated; real macros are live

-- ── Compile-time flags ───────────────────────────────────────────────────────
AR_EVAL       = function(value) return value end -- runtime identity in dev mode
AR_OBFUSCATED = false
AR_LINE       = 0           -- replaced with literal at obf time; 0 in dev

-- ── String / number encoding (identity in dev) ───────────────────────────────
AR_ENCSTR   = function(s, ...) return s end
AR_ENCNUM   = function(n, ...) return n end
AR_OPAQUE   = function(x)      return x end
AR_STRBLEND = function(s)      return s end

-- ── Control-flow / crash (safe no-ops in dev) ────────────────────────────────
AR_CRASH     = function() end
AR_DEADBLOCK = function() end
AR_BOGOSPIN  = function(_n) end

-- ── Environment / hook detection (no-ops in dev) ─────────────────────────────
AR_ANTIHOOK        = function(_msg) end
AR_ANTIHOOK_SILENT = function() end
AR_FAKEENV         = function() end
AR_TRUSTCHECK      = function() end

-- ── Bytecode / dump hardening (no-ops in dev) ────────────────────────────────
AR_ANTIDUMP  = function() end
AR_HASHCHECK = function() end

-- ── Source noise (no-ops in dev) ─────────────────────────────────────────────
AR_DEADFUNC  = function(_n) end
AR_WATERMARK = function(_tag) end
AR_SCOPELOCK = function() end

-- ── Per-function attribute system ────────────────────────────────────────────
-- AR_ATTRIBUTES(...) is a statement-level macro; it expands to nothing in dev.
-- Attribute value constants are also no-ops so they can be passed freely.
AR_ATTRIBUTES       = function(...) end

-- Preset shortcuts
AR_FAST             = nil
AR_BALANCED         = nil
AR_SECURE           = nil

-- Encryption attributes
AR_ENCRYPT          = nil
AR_ENCRYPT_KEY      = function(_k) return nil end

-- VM tier hints
AR_VM_NONE          = nil
AR_VM_LIGHT         = nil
AR_VM_HEAVY         = nil

-- Guard attributes
AR_GUARD_HOOK       = nil
AR_GUARD_HOOK_SILENT= nil
AR_GUARD_ENV        = nil
AR_GUARD_TRUST      = nil
AR_GUARD_SCOPE      = nil

-- Noise attributes
AR_INLINE           = nil
AR_NO_UPVALUES      = nil
AR_UNROLL           = nil
AR_DEADCODE         = function(_n) return nil end
AR_SPIN             = function(_n) return nil end

-- ── No-op hint markers (stripped by obfuscator) ───────────────────────────────
AR_NO_VIRTUALIZE    = function() end
AR_VIRTUALIZE       = function() end
AR_JIT_MAX          = function() end
AR_VM_MAX           = function() end

-- ── Compatible source macro aliases (Catph / IronBrew0 subset) ────────────────
-- These aliases are also recognized by Air's compile-time preprocessor.
FUS_OBFUSCATED = AR_OBFUSCATED
FUS_LINE       = AR_LINE
FUS_ENCSTR     = AR_ENCSTR
FUS_ENCNUM     = AR_ENCNUM
FUS_OPAQUE     = AR_OPAQUE
FUS_CRASH      = AR_CRASH
FUS_NO_VIRTUALIZE = AR_NO_VIRTUALIZE
FUS_VIRTUALIZE    = AR_VIRTUALIZE

LC_OBFUSCATED = AR_OBFUSCATED
LC_LINE       = AR_LINE
LC_ENCSTR     = AR_ENCSTR
LC_ENCNUM     = AR_ENCNUM
LC_OPAQUE     = AR_OPAQUE
LC_CRASH      = AR_CRASH
LC_NO_VIRTUALIZE = AR_NO_VIRTUALIZE
LC_VIRTUALIZE    = AR_VIRTUALIZE
LC_JIT_MAX       = AR_JIT_MAX
LC_VM_MAX        = AR_VM_MAX
