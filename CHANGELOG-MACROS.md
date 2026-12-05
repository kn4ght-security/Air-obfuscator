# Air Obfuscator — Macro Update

## Changes
- Improved `AR_EVAL` with a strict numeric tokenizer and parser.
- Corrected Lua operator precedence for unary signs and exponentiation.
- Made exponentiation right-associative and `%` follow Lua modulo semantics.
- Rejected malformed numeric expressions, identifiers, function calls, division by zero, non-finite values, and results outside the configured range.
- Made `AR_EVAL`, `AR_LINE`, and macro-alias rewriting ignore strings, long-bracket strings, and comments.
- Replaced regex-only `AR_OBFUSCATED` branch folding with a nested-block-aware scanner for simple `if AR_OBFUSCATED` and `if not AR_OBFUSCATED` blocks.
- Added a compatibility subset of `FUS_` aliases inspired by Catph and `LC_` aliases inspired by IronBrew0.
- Added the aliases to the development SDK and macro-detection UI.
- Expanded the macro documentation and added `macro-tests.js`.

## Compatibility boundaries
- These aliases map to Air's existing features; they do not make Air fully compatible with Catph or IronBrew0.
- VM-specific macros such as Boronide's `HF_GETSTACK` are not included because Air does not implement those custom VM opcodes.
- `AR_EVAL` is a restricted arithmetic evaluator, not a general Lua/Luau compile-time interpreter.
- `macro-pass.lua` is a legacy Lua reference file. The browser application runs `compiler.js` through `worker.js`.

## Test
Run `node macro-tests.js` from this directory. The test suite covers arithmetic precedence, aliases, literal/comment safety, branch folding, line markers, and rejected expressions.
