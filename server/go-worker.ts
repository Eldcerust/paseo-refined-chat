import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { access, mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { HighlightLine } from "../shared/highlight-rpc";

export interface ThumbnailWorkerResult {
  dataUri: string;
  mime: string;
  width: number;
  height: number;
  bytes: number;
}

export interface LocateWorkerResult {
  line: number | null;
}

export interface FastHighlightWorkerResult {
  lines: HighlightLine[];
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const BIN_NAME = process.platform === "win32" ? "refined-chat-worker.exe" : "refined-chat-worker";
const CALL_TIMEOUT_MS = 4_000;

let workerProcess: ChildProcessWithoutNullStreams | null = null;
let workerReady: Promise<ChildProcessWithoutNullStreams | null> | null = null;
let workerUnavailable = false;
let nextId = 1;
let stdoutBuffer = "";
const pending = new Map<number, PendingCall>();

async function exists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

function candidateBaseDirs(): string[] {
  const dirs = new Set<string>();
  try {
    const here = typeof __dirname === "string" ? __dirname : dirname(fileURLToPath(import.meta.url));
    dirs.add(here);
    dirs.add(resolve(here, ".."));
  } catch {
    // Bundled environments may not expose import.meta.url.
  }
  try {
    dirs.add(process.cwd());
  } catch {
    // Ignore unavailable cwd.
  }
  return [...dirs];
}

async function resolveBinaryPath(): Promise<string | null> {
  const bases = candidateBaseDirs();
  for (const base of bases) {
    for (const candidate of [
      join(base, "worker", "bin", BIN_NAME),
      join(base, "server", "worker", "bin", BIN_NAME),
    ]) {
      if (await exists(candidate)) return candidate;
    }
  }

  // Lazy one-time build if the Go source sits beside the plugin and `go` is installed.
  for (const base of bases) {
    for (const workerDir of [join(base, "worker"), join(base, "server", "worker")]) {
      if (!(await exists(join(workerDir, "main.go")))) continue;
      const binDir = join(workerDir, "bin");
      const outPath = join(binDir, BIN_NAME);
      try {
        await mkdir(binDir, { recursive: true });
        const ok = await new Promise<boolean>((done) => {
          const child = spawn("go", ["build", "-trimpath", "-ldflags=-s -w", "-o", outPath, "."], {
            cwd: workerDir,
            stdio: "ignore",
          });
          child.on("error", () => done(false));
          child.on("exit", (code) => done(code === 0));
        });
        if (ok && (await exists(outPath))) return outPath;
      } catch {
        // Fall through to JS fallback.
      }
    }
  }
  return null;
}

function rejectAll(reason: string): void {
  for (const [id, entry] of pending) {
    clearTimeout(entry.timer);
    entry.reject(new Error(reason));
    pending.delete(id);
  }
}

function attachProcess(child: ChildProcessWithoutNullStreams): void {
  stdoutBuffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdoutBuffer += chunk;
    let newline = stdoutBuffer.indexOf("\n");
    while (newline !== -1) {
      const line = stdoutBuffer.slice(0, newline).trim();
      stdoutBuffer = stdoutBuffer.slice(newline + 1);
      if (line) {
        try {
          const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: string };
          if (typeof msg.id === "number") {
            const entry = pending.get(msg.id);
            if (entry) {
              pending.delete(msg.id);
              clearTimeout(entry.timer);
              if (msg.error) entry.reject(new Error(msg.error));
              else entry.resolve(msg.result);
            }
          }
        } catch {
          // Ignore malformed stdout lines.
        }
      }
      newline = stdoutBuffer.indexOf("\n");
    }
  });

  const onDead = () => {
    if (workerProcess === child) {
      workerProcess = null;
      workerReady = null;
    }
    rejectAll("go worker exited");
  };
  child.on("error", onDead);
  child.on("exit", onDead);
  child.stdin.on("error", () => {});
  child.stderr.on("data", () => {});
}

async function getWorker(): Promise<ChildProcessWithoutNullStreams | null> {
  if (workerUnavailable) return null;
  if (workerProcess && !workerProcess.killed) return workerProcess;
  if (!workerReady) {
    workerReady = (async () => {
      const binary = await resolveBinaryPath();
      if (!binary) {
        workerUnavailable = true;
        return null;
      }
      const child = spawn(binary, [], { stdio: ["pipe", "pipe", "pipe"] });
      workerProcess = child;
      attachProcess(child);
      return child;
    })().catch(() => {
      workerReady = null;
      return null;
    });
  }
  return workerReady;
}

async function callWorker<T>(op: string, payload: unknown): Promise<T | null> {
  const child = await getWorker();
  if (!child) return null;

  const id = nextId++;
  return new Promise<T | null>((resolveCall) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      resolveCall(null);
    }, CALL_TIMEOUT_MS);

    pending.set(id, {
      resolve: (value) => resolveCall(value as T),
      reject: () => resolveCall(null),
      timer,
    });

    try {
      child.stdin.write(`${JSON.stringify({ id, op, payload })}\n`, (err) => {
        if (err) {
          const entry = pending.get(id);
          if (entry) {
            pending.delete(id);
            clearTimeout(entry.timer);
          }
          resolveCall(null);
        }
      });
    } catch {
      const entry = pending.get(id);
      if (entry) {
        pending.delete(id);
        clearTimeout(entry.timer);
      }
      resolveCall(null);
    }
  });
}

/** Downscales PNG/JPEG/GIF natively in Go off the Node event loop. */
export function goThumbnailImage(
  path: string,
  maxDimension: number,
  maxBytes: number,
): Promise<ThumbnailWorkerResult | null> {
  return callWorker<ThumbnailWorkerResult>("thumbnail", { path, maxDimension, maxBytes });
}

/** Locates an unambiguous text match in a file natively in Go. */
export function goLocateText(
  path: string,
  needle: string,
  maxBytes: number,
): Promise<LocateWorkerResult | null> {
  return callWorker<LocateWorkerResult>("locate", { path, needle, maxBytes });
}

/** Fast consolidated lexical highlighting off the Node event loop. */
export function goFastHighlight(
  code: string,
  language: string,
  dark: boolean,
  maxLines = 0,
): Promise<FastHighlightWorkerResult | null> {
  return callWorker<FastHighlightWorkerResult>("highlight_fast", {
    code,
    language,
    dark,
    maxLines,
  });
}

/** Stops the persistent Go helper subprocess when the plugin unloads. */
export function stopGoWorker(): void {
  rejectAll("plugin stopped");
  if (workerProcess) {
    try {
      workerProcess.kill();
    } catch {
      // Already dead.
    }
    workerProcess = null;
  }
  workerReady = null;
}
