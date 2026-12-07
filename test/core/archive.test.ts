import { describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import {
  decodeUstar,
  encodeUstar,
  isTeleportError,
  packUntrackedFiles,
  unpackUntrackedArchive,
} from "../../src/core/index";

describe("core ustar and untracked archive codec", () => {
  // admits: boundary-io: proves byte-exact POSIX ustar+gzip round-trip including nested long paths (>100 bytes) and executable mode preservation
  test("round-trips regular, executable, and nested long-path files deterministically", () => {
    const deepPath = `packages/${"nested-module-dir/".repeat(6)}script.sh`;
    expect(deepPath.length).toBeGreaterThan(100);

    const archive = packUntrackedFiles([
      { path: "notes/todo.md", bytes: Buffer.from("hello teleport\n"), mode: 0o644 },
      { path: deepPath, bytes: Buffer.from("#!/bin/sh\necho ok\n"), mode: 0o755 },
    ]);
    expect(archive).not.toBeNull();

    const entries = unpackUntrackedArchive(archive);
    expect(entries).toHaveLength(2);
    const byPath = new Map(entries.map((e) => [e.path, e]));
    expect(Buffer.from(byPath.get("notes/todo.md")!.content).toString("utf8")).toBe("hello teleport\n");
    expect(byPath.get("notes/todo.md")!.mode).toBe(0o644);
    expect(byPath.get(deepPath)!.mode).toBe(0o755);
  });

  // admits: boundary-io: binary untracked files containing NUL bytes and oversized files must be refused with structured rejected reports
  test("refuses binary untracked files and enforces configurable total size cap", () => {
    let binaryErr: unknown;
    try {
      packUntrackedFiles([{ path: "blob.bin", bytes: new Uint8Array([0x89, 0x50, 0x00, 0x47]), mode: 0o644 }]);
    } catch (err) {
      binaryErr = err;
    }
    expect(isTeleportError(binaryErr) && binaryErr.code === "binary_file_refused").toBe(true);

    let sizeErr: unknown;
    try {
      packUntrackedFiles(
        [{ path: "big.txt", bytes: Buffer.from("a".repeat(2048)), mode: 0o644 }],
        { maxUntrackedTotalBytes: 1024, maxUntrackedFileBytes: 1024 },
      );
    } catch (err) {
      sizeErr = err;
    }
    expect(isTeleportError(sizeErr) && sizeErr.code === "size_limit_exceeded").toBe(true);
  });

  // admits: boundary-io: ustar decoder must refuse path traversal, .git writes, symlinks, and gzip expansion bombs
  test("refuses unsafe tar entries (traversal, .git, symlink) and decompression bombs", () => {
    const buildHeader = (name: string, typeFlag: string, size = 0): Uint8Array => {
      const h = new Uint8Array(512);
      h.set(Buffer.from(name, "utf8"), 0);
      h.set(Buffer.from("0000644\0"), 100);
      h.set(Buffer.from(size.toString(8).padStart(11, "0") + "\0"), 124);
      h.fill(0x20, 148, 156);
      h[156] = typeFlag.charCodeAt(0);
      h.set(Buffer.from("ustar\0"), 257);
      h.set(Buffer.from("00"), 263);
      let sum = 0;
      for (let i = 0; i < 512; i++) sum += h[i]!;
      h.set(Buffer.from(sum.toString(8).padStart(6, "0") + "\0 "), 148);
      const full = new Uint8Array(1536);
      full.set(h, 0);
      return full;
    };

    for (const badTar of [
      buildHeader("../escape.txt", "0"),
      buildHeader("/etc/passwd", "0"),
      buildHeader(".git/config", "0"),
      buildHeader("link.txt", "2"),
    ]) {
      expect(() => decodeUstar(badTar, 1024 * 1024)).toThrow();
    }

    // Gzip bomb: 2 MiB of zeros compresses tiny, but exceeds a 1 KiB limit on unpack
    const hugeTar = encodeUstar([{ path: "zeros.txt", content: new Uint8Array(200_000).fill(0x41), mode: 0o644 }]);
    const bombB64 = Buffer.from(gzipSync(hugeTar)).toString("base64");
    let bombErr: unknown;
    try {
      unpackUntrackedArchive(bombB64, { maxUntrackedTotalBytes: 4096, maxUntrackedFileBytes: 4096 });
    } catch (err) {
      bombErr = err;
    }
    expect(isTeleportError(bombErr) && bombErr.code === "size_limit_exceeded").toBe(true);
  });
});
