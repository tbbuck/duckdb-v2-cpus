import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import {
  CARGO_TARGET_DIR,
  CORE_BUILD_DIR,
  DUCKDB_SRC,
  EXT_BUILD_ROOT,
  EXT_OUT_DIR,
  PREBUILT_DIR,
  PROJ,
  SOURCES_DIR,
  STAGED_DIR,
  VCPKG_ROOT,
  extOutputPath,
  prebuiltStaticLib,
  type ExtensionEntry,
  type Manifest,
} from "./config.ts";
import { footerOf, misfiled } from "./metadata.ts";

const DEFAULT_EXTENSIONS = ["core_functions", "parquet", "json", "icu"];

function run(
  cmd: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; capture?: boolean } = {},
): string {
  const res = spawnSync(cmd, args, {
    cwd: opts.cwd ?? PROJ,
    env: opts.env ?? process.env,
    stdio: opts.capture ? ["ignore", "pipe", "pipe"] : "inherit",
    encoding: "utf8",
  });
  if (res.error) {
    throw res.error;
  }
  const combined = `${res.stdout ?? ""}${res.stderr ?? ""}`;
  if (opts.capture && combined) {
    process.stdout.write(combined);
  }
  if (res.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} exited with code ${res.status}`);
  }
  return combined;
}

function captureQuiet(cmd: string, args: string[], cwd?: string): string | undefined {
  const res = spawnSync(cmd, args, {
    cwd,
    stdio: ["ignore", "pipe", "ignore"],
    encoding: "utf8",
  });
  if (res.status !== 0) return undefined;
  return (res.stdout ?? "").trim() || undefined;
}

function detectGitVersion(dir: string): string | undefined {
  const exactTag = captureQuiet("git", ["describe", "--tags", "--exact-match"], dir);
  if (exactTag && /^v[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.]+)?$/.test(exactTag)) {
    return exactTag;
  }
  return captureQuiet("git", ["rev-parse", "--short=10", "HEAD"], dir);
}

function symlinkForce(target: string, linkPath: string): void {
  try {
    lstatSync(linkPath);
    unlinkSync(linkPath);
  } catch {
    // does not exist
  }
  symlinkSync(target, linkPath);
}

export function buildCore(manifest: Manifest, opts: { clean?: boolean } = {}): void {
  if (!existsSync(join(DUCKDB_SRC, "CMakeLists.txt"))) {
    throw new Error(`DuckDB source tree not found at ${DUCKDB_SRC}`);
  }
  if (opts.clean && existsSync(CORE_BUILD_DIR)) {
    rmSync(CORE_BUILD_DIR, { recursive: true, force: true });
  }
  mkdirSync(CORE_BUILD_DIR, { recursive: true });

  console.log(`\n=== Configuring DuckDB core (${manifest.duckdbVersion}, profile=${manifest.optimizationProfile}) ===`);
  const configureArgs = [
    "-G",
    "Ninja",
    "-DCMAKE_BUILD_TYPE=Release",
    `-DDUCKDB_OPTIMIZATION_PROFILE=${manifest.optimizationProfile}`,
    `-DOVERRIDE_GIT_DESCRIBE=${manifest.duckdbVersion}`,
    `-DDUCKDB_EXPLICIT_PLATFORM=${manifest.platform}`,
    "-DBUILD_UNITTESTS=FALSE",
    "-DBUILD_SHELL=TRUE",
    "-DSKIP_EXTENSIONS=parquet;json;icu",
    "-DSTATICALLY_LINK_EXTENSIONS=core_functions",
    "-S",
    DUCKDB_SRC,
    "-B",
    CORE_BUILD_DIR,
  ];
  const out = run("cmake", configureArgs, { capture: true });
  if (manifest.optimizationProfile === "EXTENSION" && !out.includes("-march=x86-64-v2")) {
    throw new Error("Expected CMake to apply -march=x86-64-v2 for EXTENSION profile, but it was not printed");
  }

  console.log("\n=== Building DuckDB static archives & minimal CLI ===");
  run("cmake", [
    "--build",
    CORE_BUILD_DIR,
    "--target",
    "duckdb_static",
    "duckdb_shell",
    "duckdb_httplib",
    "duckdb_loadable_extensions",
    "duckdb",
  ]);

  const archives: Array<[string, string]> = [
    ["libduckdb_static.a", join(CORE_BUILD_DIR, "src", "libduckdb_static.a")],
    ["libduckdb_shell.a", join(CORE_BUILD_DIR, "src", "libduckdb_shell.a")],
    ["libduckdb_httplib.a", join(CORE_BUILD_DIR, "src", "main", "http", "libduckdb_httplib.a")],
    [
      "libduckdb_loadable_extensions.a",
      join(CORE_BUILD_DIR, "src", "main", "extension", "libduckdb_loadable_extensions.a"),
    ],
  ];
  mkdirSync(PREBUILT_DIR, { recursive: true });
  for (const [name, src] of archives) {
    if (!existsSync(src)) {
      throw new Error(`Expected built archive missing: ${src}`);
    }
    symlinkForce(src, join(PREBUILT_DIR, name));
  }
  console.log(`\nPrebuilt archives ready in ${PREBUILT_DIR}`);
}

export function prepareVcpkgManifest(
  extSrcDir: string,
  extBuildDir: string,
  baseline: string,
): void {
  const srcManifest = join(extSrcDir, "vcpkg.json");
  if (!existsSync(srcManifest)) {
    throw new Error(`Extension configured with vcpkg=true, but ${srcManifest} does not exist`);
  }
  const doc = JSON.parse(readFileSync(srcManifest, "utf8")) as Record<string, unknown>;
  if (!doc["builtin-baseline"]) {
    doc["builtin-baseline"] = baseline;
  }
  const cfg = doc["vcpkg-configuration"] as Record<string, unknown> | undefined;
  if (cfg) {
    for (const key of ["overlay-ports", "overlay-triplets"] as const) {
      const list = cfg[key];
      if (Array.isArray(list)) {
        const resolved = list
          .filter((p): p is string => typeof p === "string" && p.length > 0)
          .map((p) => (isAbsolute(p) ? p : resolve(extSrcDir, p)))
          .filter((p) => existsSync(p));
        if (resolved.length > 0) {
          cfg[key] = resolved;
        } else {
          delete cfg[key];
        }
      }
    }
    if (Object.keys(cfg).length === 0) {
      delete doc["vcpkg-configuration"];
    }
  }
  mkdirSync(extBuildDir, { recursive: true });
  writeFileSync(join(extBuildDir, "vcpkg.json"), `${JSON.stringify(doc, null, 2)}\n`);
}

function stageExternalSource(entry: ExtensionEntry): { sourceDir: string; version?: string } {
  let rawSrc: string;
  if (entry.source) {
    rawSrc = resolve(PROJ, entry.source);
    if (!existsSync(rawSrc)) {
      throw new Error(`External extension source not found for '${entry.name}': ${rawSrc}`);
    }
  } else if (entry.gitUrl) {
    mkdirSync(SOURCES_DIR, { recursive: true });
    rawSrc = join(SOURCES_DIR, entry.name);
    if (!existsSync(rawSrc)) {
      run("git", ["clone", entry.gitUrl, rawSrc]);
    }
    if (entry.gitRef) {
      run("git", ["fetch", "--all", "--tags"], { cwd: rawSrc });
      run("git", ["checkout", entry.gitRef], { cwd: rawSrc });
    }
    if (entry.submodules && entry.submodules.length > 0) {
      run(
        "git",
        ["submodule", "update", "--init", "--depth", "1", "--", ...entry.submodules],
        { cwd: rawSrc },
      );
    }
  } else {
    throw new Error(`External extension '${entry.name}' must specify 'source' or 'gitUrl'`);
  }

  const version = entry.extensionVersion ?? detectGitVersion(rawSrc);

  if (!entry.patches || entry.patches.length === 0) {
    return { sourceDir: rawSrc, version };
  }

  const staged = join(STAGED_DIR, entry.name);
  rmSync(staged, { recursive: true, force: true });
  mkdirSync(STAGED_DIR, { recursive: true });
  cpSync(rawSrc, staged, {
    recursive: true,
    dereference: false,
    filter: (src) => {
      const rel = src.slice(rawSrc.length);
      if (
        rel === "/.git" ||
        rel.startsWith("/.git/") ||
        rel === "/build" ||
        rel.startsWith("/build/") ||
        rel === "/target" ||
        rel.startsWith("/target/")
      ) {
        return false;
      }
      return true;
    },
  });

  // Apply patches inside a clean temporary git repo so git apply never sees the parent repo.
  run("git", ["init", "-q"], { cwd: staged });
  for (const patchRel of entry.patches) {
    const patchPath = resolve(PROJ, patchRel);
    if (!existsSync(patchPath)) {
      throw new Error(`Patch not found for '${entry.name}': ${patchPath}`);
    }
    console.log(`  Applying patch ${patchRel} to staged ${entry.name}`);
    run("git", ["apply", "--check", patchPath], { cwd: staged });
    run("git", ["apply", patchPath], { cwd: staged });
  }
  rmSync(join(staged, ".git"), { recursive: true, force: true });

  return { sourceDir: staged, version };
}

function findBuiltExtension(extBuildDir: string, name: string): string {
  const direct = join(extBuildDir, "extension", name, `${name}.duckdb_extension`);
  if (existsSync(direct)) return direct;

  const extRoot = join(extBuildDir, "extension");
  if (existsSync(extRoot)) {
    for (const dir of readdirSync(extRoot)) {
      const candidate = join(extRoot, dir, `${name}.duckdb_extension`);
      if (existsSync(candidate)) return candidate;
    }
  }
  throw new Error(`Built extension '${name}.duckdb_extension' not found under ${extBuildDir}`);
}

export function buildExtension(
  manifest: Manifest,
  entry: ExtensionEntry,
  opts: { clean?: boolean } = {},
): string {
  const prebuilt = prebuiltStaticLib();
  if (!existsSync(prebuilt)) {
    throw new Error(
      `Prebuilt DuckDB static library missing (${prebuilt}). Run './bin/v2cpus build-core' first.`,
    );
  }

  const extBuildDir = join(EXT_BUILD_ROOT, entry.name);
  if (opts.clean && existsSync(extBuildDir)) {
    rmSync(extBuildDir, { recursive: true, force: true });
  }
  mkdirSync(extBuildDir, { recursive: true });
  mkdirSync(EXT_OUT_DIR, { recursive: true });

  const skipDefaults = DEFAULT_EXTENSIONS.filter((d) => d !== entry.name);
  const cmakeArgs: string[] = [
    "-G",
    "Ninja",
    "-DCMAKE_BUILD_TYPE=Release",
    `-DDUCKDB_OPTIMIZATION_PROFILE=${manifest.optimizationProfile}`,
    `-DOVERRIDE_GIT_DESCRIBE=${manifest.duckdbVersion}`,
    `-DDUCKDB_EXPLICIT_PLATFORM=${manifest.platform}`,
    "-DEXTENSION_STATIC_BUILD=1",
    "-DBUILD_EXTENSIONS_ONLY=1",
    `-DPREBUILT_BINARY=${prebuilt}`,
  ];
  if (skipDefaults.length > 0) {
    cmakeArgs.push(`-DSKIP_EXTENSIONS=${skipDefaults.join(";")}`);
  }
  if (entry.name !== "core_functions") {
    cmakeArgs.push("-DSTATICALLY_LINK_EXTENSIONS=none");
  }

  let vcpkgSrcDir: string | undefined;

  if (entry.kind === "core-in-tree") {
    cmakeArgs.push(`-DBUILD_EXTENSIONS=${entry.name}`);
  } else if (entry.kind === "core-out-of-tree") {
    const extSrc = join(DUCKDB_SRC, "extension", "external", entry.name);
    if (!existsSync(extSrc)) {
      throw new Error(
        `Core out-of-tree extension source not found at ${extSrc}. Clone/sync it into ${DUCKDB_SRC}/extension/external/ first.`,
      );
    }
    cmakeArgs.push(
      `-DBUILD_EXTENSIONS=${entry.name}`,
      "-DBUILD_COMPLETE_EXTENSION_SET=1",
      "-DDUCKDB_NEW_EXTENSION_BUILD=1",
    );
    vcpkgSrcDir = extSrc;
  } else if (entry.kind === "external") {
    const { sourceDir, version } = stageExternalSource(entry);
    const lines = [
      `duckdb_extension_load(${entry.name}`,
      `    SOURCE_DIR "${sourceDir}"`,
    ];
    if (entry.includeDir) {
      lines.push(`    INCLUDE_DIR "${entry.includeDir}"`);
    }
    if (version) {
      lines.push(`    EXTENSION_VERSION "${version}"`);
    }
    lines.push(")");
    const cfgPath = join(extBuildDir, "extension_config.cmake");
    writeFileSync(cfgPath, `${lines.join("\n")}\n`);
    cmakeArgs.push(`-DDUCKDB_EXTENSION_CONFIGS=${cfgPath}`);
    vcpkgSrcDir = sourceDir;
  }

  if (entry.vcpkg) {
    if (!vcpkgSrcDir) {
      throw new Error(`vcpkg=true is not supported for kind=${entry.kind}`);
    }
    const toolchain = join(VCPKG_ROOT, "scripts", "buildsystems", "vcpkg.cmake");
    if (!existsSync(toolchain)) {
      throw new Error(`vcpkg toolchain not found at ${toolchain}`);
    }
    prepareVcpkgManifest(vcpkgSrcDir, extBuildDir, manifest.vcpkgBaseline);
    cmakeArgs.push(
      "-DVCPKG_BUILD=1",
      `-DCMAKE_TOOLCHAIN_FILE=${toolchain}`,
      "-DVCPKG_TARGET_TRIPLET=x64-linux",
      `-DVCPKG_MANIFEST_DIR=${extBuildDir}`,
    );
  }

  if (entry.cmakeArgs) {
    cmakeArgs.push(...entry.cmakeArgs);
  }

  cmakeArgs.push("-S", DUCKDB_SRC, "-B", extBuildDir);

  const buildEnv: NodeJS.ProcessEnv = {
    ...process.env,
    RUSTFLAGS: process.env.RUSTFLAGS
      ? `${process.env.RUSTFLAGS} -C target-cpu=x86-64-v2`
      : "-C target-cpu=x86-64-v2",
    CARGO_TARGET_DIR,
  };

  console.log(`\n=== Building ${entry.name} (${entry.kind}) ===`);
  run("cmake", cmakeArgs, { env: buildEnv });
  run(
    "cmake",
    ["--build", extBuildDir, "--target", `${entry.name}_loadable_extension`],
    { env: buildEnv },
  );

  const built = findBuiltExtension(extBuildDir, entry.name);
  const footer = footerOf(built);
  const problem = misfiled(footer, manifest.duckdbVersion, manifest.platform);
  if (problem) {
    throw new Error(`${built} metadata mismatch: ${problem}`);
  }

  const dest = extOutputPath(entry.name);
  copyFileSync(built, dest);
  console.log(
    `  OK ${entry.name} -> ${dest} (abi=${footer.abiType}, ext_ver=${footer.extensionVersion || "(none)"})`,
  );
  return dest;
}
