import { execFile } from "node:child_process";
import { mkdtemp, writeFile, unlink, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

// A provider's file list supplies the exact member name. Never extract archive
// paths to disk, accept wildcards/list files, or pass arguments through a shell.
export async function readAssrtRar(bytes: Buffer, member: string, limit: number, signal?: AbortSignal) {
  if (process.platform !== "win32" || bytes.subarray(0, 6).toString("hex") !== "526172211a07" ||
      !/^(?![-@])[^/\\:*?"<>|\x00-\x1f]{1,235}\.(srt|ass|ssa|vtt|sup)$/i.test(member)) {
    throw new Error("Unsupported RAR member");
  }
  signal?.throwIfAborted();
  const directory = await mkdtemp(path.join(tmpdir(), "mediary-sub-"));
  const archive = path.join(directory, "sub.rar");
  try {
    await writeFile(archive, bytes, { flag: "wx" });
    const { stdout } = await run("C:\\Program Files\\7-Zip\\7z.exe",
      ["x", "-so", "-spd", "-p-", "-y", bytes[6] === 1 ? "-tRar5" : "-tRar", archive, "--", member],
      { cwd: directory, encoding: "buffer", maxBuffer: limit, timeout: 7000, windowsHide: true, ...(signal ? { signal } : {}) });
    if (!stdout.length || stdout.length > limit) throw new Error("Invalid RAR subtitle size");
    return stdout;
  } finally {
    await unlink(archive).catch(() => {});
    await rmdir(directory).catch(() => {});
  }
}
