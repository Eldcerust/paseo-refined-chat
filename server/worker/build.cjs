const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const workerDir = __dirname;
const binDir = path.join(workerDir, "bin");
const ext = process.platform === "win32" ? ".exe" : "";
const outFile = path.join(binDir, `refined-chat-worker${ext}`);

// Optional accelerator: if Go is absent on a host, skip cleanly and let the
// Node.js fallback handle every RPC without breaking plugin installation.
const probe = spawnSync("go", ["version"], { stdio: "ignore" });
if (probe.error || probe.status !== 0) {
  process.exit(0);
}

fs.mkdirSync(binDir, { recursive: true });
const build = spawnSync("go", ["build", "-trimpath", "-ldflags=-s -w", "-o", outFile, "."], {
  cwd: workerDir,
  stdio: "inherit",
});

if (build.error || build.status !== 0) {
  // Never fail plugin installation if the optional native worker cannot compile.
  process.exit(0);
}
