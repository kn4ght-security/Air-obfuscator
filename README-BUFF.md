# Air Obfuscator — Buff Pack

Browser-based Luau/Lua obfuscator. This build keeps the original Air renderer
stack (regex literal protection, CFF, two-stage `vm`, 4-layer `complex`,
6-layer `ultra`) and adds a real front end on top: a **tokenizer**, an
**AST parser**, structural obfuscation passes, and a **register-machine
compiler + custom Lua VM** that compiles eligible functions to bytecode.

Nothing runs on a server: the worker thread does all work in the browser.

## New protection modes

| Mode | What it does |
|------|--------------|
| `ast` | Tokenize → parse → strip comments → rename locals → encode integers → encode strings (pool decoder) → opaque predicates → dead code → legacy `plain` outer encoder. |
| `vmheavy` | Everything in `ast`, plus the eligible top-level functions are compiled to the custom bytecode VM; output is then wrapped in the legacy `complex` 4-layer renderer. |

Original modes keep working unchanged: `plain`, `cff`, `vm`, `complex`,
`ultra`.

## Pipeline

```
source
  │
  ▼
air-tokenizer.js        Luau lexer (keywords, strings, numbers, long brackets,
  │                     backtick interpolation kept opaque)
  ▼
air-parser.js           recursive-descent parser → compact AST; unsupported
  │                     constructs are flagged for safe fallback, not fatal
  ├─ passes/stripComments.js
  ├─ passes/renameLocals.js        scope-aware local renaming
  ├─ passes/encodeNumbers.js       ints → equivalent integer arithmetic
  ├─ passes/encodeStrings.js       char-shifted decoder pool, long strings split
  ├─ passes/opaquePredicates.js    always-true junk predicate blocks
  └─ passes/deadCode.js            decoy functions + unreachable region
  │
  ▼ (vmheavy only)
compiler/air-compiler.js  AST → register bytecode (protos, constants, cells)
compiler/air-vm.js        serializer + opcode-id remap + Lua runtime emitter
  │
  ▼
original Air core         protectLiterals + legacy outer byte-layer renderers
```

Every stage is wrapped in a safe guard: a failing stage or compiler rejection
falls back to the text produced so far, so valid Lua is never corrupted.

## Custom VM

- Register file `R`, constant pool `K`, nested child protos, upvalue
  descriptors. Captured locals live in cell tables `{ v = ... }` so closures
  keep working after the parent frame returns.
- 45 opcodes (`modules/air-opcodes.js`): data movement, globals/upvalues,
  cells, tables, arithmetic/concat/unary, jumps/comparisons, calls/returns,
  varargs, numeric/generic for, method self-send, closure creation.
- Stable internal opcode ids are remapped to random unique numbers per build
  in the emitted Lua handler table (handler masking, Oxyfuscator-style).
- Only self-contained top-level functions are compiled: functions that close
  over chunk locals, use `break`/`continue`/`goto`, compound assignment, type
  annotations, long/interpolated strings, or method definitions fall back to
  original source automatically.

## Layout

```
index.html            UI (new AST / VM-heavy options)
app.js                UI logic (unchanged protocol)
worker.js             worker: loads modules then obfuscate-core.js
obfuscate-core.js     original core + buff patch (ast / vmheavy modes)
modules/
  air-util.js         XorShift32 RNG, NameFactory, Lua literal renderers
  air-opcodes.js      opcode catalogue + stable ids
  air-tokenizer.js    lexer
  air-parser.js       parser
  air-pipeline.js     stage orchestrator + fallback safety
  compiler/
    air-compiler.js   AST → protos
    air-vm.js         serializer + Lua VM emitter
  passes/
    stripComments.js  renameLocals.js  encodeStrings.js
    encodeNumbers.js  opaquePredicates.js  deadCode.js
tests/
  run-tests.js         tokenizer/parser/compiler/VM end-to-end under lua 5.3
  browser-smoke.js     ObfuscateCore entry smoke test for every mode
  samples/             small Lua fixtures
original/             untouched copy of the release this build started from
```

## Run

Open `index.html` in a browser (or serve the folder). For local `file://` use
the app automatically falls back to the main-thread path; the worker path runs
over http(s).

Tests (Node 22 + Lua 5.3 on PATH):

```
node tests/run-tests.js      # executes emitted VM Lua with /usr/bin/lua
node tests/browser-smoke.js  # exercises every obfuscate() mode
```

## Provenance (ideas adapted from the three reference archives)

- `Lua-Obfuscator-Clyde-Protection-main` — lexer/AST layering, structural
  pass split, printer idea.
- `main-obfuscator.zip` (catph `customvm`) — register-machine ISA, proto/
  constant/upvalue model, `CALL`/`RETURN` multi-result convention, pipeline
  step ordering, name generators.
- `Oxyfuscator v0.9` — token-based passes (rename locals, encode strings,
  encode numbers, function-bank concept), XorShift RNG, per-build handler
  number remapping.

The custom VM, parser, and pipeline were written for this build; nothing from
the references was copied verbatim.

## Documented limitations / fallbacks

- Unsupported Lua/Luau syntax stays in original source rather than being
  compiled: `break`, `continue`, `goto`/labels, compound assignment
  (`+=`, …), type annotations, attributes `<const>`, long-bracket strings,
  backtick interpolation, escaped/non-ASCII string literals, method
  definitions (`function t:m()`).
- Top-level functions that capture a chunk-level local are kept as source;
  only pure/parameter-driven functions (plus globals) are virtualized.
- Output targets plain Lua 5.3 semantics; Luau-only syntax is accepted by the
  lexer/parser for pass handling but routed to fallback when the VM meets it.
- `vmheavy` output is intentionally large (VM bundle + 4 outer layers); use
  `ast` when size matters more than virtualization.
