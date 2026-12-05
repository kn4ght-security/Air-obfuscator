// Air Obfuscator macro/compiler regression tests.
// Run with: node macro-tests.js
"use strict";

const assert = require("assert");
const Compiler = require("./compiler.js").Compiler;

function compile(source) {
  return Compiler.compile(source);
}

assert(compile("local value = AR_EVAL((10 + 2) * 3)").includes("local value = 36"));
assert(compile("local value = AR_EVAL(-2^2)").includes("local value = -4"));
assert(compile("local value = AR_EVAL(2^3^2)").includes("local value = 512"));
assert(compile("local value = AR_EVAL(2^-2)").includes("local value = 0.25"));
assert(compile("local value = AR_EVAL(-5 % 3)").includes("local value = 1"));

assert(compile("local flag = FUS_OBFUSCATED").includes("local flag = true"));
assert(compile("local flag = LC_OBFUSCATED").includes("local flag = true"));
assert(compile("local n = FUS_ENCNUM(123)").includes("local n = 123"));
assert(compile("local n = LC_ENCNUM(456)").includes("local n = 456"));

const literalSafety = compile(
  '-- FUS_OBFUSCATED and AR_LINE\n' +
  'local text = "FUS_OBFUSCATED AR_EVAL(1+2) AR_LINE"\n' +
  'local longText = [[LC_OBFUSCATED AR_EVAL(3+4)]]\n' +
  'local realFlag = FUS_OBFUSCATED'
);
assert(literalSafety.includes('"FUS_OBFUSCATED AR_EVAL(1+2) AR_LINE"'));
assert(literalSafety.includes("[[LC_OBFUSCATED AR_EVAL(3+4)]]"));
assert(literalSafety.includes("local realFlag = true"));

const folded = compile(
  'if AR_OBFUSCATED then\n' +
  '  do print("protected") end\n' +
  'else\n' +
  '  print("development")\n' +
  'end'
);
assert(folded.includes('print("protected")'));
assert(!folded.includes('print("development")'));

const lineMarker = compile("-- header\nlocal line = FUS_LINE");
assert(lineMarker.includes("local line = 2"));

for (const invalid of [
  "AR_EVAL(os.time())",
  "AR_EVAL(2 3)",
  "AR_EVAL(1 / 0)",
  "AR_EVAL(1e999)",
  'AR_EVAL(1 + "text")'
]) {
  assert.throws(() => compile(invalid), /AR_EVAL/);
}

console.log("Air macro tests passed.");
