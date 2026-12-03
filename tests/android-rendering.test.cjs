const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const ts = require("typescript");

function load(file, mocks = {}) {
  const module = { exports: {} };
  const js = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;
  new Function("exports", "require", "module", js)(
    module.exports,
    (name) => {
      if (name in mocks) return mocks[name];
      if (name.startsWith(".")) {
        const base = path.resolve(path.dirname(file), name);
        const resolved = fs.existsSync(base + ".ts")
          ? base + ".ts"
          : fs.existsSync(base + ".tsx")
            ? base + ".tsx"
            : base;
        return load(resolved, mocks);
      }
      return require(name);
    },
    module,
  );
  return module.exports;
}

function nodes(value) {
  if (Array.isArray(value)) return value.flatMap(nodes);
  return value && typeof value === "object" && value.props
    ? [value, ...nodes(value.props.children)]
    : [];
}

function walkFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) out.push(full);
  }
  return out;
}

test("client and shared modules avoid Hermes-unsafe Unicode property escapes and lookbehinds", () => {
  for (const root of ["../client", "../shared"]) {
    for (const file of walkFiles(path.resolve(__dirname, root))) {
      const src = fs.readFileSync(file, "utf8");
      assert.ok(!/\\p\{/.test(src), `Must not use Unicode property escapes in ${file}`);
      assert.ok(!/\(\?</.test(src), `Must not use RegExp lookbehind in ${file}`);
    }
  }

  const { hexToRgba } = load(
    path.resolve(__dirname, "../client/components/markdown/hex-color.ts"),
  );
  assert.equal(hexToRgba("#f00"), "rgba(255, 0, 0, 1)");
  assert.equal(hexToRgba("#0f08"), "rgba(0, 255, 0, 0.533)");
  assert.equal(hexToRgba("#11223380"), "rgba(17, 34, 51, 0.502)");

  const { headingSlugs } = load(path.resolve(__dirname, "../client/file-link.ts"));
  assert.deepEqual(headingSlugs(["Hello World!", "Hello World!", "C++ & Rust (v1.0)", "Café ☕"]), [
    "hello-world",
    "hello-world-1",
    "c--rust-v10",
    "café",
  ]);
});

test("Android SyntaxHighlightBlock bounds RPC slice, chunks large/streaming blocks, and avoids nested selectable Text", () => {
  let request;
  let state = [];
  let cursor = 0;
  const foldState = { folded: false, open: true, setOpen() {} };

  const mocks = {
    react: {
      Fragment: "Fragment",
      useState: (initial) => {
        const i = cursor++;
        state[i] ??= initial;
        return [state[i], (v) => (state[i] = typeof v === "function" ? v(state[i]) : v)];
      },
      useMemo: (fn) => fn(),
      useCallback: (fn) => fn,
      useEffect() {},
    },
    "react-native": {
      View: "View",
      Text: "Text",
      Pressable: "Button",
      Modal: "Modal",
      ScrollView: "ScrollView",
      Platform: { OS: "android" },
      StyleSheet: { create: (x) => x },
    },
    "@getpaseo/plugin/client/react-native": { copyText: async () => {} },
    "./markdown/link-style": { LINK_UNDERLINE: "underline", plainLinkProps: () => ({}) },
    "./glyph": { Glyph: "Glyph" },
    "./frosted": { frosted: {} },
    "./view-props": { surfaceProps: () => ({}) },
    "./glow": { glowing: () => ({}) },
    "./motion": { Pop: "Pop" },
    "./theme-tokens": { radius: { card: 12, block: 8, chip: 5 } },
    "./file-type-logo": { detectFileType: () => "typescript", FileTypeLogo: "Logo" },
    "./selection": { selectableSurface: {}, unselectable: {} },
    "./selection-actions": { selectionCodeSurface: {}, selectionSurface: {} },
    "./text-selection": {
      TextSelectionDialog: "SelectionDialog",
      touchSelectionEnabled: false,
      useTextSelection: () => ({ snapshot: null, openSelection() {}, closeSelection() {} }),
      longPressSelection: () => ({}),
    },
    "../highlight": {
      useHighlightedLines: (input) => {
        request = input;
        return { lines: null, diffLines: null };
      },
    },
    "../output-paths": { findOutputPaths: () => [] },
    "../fold": {
      planFold: (total, limit) => (limit > 0 && total > limit ? { head: limit, tail: 0, hidden: total - limit } : null),
      useFold: () => foldState,
    },
    "./fold-bar": { FoldBar: "FoldBar" },
  };

  const { SyntaxHighlightBlock, renderTerminalOutput } = load(
    path.resolve(__dirname, "../client/components/syntax-highlight.tsx"),
    mocks,
  );
  const tokens = {
    isDark: true,
    fs: (x) => x,
    fontUi: "sans-serif",
    fontMono: "monospace",
    fontCode: "monospace",
    syntax: {
      keyword: "#f00",
      string: "#0f0",
      number: "#00f",
      comment: "#888",
      property: "#0ff",
      function: "#f0f",
      diffAddBg: "#030",
      diffAddMarker: "#0f0",
      diffAddEmphasisBg: "#060",
      diffRemoveBg: "#300",
      diffRemoveMarker: "#f00",
      diffRemoveEmphasisBg: "#600",
      hunk: "#888",
    },
    foreground: "#fff",
    foregroundMuted: "#aaa",
    foregroundSubtle: "#777",
    accent: "#09f",
    accentBg: "#024",
    surface0: "#111",
    surface1: "#222",
    surface2: "#333",
    surfaceCodeGlass: "#181818",
    borderSubtle: "#333",
    boxShadow: {},
    success: "#0f0",
    danger: "#f00",
    warning: "#ff0",
  };

  // 1. Large 500-line block on Android uses chunked plain Text + pagination + skips RPC
  const bigCode = Array.from({ length: 500 }, (_, i) => `const line${i} = ${i};`).join("\n");
  cursor = 0;
  state = [];
  const bigTree = SyntaxHighlightBlock({ code: bigCode, language: "typescript", tokens });
  const bigTexts = nodes(bigTree).filter((n) => n.type === "Text" && n.props.textBreakStrategy === "simple");
  assert.equal(request.skip, true, "Large expanded Android block skips Shiki RPC");
  assert.equal(request.fast, true, "Android always requests fast Go tokenizer mode");
  assert.ok(bigTexts.length <= 5, `Expected chunked Text blocks, got ${bigTexts.length}`);
  assert.ok(
    nodes(bigTree).some((n) => n.type === "FoldBar" && n.props.hidden === 340),
    "Large expanded block paginates remaining 340 lines behind FoldBar",
  );

  // 2. Streaming block on Android disables selectable on rendered code Text
  cursor = 0;
  state = [];
  const streamTree = SyntaxHighlightBlock({
    code: "const a = 1;\nconst b = 2;",
    language: "typescript",
    tokens,
    streaming: true,
  });
  const streamCodeTexts = nodes(streamTree).filter((n) => n.type === "Text" && n.props.textBreakStrategy === "simple");
  assert.ok(streamCodeTexts.length >= 1);
  assert.ok(
    streamCodeTexts.every((n) => n.props.selectable === false),
    "Streaming code Text must not be selectable on Android",
  );

  // 3. Small rich block on Android never puts selectable on nested token <Text> spans
  cursor = 0;
  state = [];
  const smallTree = SyntaxHighlightBlock({
    code: 'const x = "hello"; // comment',
    language: "typescript",
    tokens,
  });
  assert.equal(request.skip, false);
  assert.equal(request.maxLines, 80);
  const outerLineText = nodes(smallTree).find((n) => n.type === "Text" && n.props.textBreakStrategy === "simple");
  const nestedTexts = nodes(outerLineText.props.children).filter((n) => n.type === "Text");
  assert.ok(nestedTexts.length > 0, "Small block still highlights tokens");
  assert.ok(
    nestedTexts.every((n) => n.props.selectable === undefined),
    "Nested token Text spans must not set selectable",
  );

  // 4. Large terminal output falls back to plain string on Android
  const bigTerm = Array.from({ length: 100 }, (_, i) => `PASS test ${i}`).join("\n");
  assert.equal(typeof renderTerminalOutput(bigTerm, tokens), "string");
});

test("ImageViewer returns null when hidden so Android mounts no idle Modals", () => {
  const mocks = {
    react: {
      useState: (v) => [v, () => {}],
      useRef: (v) => ({ current: v }),
      useEffect() {},
      useCallback: (fn) => fn,
    },
    "react-native": {
      View: "View",
      Text: "Text",
      Pressable: "Pressable",
      Image: "Image",
      Modal: "Modal",
      Platform: { OS: "android" },
      StyleSheet: { create: (x) => x, absoluteFill: {} },
      useWindowDimensions: () => ({ width: 400, height: 800 }),
    },
    "./glyph": { Glyph: "Glyph" },
    "./selection": { unselectable: {} },
  };
  const { ImageViewer } = load(
    path.resolve(__dirname, "../client/components/image-viewer.tsx"),
    mocks,
  );
  const hidden = ImageViewer({
    visible: false,
    uri: "data:image/png;base64,AAAA",
    label: "shot.png",
    onClose() {},
  });
  assert.equal(hidden, null);
});

test("Go native daemon worker handles ping, fast highlight, locate, and image thumbnailing", () => {
  const ext = process.platform === "win32" ? ".exe" : "";
  const bin = path.resolve(__dirname, `../server/worker/bin/refined-chat-worker${ext}`);
  if (!fs.existsSync(bin)) {
    spawnSync(process.execPath, [path.resolve(__dirname, "../server/worker/build.cjs")], {
      stdio: "inherit",
    });
  }
  assert.ok(fs.existsSync(bin), "Go worker binary should be compiled");

  const heroPath = path.resolve(__dirname, "../images/hero.png");
  const pkgPath = path.resolve(__dirname, "../package.json");
  const requests = [
    { id: 1, op: "ping", payload: {} },
    {
      id: 2,
      op: "highlight_fast",
      payload: { code: "const a = 1;\nconst b = 2;\nconst c = 3;", language: "typescript", dark: true, maxLines: 2 },
    },
    {
      id: 3,
      op: "locate",
      payload: { path: pkgPath, needle: '"name": "refined-chat"', maxBytes: 1024 * 1024 },
    },
    {
      id: 4,
      op: "thumbnail",
      payload: { path: heroPath, maxDimension: 320, maxBytes: 3 * 1024 * 1024 },
    },
  ];
  const input = requests.map((r) => JSON.stringify(r)).join("\n") + "\n";
  const proc = spawnSync(bin, [], { input, encoding: "utf8" });
  assert.equal(proc.status, 0, proc.stderr);

  const answers = proc.stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  assert.equal(answers.length, 4);
  assert.deepEqual(answers[0].result, { ok: true });
  assert.equal(answers[1].result.lines.length, 2, "maxLines slices before tokenizing");
  assert.equal(answers[2].result.line, 2, "locate finds exact 1-based line in package.json");
  assert.ok(answers[3].result.dataUri.startsWith("data:image/"), "thumbnail emits data URI");
  const rawSize = fs.statSync(heroPath).size;
  const thumbBase64 = answers[3].result.dataUri.split(",")[1];
  const thumbBytes = Buffer.from(thumbBase64, "base64").length;
  assert.ok(
    thumbBytes < rawSize / 3,
    `Expected Go thumbnail (${thumbBytes} B) to be much smaller than raw image (${rawSize} B)`,
  );
});
