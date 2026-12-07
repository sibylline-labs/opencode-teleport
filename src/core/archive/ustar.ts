import { TeleportError } from "../errors/teleport-error";

const BLOCK_SIZE = 512;
const USTAR_MAGIC = "ustar\0";
const USTAR_VERSION = "00";

export interface TarEntry {
  readonly path: string;
  readonly content: Uint8Array;
  readonly mode: number;
}

export function validateSafeRelativePath(rawPath: string): string {
  if (rawPath.length === 0 || rawPath.includes("\0") || rawPath.includes("\\")) {
    throw new TeleportError("unsafe_archive_entry", "Archive entry path contains forbidden characters.", {
      rejected: { unsafeEntries: [{ path: rawPath, reason: "forbidden characters or empty path" }] },
    });
  }
  if (rawPath.startsWith("/") || /^[A-Za-z]:/.test(rawPath)) {
    throw new TeleportError("unsafe_archive_entry", "Archive entry must be a relative path.", {
      rejected: { unsafeEntries: [{ path: rawPath, reason: "absolute path" }] },
    });
  }
  const normalized = rawPath.replace(/^\.\/+/, "");
  const segments = normalized.split("/");
  if (segments.some((s) => s.length === 0 || s === "." || s === "..")) {
    throw new TeleportError("unsafe_archive_entry", "Archive entry contains unsafe path segment.", {
      rejected: { unsafeEntries: [{ path: rawPath, reason: "path traversal or empty segment" }] },
    });
  }
  if (segments[0] === ".git") {
    throw new TeleportError("unsafe_archive_entry", "Archive entry cannot write into .git directory.", {
      rejected: { unsafeEntries: [{ path: rawPath, reason: "writes into .git" }] },
    });
  }
  return normalized;
}

function splitUstarName(path: string): { readonly name: string; readonly prefix: string } {
  const pathBytes = Buffer.byteLength(path, "utf8");
  if (pathBytes <= 100) return { name: path, prefix: "" };
  for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1)) {
    const prefix = path.slice(0, i);
    const name = path.slice(i + 1);
    if (Buffer.byteLength(prefix, "utf8") <= 155 && Buffer.byteLength(name, "utf8") <= 100) {
      return { name, prefix };
    }
  }
  throw new TeleportError("unsafe_archive_entry", `Untracked path exceeds POSIX ustar length limit: ${path}`, {
    rejected: { unsafeEntries: [{ path, reason: "path exceeds ustar 255-byte limit" }] },
  });
}

function writeAscii(buf: Uint8Array, offset: number, maxLen: number, value: string): void {
  const bytes = Buffer.from(value, "utf8");
  const count = Math.min(bytes.length, maxLen);
  buf.set(bytes.subarray(0, count), offset);
}

function writeOctal(buf: Uint8Array, offset: number, length: number, value: number): void {
  const octal = value.toString(8).padStart(length - 1, "0");
  writeAscii(buf, offset, length - 1, octal);
  buf[offset + length - 1] = 0;
}

function computeChecksum(header: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < BLOCK_SIZE; i++) {
    sum += i >= 148 && i < 156 ? 0x20 : (header[i] ?? 0);
  }
  return sum;
}

function readCString(buf: Uint8Array, offset: number, length: number): string {
  let end = offset;
  const limit = offset + length;
  while (end < limit && buf[end] !== 0) end++;
  return Buffer.from(buf.subarray(offset, end)).toString("utf8");
}

function readOctal(buf: Uint8Array, offset: number, length: number): number {
  const text = readCString(buf, offset, length).trim();
  if (text.length === 0) return 0;
  if (!/^[0-7]+$/.test(text)) {
    throw new TeleportError("unsafe_archive_entry", "Invalid octal header field in tar archive.");
  }
  return Number.parseInt(text, 8);
}

function isZeroBlock(buf: Uint8Array, offset: number): boolean {
  for (let i = 0; i < BLOCK_SIZE; i++) {
    if (buf[offset + i] !== 0) return false;
  }
  return true;
}

export function encodeUstar(entries: readonly TarEntry[]): Uint8Array {
  const sorted = [...entries].sort((a, b) => a.path.localeCompare(b.path));
  const chunks: Uint8Array[] = [];

  for (const entry of sorted) {
    const safePath = validateSafeRelativePath(entry.path);
    const { name, prefix } = splitUstarName(safePath);
    const header = new Uint8Array(BLOCK_SIZE);
    const mode = (entry.mode & 0o111) !== 0 ? 0o755 : 0o644;

    writeAscii(header, 0, 100, name);
    writeOctal(header, 100, 8, mode);
    writeOctal(header, 108, 8, 0);
    writeOctal(header, 116, 8, 0);
    writeOctal(header, 124, 12, entry.content.byteLength);
    writeOctal(header, 136, 12, 0);
    header.fill(0x20, 148, 156);
    header[156] = 0x30; // '0' regular file
    writeAscii(header, 257, 6, USTAR_MAGIC);
    writeAscii(header, 263, 2, USTAR_VERSION);
    if (prefix.length > 0) writeAscii(header, 345, 155, prefix);

    const checksum = computeChecksum(header);
    const chkText = checksum.toString(8).padStart(6, "0");
    writeAscii(header, 148, 6, chkText);
    header[154] = 0;
    header[155] = 0x20;

    chunks.push(header);
    if (entry.content.byteLength > 0) {
      chunks.push(entry.content);
      const rem = entry.content.byteLength % BLOCK_SIZE;
      if (rem !== 0) chunks.push(new Uint8Array(BLOCK_SIZE - rem));
    }
  }

  chunks.push(new Uint8Array(BLOCK_SIZE * 2));
  const totalLen = chunks.reduce((acc, c) => acc + c.byteLength, 0);
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return out;
}

export function decodeUstar(tarBytes: Uint8Array, maxTotalFileBytes: number): TarEntry[] {
  const entries: TarEntry[] = [];
  const seenPaths = new Set<string>();
  let totalFileBytes = 0;
  let offset = 0;

  while (offset + BLOCK_SIZE <= tarBytes.byteLength) {
    if (isZeroBlock(tarBytes, offset)) break;

    const header = tarBytes.subarray(offset, offset + BLOCK_SIZE);
    const storedChecksum = readOctal(header, 148, 8);
    if (storedChecksum !== computeChecksum(header)) {
      throw new TeleportError("unsafe_archive_entry", "Tar header checksum mismatch.");
    }

    const typeByte = header[156] ?? 0;
    const typeFlag = typeByte === 0 ? "0" : String.fromCharCode(typeByte);
    const name = readCString(header, 0, 100);
    const prefix = readCString(header, 345, 155);
    const rawPath = prefix.length > 0 ? `${prefix}/${name}` : name;
    const size = readOctal(header, 124, 12);
    const mode = readOctal(header, 100, 8);

    if (typeFlag === "5") {
      // Directory entry: validate path safety if non-empty, skip creating empty dirs
      if (rawPath.replace(/\/+$/, "").length > 0) {
        validateSafeRelativePath(rawPath.replace(/\/+$/, ""));
      }
      offset += BLOCK_SIZE;
      continue;
    }

    if (typeFlag !== "0") {
      throw new TeleportError("unsafe_archive_entry", `Refused non-regular tar entry type '${typeFlag}'.`, {
        rejected: { unsafeEntries: [{ path: rawPath, reason: `unsupported tar type '${typeFlag}'` }] },
      });
    }

    const safePath = validateSafeRelativePath(rawPath);
    if (seenPaths.has(safePath)) {
      throw new TeleportError("unsafe_archive_entry", `Duplicate entry in archive: ${safePath}`, {
        rejected: { unsafeEntries: [{ path: safePath, reason: "duplicate path" }] },
      });
    }
    seenPaths.add(safePath);

    totalFileBytes += size;
    if (totalFileBytes > maxTotalFileBytes) {
      throw new TeleportError(
        "size_limit_exceeded",
        `Unpacked archive content exceeds ${maxTotalFileBytes} bytes.`,
        { bytes: totalFileBytes, limitBytes: maxTotalFileBytes, reason: "untracked_archive" },
      );
    }

    const dataStart = offset + BLOCK_SIZE;
    const dataEnd = dataStart + size;
    if (dataEnd > tarBytes.byteLength) {
      throw new TeleportError("unsafe_archive_entry", "Truncated tar archive entry.");
    }

    entries.push({
      path: safePath,
      content: tarBytes.slice(dataStart, dataEnd),
      mode: (mode & 0o111) !== 0 ? 0o755 : 0o644,
    });

    const padded = Math.ceil(size / BLOCK_SIZE) * BLOCK_SIZE;
    offset = dataStart + padded;
  }

  return entries;
}
