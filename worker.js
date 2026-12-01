// runs the obfuscator in a Worker so a large file doesn't freeze the page
// buff pack: shared modules (util/opcodes/tokenizer/parser/compiler/VM/passes)
// load before the legacy core; the core's obfuscate() wrapper adds the new
// "ast" and "vmheavy" modes on top of the existing renderers.
importScripts("modules/air-util.js");
importScripts("modules/air-opcodes.js");
importScripts("modules/air-tokenizer.js");
importScripts("modules/air-parser.js");
importScripts("modules/compiler/air-compiler.js");
importScripts("modules/compiler/air-vm.js");
importScripts("modules/passes/stripComments.js");
importScripts("modules/passes/renameLocals.js");
importScripts("modules/passes/encodeStrings.js");
importScripts("modules/passes/encodeNumbers.js");
importScripts("modules/passes/opaquePredicates.js");
importScripts("modules/passes/deadCode.js");
importScripts("modules/air-pipeline.js");
importScripts("obfuscate-core.js");

self.onmessage = function (e) {
  try {
    var bytes = new Uint8Array(e.data.buffer);
    var mode = e.data.mode || "plain";
    var result = self.ObfuscateCore.obfuscate(bytes, function (p, label) {
      self.postMessage({ type: "progress", progress: p, label: label });
    }, mode);
    self.postMessage({ type: "done", result: result });
  } catch (err) {
    self.postMessage({ type: "error", error: String((err && err.message) || err) });
  }
};
