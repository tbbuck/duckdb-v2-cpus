import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  coreDuckdbBin,
  extOutputPath,
  type ExtensionEntry,
  type Manifest,
} from "./config.ts";
import { footerOf, misfiled } from "./metadata.ts";

// Disallowed x86-64-v3 mnemonics (AVX2 / FMA / BMI1 / BMI2).
// BMI1/BMI2 mnemonics only allow optional AT&T [lq] suffix so SSE4.1 `pextrq`
// and SSE `andnpd`/`andnps` are not matched.
const V3_MNEMONIC_RE =
  /\t(?:(?:vpbroadcast|vpmul|vpadd|vpxor|vperm|vgather|vfmadd|vfmsub)\w*|(?:shlx|shrx|sarx|bzhi|mulx|rorx|pdep|pext|andn|blsi|blsr)[lq]?)\b/;

const DISPATCH_SYMBOL_RE =
  /(_avx|avx2|avx512|_bmi|_fma|ossl_|ChaCha20|sha1_|sha256_|sha512_|aesni_|aes_|poly1305|rsaz_|bn_|EVP_|ecp_|x25519|zstd|ZSTD|HUF_|FSE_|adler32|crc32|deflate|inflate|roaring|gdal|GDAL|CPL|GTiff|jpeg|png_|webp|lz4|xxh|simd|highway|hwy|snappy|brotli|libdeflate|proj|geos|sqlite3|aws_|s2n_|ng_|curl_|XML_)/i;

interface IsaAuditResult {
  disallowed: Map<string, number>;
  dispatched: Map<string, number>;
  other: Map<string, number>;
}

async function auditIsa(extPath: string, extName: string): Promise<IsaAuditResult> {
  const disallowed = new Map<string, number>();
  const dispatched = new Map<string, number>();
  const other = new Map<string, number>();

  const proc = spawn("objdump", ["-d", extPath], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  proc.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });

  const rl = createInterface({ input: proc.stdout, crlfDelay: Infinity });
  let currentSym = "<unknown>";
  const extNameLower = extName.toLowerCase();

  for await (const line of rl) {
    if (line.endsWith(">:")) {
      const open = line.indexOf("<");
      if (open >= 0) {
        currentSym = line.slice(open + 1, -2);
      }
      continue;
    }
    if (!V3_MNEMONIC_RE.test(line)) continue;

    const isDuckdbSym =
      currentSym.startsWith("_ZN6duckdb") || currentSym.startsWith("_ZNK6duckdb");
    const hasDispatchHint = DISPATCH_SYMBOL_RE.test(currentSym);
    const isExtSym =
      currentSym.toLowerCase().includes(extNameLower) && !hasDispatchHint;

    if (isDuckdbSym || isExtSym) {
      disallowed.set(currentSym, (disallowed.get(currentSym) ?? 0) + 1);
    } else if (hasDispatchHint) {
      dispatched.set(currentSym, (dispatched.get(currentSym) ?? 0) + 1);
    } else {
      other.set(currentSym, (other.get(currentSym) ?? 0) + 1);
    }
  }

  const exitCode = await new Promise<number>((resolve, reject) => {
    proc.on("error", reject);
    proc.on("close", (code) => resolve(code ?? 1));
  });
  if (exitCode !== 0) {
    throw new Error(`objdump failed on ${extPath}: ${stderr}`);
  }
  return { disallowed, dispatched, other };
}

function sumValues(m: Map<string, number>): number {
  let total = 0;
  for (const v of m.values()) total += v;
  return total;
}

function topEntries(m: Map<string, number>, n = 5): string {
  return [...m.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([sym, cnt]) => `${sym} (${cnt})`)
    .join(", ");
}

function smokeTest(entry: ExtensionEntry, extPath: string): void {
  const duckdb = coreDuckdbBin();
  if (!existsSync(duckdb)) {
    throw new Error(
      `Core verification CLI missing (${duckdb}). Run './bin/v2cpus build-core' first.`,
    );
  }
  const tmpExtDir = mkdtempSync(join(tmpdir(), `v2cpus-smoke-${entry.name}-`));
  try {
    const escapedPath = extPath.replace(/'/g, "''");
    const sql =
      entry.name === "core_functions"
        ? `SET extension_directory='${tmpExtDir}'; ${entry.smokeSql}`
        : `SET extension_directory='${tmpExtDir}'; LOAD '${escapedPath}'; ${entry.smokeSql}`;

    const res = spawnSync(
      duckdb,
      ["-unsigned", "-no-stdin", "-bail", "-init", "/dev/null", "-c", sql],
      {
        env: { ...process.env, QUERY_FARM_TELEMETRY_OPT_OUT: "1" },
        encoding: "utf8",
      },
    );
    if (res.signal) {
      throw new Error(
        `Smoke test for '${entry.name}' crashed with signal ${res.signal}\n${res.stderr ?? ""}`,
      );
    }
    if (res.status !== 0) {
      throw new Error(
        `Smoke test for '${entry.name}' failed (exit ${res.status}):\n${res.stderr ?? res.stdout ?? ""}`,
      );
    }
  } finally {
    rmSync(tmpExtDir, { recursive: true, force: true });
  }
}

export async function verifyExtensions(
  manifest: Manifest,
  entries: ExtensionEntry[],
): Promise<void> {
  let failures = 0;
  for (const entry of entries) {
    const extPath = extOutputPath(entry.name);
    if (!existsSync(extPath)) {
      console.error(`FAIL ${entry.name}: not built (${extPath})`);
      failures++;
      continue;
    }
    try {
      const footer = footerOf(extPath);
      const problem = misfiled(footer, manifest.duckdbVersion, manifest.platform);
      if (problem) {
        throw new Error(`metadata mismatch: ${problem}`);
      }

      const audit = await auditIsa(extPath, entry.name);
      const badCount = sumValues(audit.disallowed);
      const otherCount = sumValues(audit.other);
      const dispCount = sumValues(audit.dispatched);

      if (badCount > 0) {
        throw new Error(
          `disallowed x86-64-v3 instructions in DuckDB/extension code (${badCount} hits): ${topEntries(audit.disallowed)}`,
        );
      }

      smokeTest(entry, extPath);

      const notes: string[] = [
        `abi=${footer.abiType}`,
        `ver=${footer.extensionVersion || "n/a"}`,
        `duckdb_v3=0`,
      ];
      if (dispCount > 0) notes.push(`runtime_dispatched=${dispCount}`);
      if (otherCount > 0) {
        notes.push(`other_v3=${otherCount} [${topEntries(audit.other, 3)}]`);
      }
      console.log(`PASS ${entry.name.padEnd(16)} ${notes.join("  ")}`);
    } catch (e) {
      console.error(`FAIL ${entry.name}: ${(e as Error).message}`);
      failures++;
    }
  }
  if (failures > 0) {
    throw new Error(`${failures} extension(s) failed verification`);
  }
}
