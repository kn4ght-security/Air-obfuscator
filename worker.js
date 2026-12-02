// Air Obfuscator — worker.js
// Pipeline: compiler.js (macro+attribute expand) → obfuscate-core.js (encode)
importScripts("compiler.js");
importScripts("obfuscate-core.js");

self.onmessage = function(e) {
  try {
    var src    = e.data.src   || "";
    var mode   = e.data.mode  || "plain";
    var buffer = e.data.buffer;

    // If raw bytes were sent instead of a string, decode them
    if (!src && buffer) {
      src = new TextDecoder().decode(new Uint8Array(buffer));
    }

    // ── Stage 1: Compiler (macro + attribute expansion) ──────────────────
    self.postMessage({ type: "progress", progress: 0.01, label: "Running compiler (macros + attributes)..." });
    var expanded;
    try {
      expanded = self.Compiler.compile(src);
    } catch(compErr) {
      self.postMessage({ type: "error", error: "[compiler] " + String(compErr.message || compErr) });
      return;
    }
    self.postMessage({ type: "progress", progress: 0.05, label: "Compiler done — starting encode..." });

    // ── Stage 2: Obfuscate-core (encode / VM / CFF) ──────────────────────
    var srcBytes = new TextEncoder().encode(expanded);
    var result = self.ObfuscateCore.obfuscate(srcBytes, function(p, label) {
      // remap encoder progress 0–1 → 0.05–1.0 so the bar never goes backwards
      self.postMessage({ type: "progress", progress: 0.05 + p * 0.95, label: label });
    }, mode);

    self.postMessage({ type: "done", result: result, expandedSize: expanded.length });

  } catch(err) {
    self.postMessage({ type: "error", error: String((err && err.message) || err) });
  }
};
