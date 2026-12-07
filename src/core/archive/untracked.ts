import { gunzipSync, gzipSync } from "node:zlib";
import { TeleportError, type RejectedFileItem } from "../errors/teleport-error";
import { resolveTeleportLimits, type TeleportLimits } from "../types/bundle";
import { decodeUstar, encodeUstar, type TarEntry } from "./ustar";

const BINARY_PROBE_BYTES = 8192;
const TAR_OVERHEAD_PER_FILE = 1024;
const TAR_TRAILER_BYTES = 2048;

export interface UntrackedFileInput {
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly mode: number;
}

export function isBinaryContent(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.byteLength, BINARY_PROBE_BYTES);
  for (let i = 0; i < limit; i++) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

export function packUntrackedFiles(
  files: readonly UntrackedFileInput[],
  limitOverrides?: Partial<TeleportLimits>,
): string | null {
  if (files.length === 0) return null;

  const limits = resolveTeleportLimits(limitOverrides);
  const binaries: RejectedFileItem[] = [];
  const oversized: RejectedFileItem[] = [];
  let totalBytes = 0;

  for (const file of files) {
    if (isBinaryContent(file.bytes)) {
      binaries.push({ path: file.path, reason: "contains NUL byte (binary file)", bytes: file.bytes.byteLength });
    }
    if (file.bytes.byteLength > limits.maxUntrackedFileBytes) {
      oversized.push({
        path: file.path,
        reason: `exceeds per-file limit of ${limits.maxUntrackedFileBytes} bytes`,
        bytes: file.bytes.byteLength,
      });
    }
    totalBytes += file.bytes.byteLength;
  }

  if (binaries.length > 0) {
    throw new TeleportError(
      "binary_file_refused",
      `Refused binary untracked file(s): ${binaries.map((b) => b.path).join(", ")}.`,
      { rejected: { binaries } },
    );
  }

  if (oversized.length > 0 || totalBytes > limits.maxUntrackedTotalBytes) {
    throw new TeleportError(
      "size_limit_exceeded",
      `Untracked files exceed limit (${totalBytes} bytes > ${limits.maxUntrackedTotalBytes} bytes).`,
      {
        bytes: totalBytes,
        limitBytes: limits.maxUntrackedTotalBytes,
        ...(oversized.length > 0 ? { rejected: { oversized } } : {}),
      },
    );
  }

  const tarEntries: TarEntry[] = files.map((file) => ({
    path: file.path,
    content: file.bytes,
    mode: file.mode,
  }));
  const tarBytes = encodeUstar(tarEntries);
  const gzBytes = gzipSync(tarBytes);
  return Buffer.from(gzBytes).toString("base64");
}

export function unpackUntrackedArchive(
  base64Archive: string | null,
  limitOverrides?: Partial<TeleportLimits>,
): TarEntry[] {
  if (base64Archive === null) return [];
  const limits = resolveTeleportLimits(limitOverrides);
  const gzBytes = Buffer.from(base64Archive, "base64");
  if (gzBytes.byteLength > limits.maxUntrackedTotalBytes) {
    throw new TeleportError(
      "size_limit_exceeded",
      `Compressed untracked archive exceeds ${limits.maxUntrackedTotalBytes} bytes.`,
      { bytes: gzBytes.byteLength, limitBytes: limits.maxUntrackedTotalBytes, reason: "untracked_archive" },
    );
  }

  const maxTarBytes = limits.maxUntrackedTotalBytes + 2048 * TAR_OVERHEAD_PER_FILE + TAR_TRAILER_BYTES;
  let tarBytes: Uint8Array;
  try {
    tarBytes = gunzipSync(gzBytes, { maxOutputLength: maxTarBytes });
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "ERR_BUFFER_TOO_LARGE") {
      throw new TeleportError(
        "size_limit_exceeded",
        `Decompressed untracked archive exceeds safe ceiling (${maxTarBytes} bytes).`,
        { limitBytes: maxTarBytes, reason: "untracked_archive_gunzip" },
      );
    }
    throw new TeleportError("unsafe_archive_entry", "Failed to decompress gzip untracked archive.");
  }

  const entries = decodeUstar(tarBytes, limits.maxUntrackedTotalBytes);
  const binaries: RejectedFileItem[] = [];
  for (const entry of entries) {
    if (entry.content.byteLength > limits.maxUntrackedFileBytes) {
      throw new TeleportError(
        "size_limit_exceeded",
        `Unpacked file ${entry.path} exceeds per-file limit of ${limits.maxUntrackedFileBytes} bytes.`,
        { bytes: entry.content.byteLength, limitBytes: limits.maxUntrackedFileBytes, path: entry.path },
      );
    }
    if (isBinaryContent(entry.content)) {
      binaries.push({ path: entry.path, reason: "contains NUL byte (binary file)", bytes: entry.content.byteLength });
    }
  }
  if (binaries.length > 0) {
    throw new TeleportError(
      "binary_file_refused",
      `Refused binary file(s) in incoming archive: ${binaries.map((b) => b.path).join(", ")}.`,
      { rejected: { binaries } },
    );
  }
  return entries;
}
