(function () {
  var MAX_BYTES = 40 * 1024 * 1024;

  var drop = document.getElementById("drop");
  var fileInput = document.getElementById("file");
  var fileInfo = document.getElementById("fileInfo");
  var fileName = document.getElementById("fileName");
  var clearFileBtn = document.getElementById("clearFile");
  var codeBox = document.getElementById("code");
  var runBtn = document.getElementById("run");
  var resetBtn = document.getElementById("reset");
  var statusEl = document.getElementById("status");
  var bar = document.getElementById("bar");
  var barFill = document.getElementById("barFill");
  var outputPanel = document.getElementById("outputPanel");
  var output = document.getElementById("output");
  var copyBtn = document.getElementById("copy");
  var downloadBtn = document.getElementById("download");
  var protectionSel = document.getElementById("protection");

  var pickedFile = null; // File object, takes priority over the textarea
  var worker = null;
  var runBtnIdleText = runBtn.textContent;

  function setProcessing(on) {
    runBtn.disabled = on;
    runBtn.classList.toggle("loading", on);
    runBtn.textContent = on ? "Processing..." : runBtnIdleText;
  }

  function setStatus(msg, kind) {
    statusEl.textContent = msg || "";
    statusEl.className = "status" + (kind ? " " + kind : "");
  }

  function showBar(show) {
    bar.className = "bar" + (show ? " show" : "");
    if (!show) barFill.style.width = "0%";
  }

  function fmtSize(bytes) {
    if (bytes < 1024) return bytes + " B";
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
    return (bytes / (1024 * 1024)).toFixed(2) + " MB";
  }

  function pickFile(file) {
    if (!file) return;
    if (file.size > MAX_BYTES) {
      setStatus("That file is " + fmtSize(file.size) + ". The limit is 40 MB.", "err");
      return;
    }
    pickedFile = file;
    fileName.textContent = file.name + " \u00b7 " + fmtSize(file.size);
    fileInfo.style.display = "flex";
    setStatus("");
  }

  // "drop" is a <label> wrapping the <input>, so a pointer click already
  // opens the file dialog natively; only keyboard activation needs help.
  drop.addEventListener("keydown", function (e) {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); fileInput.click(); }
  });
  fileInput.addEventListener("change", function () {
    if (fileInput.files && fileInput.files[0]) pickFile(fileInput.files[0]);
  });
  ["dragenter", "dragover"].forEach(function (evt) {
    drop.addEventListener(evt, function (e) { e.preventDefault(); drop.classList.add("drag"); });
  });
  ["dragleave", "drop"].forEach(function (evt) {
    drop.addEventListener(evt, function (e) { e.preventDefault(); drop.classList.remove("drag"); });
  });
  drop.addEventListener("drop", function (e) {
    var f = e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) pickFile(f);
  });
  clearFileBtn.addEventListener("click", function () {
    pickedFile = null;
    fileInput.value = "";
    fileInfo.style.display = "none";
  });

  resetBtn.addEventListener("click", function () {
    pickedFile = null;
    fileInput.value = "";
    fileInfo.style.display = "none";
    codeBox.value = "";
    outputPanel.style.display = "none";
    setStatus("");
    showBar(false);
    setProcessing(false);
  });

  function getSourceBytes(cb) {
    if (pickedFile) {
      var reader = new FileReader();
      reader.onload = function () { cb(new Uint8Array(reader.result)); };
      reader.onerror = function () { setStatus("Could not read that file.", "err"); setProcessing(false); };
      reader.readAsArrayBuffer(pickedFile);
      return;
    }
    var text = codeBox.value;
    if (!text.trim()) text = 'print("Hello, Luau!")';
    cb(new TextEncoder().encode(text));
  }

  runBtn.addEventListener("click", function () {
    setProcessing(true);
    outputPanel.style.display = "none";
    showBar(true);
    setStatus("Reading source...");

    getSourceBytes(function (bytes) {
      if (bytes.byteLength > MAX_BYTES) {
        setStatus("That's " + fmtSize(bytes.byteLength) + ". The limit is 40 MB.", "err");
        setProcessing(false);
        showBar(false);
        return;
      }
      function scanMacros(src) {
        var ALL = [
          // ── per-function attributes ─────────────────────────────────────
          { key: "AR_ATTRIBUTES",      label: "AR_ATTRIBUTES(…)",      desc: "Per-function protection attributes" },
          { key: "AR_SECURE",          label: "AR_SECURE",             desc: "Attribute: VM heavy + all guards" },
          { key: "AR_BALANCED",        label: "AR_BALANCED",           desc: "Attribute: VM light + silent hook check" },
          { key: "AR_FAST",            label: "AR_FAST",               desc: "Attribute: VM none, no guards (dev)" },
          { key: "AR_ENCRYPT",         label: "AR_ENCRYPT",            desc: "Attribute: encrypt string/number pool" },
          { key: "AR_ENCRYPT_KEY",     label: "AR_ENCRYPT_KEY(…)",     desc: "Attribute: encrypt with named key watermark" },
          { key: "AR_VM_NONE",         label: "AR_VM_NONE",            desc: "Attribute: skip VM on this function" },
          { key: "AR_VM_LIGHT",        label: "AR_VM_LIGHT",           desc: "Attribute: light VM (CFF)" },
          { key: "AR_VM_HEAVY",        label: "AR_VM_HEAVY",           desc: "Attribute: full VM encode" },
          { key: "AR_GUARD_HOOK",      label: "AR_GUARD_HOOK",         desc: "Attribute: anti-hook crash at entry" },
          { key: "AR_GUARD_HOOK_SILENT",label:"AR_GUARD_HOOK_SILENT",  desc: "Attribute: anti-hook silent at entry" },
          { key: "AR_GUARD_ENV",       label: "AR_GUARD_ENV",          desc: "Attribute: fakeenv at entry" },
          { key: "AR_GUARD_TRUST",     label: "AR_GUARD_TRUST",        desc: "Attribute: trustcheck at entry" },
          { key: "AR_GUARD_SCOPE",     label: "AR_GUARD_SCOPE",        desc: "Attribute: scopelock at entry" },
          { key: "AR_INLINE",          label: "AR_INLINE",             desc: "Attribute: inline hint" },
          { key: "AR_NO_UPVALUES",     label: "AR_NO_UPVALUES",        desc: "Attribute: no upvalue capture hint" },
          { key: "AR_UNROLL",          label: "AR_UNROLL",             desc: "Attribute: loop unroll hint" },
          { key: "AR_DEADCODE",        label: "AR_DEADCODE(…)",        desc: "Attribute: decoy funcs before function" },
          { key: "AR_SPIN",            label: "AR_SPIN(…)",            desc: "Attribute: bogospin at entry" },
          // ── compile-time flags ──────────────────────────────────────────
          { key: "AR_EVAL",            label: "AR_EVAL(…)",           desc: "Compile-time numeric arithmetic (restricted evaluator)" },
          { key: "AR_OBFUSCATED",      label: "AR_OBFUSCATED",        desc: "Compile-time true flag" },
          { key: "AR_LINE",            label: "AR_LINE",               desc: "Inlined line number" },
          // ── compatible aliases from Catph / IronBrew0 ────────────────────
          { key: "FUS_OBFUSCATED",     label: "FUS_OBFUSCATED",       desc: "Alias for AR_OBFUSCATED" },
          { key: "FUS_LINE",           label: "FUS_LINE",             desc: "Alias for AR_LINE" },
          { key: "FUS_ENCSTR",         label: "FUS_ENCSTR(…)",        desc: "Alias for AR_ENCSTR" },
          { key: "FUS_ENCNUM",         label: "FUS_ENCNUM(…)",        desc: "Alias for AR_ENCNUM" },
          { key: "FUS_OPAQUE",         label: "FUS_OPAQUE(…)",        desc: "Alias for AR_OPAQUE" },
          { key: "FUS_CRASH",          label: "FUS_CRASH()",           desc: "Alias for AR_CRASH" },
          { key: "FUS_NO_VIRTUALIZE",  label: "FUS_NO_VIRTUALIZE()",   desc: "Alias for AR_NO_VIRTUALIZE" },
          { key: "FUS_VIRTUALIZE",     label: "FUS_VIRTUALIZE()",      desc: "Alias for AR_VIRTUALIZE" },
          { key: "LC_OBFUSCATED",      label: "LC_OBFUSCATED",        desc: "Alias for AR_OBFUSCATED" },
          { key: "LC_LINE",            label: "LC_LINE",              desc: "Alias for AR_LINE" },
          { key: "LC_ENCSTR",          label: "LC_ENCSTR(…)",         desc: "Alias for AR_ENCSTR" },
          { key: "LC_ENCNUM",          label: "LC_ENCNUM(…)",         desc: "Alias for AR_ENCNUM" },
          { key: "LC_OPAQUE",          label: "LC_OPAQUE(…)",         desc: "Alias for AR_OPAQUE" },
          { key: "LC_CRASH",           label: "LC_CRASH()",            desc: "Alias for AR_CRASH" },
          { key: "LC_NO_VIRTUALIZE",   label: "LC_NO_VIRTUALIZE()",    desc: "Alias for AR_NO_VIRTUALIZE" },
          { key: "LC_VIRTUALIZE",      label: "LC_VIRTUALIZE()",       desc: "Alias for AR_VIRTUALIZE" },
          { key: "LC_JIT_MAX",         label: "LC_JIT_MAX()",          desc: "Alias for AR_JIT_MAX" },
          { key: "LC_VM_MAX",          label: "LC_VM_MAX()",           desc: "Alias for AR_VM_MAX" },
          // ── string / number encoding ────────────────────────────────────
          { key: "AR_ENCSTR",          label: "AR_ENCSTR(…)",          desc: "String pool encryption" },
          { key: "AR_ENCNUM",          label: "AR_ENCNUM(…)",          desc: "Number encoding" },
          { key: "AR_OPAQUE",          label: "AR_OPAQUE(…)",          desc: "Opaque predicate wrapper" },
          { key: "AR_STRBLEND",        label: "AR_STRBLEND(…)",        desc: "String concat splitter" },
          // ── control-flow / crash ────────────────────────────────────────
          { key: "AR_CRASH",           label: "AR_CRASH()",            desc: "Hard crash injection" },
          { key: "AR_DEADBLOCK",       label: "AR_DEADBLOCK()",        desc: "Unreachable dead branch" },
          { key: "AR_BOGOSPIN",        label: "AR_BOGOSPIN(…)",        desc: "Junk work loop (timing noise)" },
          // ── environment / hook detection ────────────────────────────────
          { key: "AR_ANTIHOOK_SILENT", label: "AR_ANTIHOOK_SILENT()",  desc: "Silent hook check (no crash)" },
          { key: "AR_ANTIHOOK",        label: "AR_ANTIHOOK()",         desc: "Anti-hook hard crash guard" },
          { key: "AR_FAKEENV",         label: "AR_FAKEENV()",          desc: "Shadow Roblox globals with dead proxies" },
          { key: "AR_TRUSTCHECK",      label: "AR_TRUSTCHECK()",       desc: "Verify getfenv(0) identity" },
          // ── bytecode / dump hardening ───────────────────────────────────
          { key: "AR_ANTIDUMP",        label: "AR_ANTIDUMP()",         desc: "Char-arithmetic constant-pool scrambler" },
          { key: "AR_HASHCHECK",       label: "AR_HASHCHECK()",        desc: "XOR source-hash integrity guard" },
          // ── source noise ────────────────────────────────────────────────
          { key: "AR_DEADFUNC",        label: "AR_DEADFUNC(…)",        desc: "Dead decoy function injector" },
          { key: "AR_WATERMARK",       label: "AR_WATERMARK(…)",       desc: "Invisible encoded runtime watermark" },
          { key: "AR_SCOPELOCK",       label: "AR_SCOPELOCK()",        desc: "Upvalue identity chain lock" },
          // ── no-op markers (stripped) ────────────────────────────────────
          { key: "AR_NO_VIRTUALIZE",   label: "AR_NO_VIRTUALIZE()",    desc: "Skip VM on this function" },
          { key: "AR_VIRTUALIZE",      label: "AR_VIRTUALIZE()",       desc: "Force VM on this function" },
          { key: "AR_JIT_MAX",         label: "AR_JIT_MAX()",          desc: "Max JIT tier hint" },
          { key: "AR_VM_MAX",          label: "AR_VM_MAX()",           desc: "Max VM protection hint" },
        ];
        var found = [];
        var text = src instanceof Uint8Array
          ? new TextDecoder().decode(src)
          : src;
        ALL.forEach(function(m) {
          var re = new RegExp("\\b" + m.key + "\\b");
          if (re.test(text)) found.push(m);
        });
        return found;
      }

      function renderMacroPins(macros) {
        var existing = document.getElementById("macroPins");
        if (existing) existing.remove();
        if (!macros.length) return;
        var wrap = document.createElement("div");
        wrap.id = "macroPins";
        var title = document.createElement("p");
        title.className = "macro-title";
        title.textContent = "Macros detected in source (" + macros.length + ")";
        wrap.appendChild(title);
        var row = document.createElement("div");
        row.className = "macro-row";
        macros.forEach(function(m) {
          var pin = document.createElement("span");
          pin.className = "macro-pin";
          pin.title = m.desc;
          pin.textContent = m.label;
          row.appendChild(pin);
        });
        wrap.appendChild(row);
        outputPanel.insertBefore(wrap, outputPanel.firstChild);
      }

      function finish(result) {
        showBar(false);
        setProcessing(false);
        setStatus("Obfuscated " + fmtSize(bytes.byteLength) + " of source.", "ok");
        output.textContent = result;
        outputPanel.style.display = "block";
        var macros = scanMacros(typeof bytes !== "string"
          ? new TextDecoder().decode(bytes) : bytes);
        renderMacroPins(macros);
        outputPanel.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
      function fail(msg) {
        showBar(false);
        setProcessing(false);
        setStatus("Failed: " + msg, "err");
      }

      // runs on the main thread when a Worker can't be used (e.g. the page
      // was opened as a local file:// page, which some browsers block workers on)
      function runWithoutWorker(reason) {
        setStatus((reason ? reason + " \u2014 " : "") + "running without a background worker...");
        setTimeout(function () {
          try {
            // Stage 1: compiler (macro + attribute expansion)
            var srcText = new TextDecoder().decode(bytes);
            var expanded = self.Compiler ? self.Compiler.compile(srcText) : srcText;
            // Stage 2: encode
            var srcBytes2 = new TextEncoder().encode(expanded);
            var result = self.ObfuscateCore.obfuscate(srcBytes2, function (p, label) {
              barFill.style.width = Math.round(p * 100) + "%";
            }, protectionSel.value);
            finish(result);
          } catch (err) {
            fail(String((err && err.message) || err));
          }
        }, 30);
      }

      var canUseWorker = typeof Worker !== "undefined" && window.location.protocol !== "file:";
      if (!canUseWorker) {
        runWithoutWorker(
          window.location.protocol === "file:"
            ? "Can't start a background worker from a local file"
            : "Background workers aren't available here"
        );
        return;
      }

      try {
        if (worker) worker.terminate();
        worker = new Worker("worker.js");
      } catch (err) {
        runWithoutWorker("Couldn't start a background worker");
        return;
      }

      worker.onmessage = function (e) {
        var msg = e.data;
        if (msg.type === "progress") {
          barFill.style.width = Math.round(msg.progress * 100) + "%";
          setStatus(msg.label);
        } else if (msg.type === "done") {
          finish(msg.result);
        } else if (msg.type === "error") {
          fail(msg.error);
        }
      };
      worker.onerror = function () {
        runWithoutWorker("Background worker failed to load");
      };
      // Send source as a string so worker.js can run compiler.js first.
      var sourceText = new TextDecoder().decode(bytes);
      worker.postMessage({ src: sourceText, mode: protectionSel.value });
    });
  });

  copyBtn.addEventListener("click", function () {
    var text = output.textContent;
    function done() {
      var old = copyBtn.textContent;
      copyBtn.textContent = "Copied";
      setTimeout(function () { copyBtn.textContent = old; }, 1600);
    }
    if (navigator.clipboard) {
      navigator.clipboard.writeText(text).then(done, function () {});
    } else {
      var t = document.createElement("textarea");
      t.value = text; document.body.appendChild(t); t.select();
      try { document.execCommand("copy"); done(); } catch (e) {}
      document.body.removeChild(t);
    }
  });

  downloadBtn.addEventListener("click", function () {
    var blob = new Blob([output.textContent], { type: "text/plain" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    var base = pickedFile ? pickedFile.name.replace(/\.lua$/i, "") : "script";
    a.href = url;
    a.download = base + ".obfuscated.lua";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
  });
})();
