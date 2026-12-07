// Signing a built .duckdb_extension using DuckDB's recipe:
// 1 MiB chunked SHA-256 over everything except the last 256 bytes, SHA-256
// over the concatenated chunk digests, RSA PKCS#1 v1.5 / SHA-256 signature
// written into the trailing 256-byte signature slot.
import {
  constants,
  createHash,
  createPrivateKey,
  createPublicKey,
  privateEncrypt,
  type KeyObject,
} from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { SIGNATURE_BYTES, hasFooter } from "./metadata.ts";

const CHUNK = 1 << 20;
const SHA256_DIGEST_INFO = Buffer.from(
  "3031300d060960864801650304020105000420",
  "hex",
);

export function loadKey(path: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPrivateKey(readFileSync(path));
  } catch (e) {
    throw new Error(`${path}: not a private key (${(e as Error).message})`);
  }
  const bits = key.asymmetricKeyDetails?.modulusLength;
  if (key.asymmetricKeyType !== "rsa" || bits !== 2048) {
    throw new Error(
      `${path}: DuckDB verifies 2048-bit RSA keys only (got ${key.asymmetricKeyType} ${bits ?? "?"})`,
    );
  }
  return key;
}

export function extensionHash(body: Buffer): Buffer {
  const digests: Buffer[] = [];
  for (let at = 0; at < body.length; at += CHUNK) {
    digests.push(
      createHash("sha256")
        .update(body.subarray(at, at + CHUNK))
        .digest(),
    );
  }
  return createHash("sha256").update(Buffer.concat(digests)).digest();
}

export function signed(ext: Buffer, key: KeyObject): Buffer {
  if (!hasFooter(ext)) {
    throw new Error(
      "no DuckDB metadata footer, so not a built .duckdb_extension: refusing to sign",
    );
  }
  const body = ext.subarray(0, ext.length - SIGNATURE_BYTES);
  const sig = privateEncrypt(
    { key, padding: constants.RSA_PKCS1_PADDING },
    Buffer.concat([SHA256_DIGEST_INFO, extensionHash(body)]),
  );
  if (sig.length !== SIGNATURE_BYTES) {
    throw new Error(`signature is ${sig.length} bytes, not ${SIGNATURE_BYTES}`);
  }
  return Buffer.concat([body, sig]);
}

export function signFile(path: string, key: KeyObject): void {
  writeFileSync(path, signed(readFileSync(path), key));
}

export function compactPublicKey(key: KeyObject): string {
  const pem = createPublicKey(key)
    .export({ type: "spki", format: "pem" })
    .toString();
  return pem
    .split("\n")
    .filter((l) => l && !l.startsWith("-----"))
    .join("");
}

export function publicKeyFingerprint(key: KeyObject): string {
  const der = Buffer.from(compactPublicKey(key), "base64");
  return `sha256:${createHash("sha256").update(der).digest("hex")}`;
}
