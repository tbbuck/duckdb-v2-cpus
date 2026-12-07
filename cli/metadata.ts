// DuckDB extension metadata footer reader/validator.
// Matches DuckDB's append_extension_metadata.py / DuckDB.Cow/cli/metadata.ts:
// Wasm custom-section header "duckdb_signature", eight 32-byte NUL-padded
// fields written last to first, then 256 bytes reserved for the RSA signature.
import { closeSync, fstatSync, openSync, readSync } from "node:fs";

export const SIGNATURE_BYTES = 256;
const MAGIC = Buffer.from("\x00\x93\x04\x10duckdb_signature\x80\x04", "latin1");
export const FOOTER_BYTES = MAGIC.length + 8 * 32 + SIGNATURE_BYTES;

export interface Metadata {
  platform: string;
  extensionVersion: string;
  duckdbVersion: string;
  abiType: string;
}

export function hasFooter(ext: Buffer): boolean {
  if (ext.length < FOOTER_BYTES) return false;
  const at = ext.length - FOOTER_BYTES;
  return ext.subarray(at, at + MAGIC.length).equals(MAGIC);
}

export function readFooter(tail: Buffer): Metadata & { signed: boolean } {
  if (!hasFooter(tail)) {
    throw new Error("no DuckDB metadata footer");
  }
  const fields = tail.subarray(tail.length - 512, tail.length - SIGNATURE_BYTES);
  const at = (i: number) =>
    fields
      .subarray(32 * i, 32 * (i + 1))
      .toString("utf8")
      .replace(/\0+$/, "");
  return {
    abiType: at(3),
    extensionVersion: at(4),
    duckdbVersion: at(5),
    platform: at(6),
    signed: tail.subarray(tail.length - SIGNATURE_BYTES).some((b) => b !== 0),
  };
}

export function footerOf(path: string): Metadata & { signed: boolean } {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const tail = Buffer.alloc(Math.min(FOOTER_BYTES, size));
    readSync(fd, tail, 0, tail.length, size - tail.length);
    if (!hasFooter(tail)) {
      throw new Error(`${path}: no DuckDB metadata footer`);
    }
    return readFooter(tail);
  } finally {
    closeSync(fd);
  }
}

export function misfiled(
  f: Metadata,
  duckdbVersion: string,
  platform: string,
): string | undefined {
  if (f.duckdbVersion !== duckdbVersion) {
    return `built for DuckDB ${f.duckdbVersion}, not ${duckdbVersion}`;
  }
  if (f.platform !== platform) {
    return `built for ${f.platform}, not ${platform}`;
  }
  return undefined;
}
