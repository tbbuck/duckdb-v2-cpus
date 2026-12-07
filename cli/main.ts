import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  DUCKDB_SRC,
  PREBUILT_DIR,
  VCPKG_ROOT,
  coreDuckdbBin,
  extOutputPath,
  loadManifest,
  prebuiltStaticLib,
  resolveSigningKey,
  selectExtensions,
} from "./config.ts";
import { buildCore, buildExtension } from "./build.ts";
import { footerOf } from "./metadata.ts";
import { packageSite, publishSite, setupHostRepo } from "./package.ts";
import { loadKey, publicKeyFingerprint } from "./sign.ts";
import { verifyExtensions } from "./verify.ts";

function checkTool(name: string, args = ["--version"]): string | undefined {
  const res = spawnSync(name, args, { encoding: "utf8" });
  if (res.status !== 0) return undefined;
  return ((res.stdout || res.stderr || "").split("\n")[0] ?? "").trim();
}

function doctor(): void {
  const manifest = loadManifest();
  console.log(`duckdb-v2-cpus doctor (${manifest.duckdbVersion} / ${manifest.platform} / ${manifest.optimizationProfile})`);
  console.log("");

  const checks: Array<[string, boolean, string]> = [
    ["DuckDB source", existsSync(join(DUCKDB_SRC, "CMakeLists.txt")), DUCKDB_SRC],
    ["vcpkg toolchain", existsSync(join(VCPKG_ROOT, "scripts", "buildsystems", "vcpkg.cmake")), VCPKG_ROOT],
    ["Prebuilt core lib", existsSync(prebuiltStaticLib()), PREBUILT_DIR],
    ["Core verify CLI", existsSync(coreDuckdbBin()), coreDuckdbBin()],
  ];

  const keyPath = resolveSigningKey();
  if (keyPath) {
    const key = loadKey(keyPath);
    checks.push(["Signing key", true, `${keyPath} (${publicKeyFingerprint(key)})`]);
  } else {
    checks.push(["Signing key", false, "~/.duckdb-v2-cpus-signing.pem not found"]);
  }

  for (const tool of ["cmake", "ninja", "g++", "cargo", "rustc", "objdump", "git", "gh", "node"]) {
    const ver = checkTool(tool);
    checks.push([`Tool: ${tool}`, Boolean(ver), ver ?? "MISSING"]);
  }

  let okAll = true;
  for (const [label, ok, detail] of checks) {
    console.log(`  [${ok ? "OK" : "!!"}] ${label.padEnd(20)} ${detail}`);
    if (!ok && !label.startsWith("Prebuilt") && !label.startsWith("Core verify")) {
      okAll = false;
    }
  }
  console.log(`\nManifest extensions: ${manifest.extensions.length}`);
  if (!okAll) {
    process.exitCode = 1;
  }
}

function list(): void {
  const manifest = loadManifest();
  for (const e of manifest.extensions) {
    const p = extOutputPath(e.name);
    let status = "not built";
    if (existsSync(p)) {
      const f = footerOf(p);
      const mb = (statSync(p).size / (1024 * 1024)).toFixed(1);
      status = `built (${mb} MB, ver=${f.extensionVersion || "n/a"})`;
    }
    console.log(
      `${e.name.padEnd(16)} ${e.kind.padEnd(17)} vcpkg=${String(e.vcpkg).padEnd(5)} ${status}`,
    );
  }
}

function parseFlags(args: string[]): { positional: string[]; flags: Map<string, string | true> } {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith("--")) {
      const key = a.slice(2);
      if (key === "key" || key === "out") {
        const val = args[++i];
        if (!val) throw new Error(`Flag --${key} requires a value`);
        flags.set(key, val);
      } else {
        flags.set(key, true);
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function usage(): void {
  console.log(`Usage: v2cpus <command> [options]

Commands:
  doctor                        Check toolchain, DuckDB source, vcpkg, and signing key
  list                          List manifest extensions and local build status
  build-core [--clean]          Build prebuilt DuckDB static libs + minimal CLI (EXTENSION profile)
  build [names...] [--clean]    Build one, several, or all extensions from extensions.json
  verify [names...]             Verify footer, ISA (no DuckDB/ext AVX2/FMA/BMI), and Ivy Bridge LOAD
  package [--key PEM] [--out D] Sign, gzip, and assemble GitHub Pages repository into build/site/
  publish [--dry-run] [--key P] Package and force-push squashed gh-pages branch to origin
  setup-host                    Create/update tbbuck.github.io host-discovery Pages repo`);
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    usage();
    return;
  }

  const { positional, flags } = parseFlags(rest);
  const manifest = loadManifest();

  switch (cmd) {
    case "doctor":
      doctor();
      return;
    case "list":
      list();
      return;
    case "build-core":
      buildCore(manifest, { clean: flags.has("clean") });
      return;
    case "build": {
      const entries = selectExtensions(manifest, positional);
      for (const entry of entries) {
        buildExtension(manifest, entry, { clean: flags.has("clean") });
      }
      return;
    }
    case "verify": {
      const entries = selectExtensions(manifest, positional);
      await verifyExtensions(manifest, entries);
      return;
    }
    case "package": {
      packageSite(manifest, {
        keyPath: typeof flags.get("key") === "string" ? (flags.get("key") as string) : undefined,
        outDir: typeof flags.get("out") === "string" ? (flags.get("out") as string) : undefined,
        allowUnsigned: flags.has("allow-unsigned"),
      });
      return;
    }
    case "publish": {
      publishSite(manifest, {
        dryRun: flags.has("dry-run"),
        keyPath: typeof flags.get("key") === "string" ? (flags.get("key") as string) : undefined,
      });
      return;
    }
    case "setup-host":
      setupHostRepo(manifest);
      return;
    default:
      usage();
      throw new Error(`Unknown command: ${cmd}`);
  }
}

main().catch((err: unknown) => {
  console.error(`Error: ${(err as Error).message}`);
  process.exit(1);
});
