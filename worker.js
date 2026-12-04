// Air Obfuscator — worker.js
// Pipeline: compiler.js (macro + attribute expand) → obfuscate-core.js (encode)
importScripts("compiler.js");
importScripts("obfuscate-core.js");

self.onmessage = function(e) {
  try {
    // Accept either a string src or legacy raw buffer
    var src  = e.data.src || "";
    var mode = e.data.mode || "plain";
    if (!src && e.data.buffer) {
      src = new TextDecoder().decode(new Uint8Array(e.data.buffer));
    }

    // ── Stage 1: Compiler (macro + attribute expansion) ──────────────────
    self.postMessage({ type: "progress", progress: 0.01,
      label: "Compiler: expanding macros and attributes..." });
    var expanded;
    try {
      expanded = self.Compiler.compile(src);
    } catch(ce) {
      self.postMessage({ type: "error",
        error: "[compiler] " + String(ce.message || ce) });
      return;
    }
    self.postMessage({ type: "progress", progress: 0.05,
      label: "Compiler done — encoding..." });

    // ── Stage 2: Encode ──────────────────────────────────────────────────
    var srcBytes = new TextEncoder().encode(expanded);
    var result = self.ObfuscateCore.obfuscate(srcBytes, function(p, label) {
      // remap encoder 0–1 → 0.05–1.0 so bar never jumps back
      self.postMessage({ type: "progress",
        progress: 0.05 + p * 0.95, label: label });
    }, mode);

    self.postMessage({ type: "done", result: result,
      expandedSize: expanded.length });

  } catch(err) {
    self.postMessage({ type: "error",
      error: String((err && err.message) || err) });
  }
};
