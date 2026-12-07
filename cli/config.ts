import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
export const PROJ = resolve(THIS_DIR, "..");

export const DUCKDB_SRC = resolve(
  PROJ,
  process.env.V2CPUS_DUCKDB_SRC ?? "../duckdb",
);
export const VCPKG_ROOT = resolve(
  PROJ,
  process.env.V2CPUS_VCPKG_ROOT ?? join(DUCKDB_SRC, "vcpkg"),
);
export const DEFAULT_SIGNING_KEY = join(homedir(), ".duckdb-v2-cpus-signing.pem");

export const BUILD_DIR = join(PROJ, "build");
export const CORE_BUILD_DIR = join(BUILD_DIR, "duckdb-core");
export const PREBUILT_DIR = join(BUILD_DIR, "prebuilt");
export const EXT_BUILD_ROOT = join(BUILD_DIR, "ext");
export const SOURCES_DIR = join(BUILD_DIR, "sources");
export const STAGED_DIR = join(BUILD_DIR, "staged");
export const CARGO_TARGET_DIR = join(BUILD_DIR, "cargo-target");
export const EXT_OUT_DIR = join(BUILD_DIR, "extensions");
export const SITE_DIR = join(BUILD_DIR, "site");
export const MANIFEST_PATH = join(PROJ, "extensions.json");

export type ExtensionKind = "core-in-tree" | "core-out-of-tree" | "external";

export interface ExtensionEntry {
  name: string;
  kind: ExtensionKind;
  source?: string;
  gitUrl?: string;
  gitRef?: string;
  submodules?: string[];
  patches?: string[];
  includeDir?: string;
  vcpkg: boolean;
  cmakeArgs?: string[];
  extensionVersion?: string;
  description: string;
  smokeSql: string;
}

export interface Manifest {
  duckdbVersion: string;
  platform: string;
  optimizationProfile: string;
  vcpkgBaseline: string;
  repoUrl: string;
  hostName: string;
  extensions: ExtensionEntry[];
}

export function loadManifest(): Manifest {
  if (!existsSync(MANIFEST_PATH)) {
    throw new Error(`Manifest not found: ${MANIFEST_PATH}`);
  }
  const raw = JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as Manifest;
  if (!raw.duckdbVersion || !raw.platform || !Array.isArray(raw.extensions)) {
    throw new Error(`Invalid manifest at ${MANIFEST_PATH}`);
  }
  const seen = new Set<string>();
  for (const ext of raw.extensions) {
    if (!ext.name || !ext.kind) {
      throw new Error(`Invalid extension entry in ${MANIFEST_PATH}`);
    }
    if (seen.has(ext.name)) {
      throw new Error(`Duplicate extension name '${ext.name}' in ${MANIFEST_PATH}`);
    }
    seen.add(ext.name);
  }
  return raw;
}

export function resolveSigningKey(explicit?: string): string | undefined {
  const candidate = explicit ?? process.env.V2CPUS_SIGNING_KEY ?? DEFAULT_SIGNING_KEY;
  if (candidate && existsSync(candidate)) {
    return resolve(candidate);
  }
  if (explicit) {
    throw new Error(`Signing key not found: ${explicit}`);
  }
  return undefined;
}

export function selectExtensions(manifest: Manifest, names: string[]): ExtensionEntry[] {
  if (names.length === 0) return manifest.extensions;
  const byName = new Map(manifest.extensions.map((e) => [e.name, e]));
  const selected: ExtensionEntry[] = [];
  for (const name of names) {
    const entry = byName.get(name);
    if (!entry) {
      throw new Error(
        `Unknown extension '${name}'. Known extensions: ${manifest.extensions.map((e) => e.name).join(", ")}`,
      );
    }
    selected.push(entry);
  }
  return selected;
}

export function prebuiltStaticLib(): string {
  return join(PREBUILT_DIR, "libduckdb_static.a");
}

export function coreDuckdbBin(): string {
  return join(CORE_BUILD_DIR, "duckdb");
}

export function extOutputPath(name: string): string {
  return join(EXT_OUT_DIR, `${name}.duckdb_extension`);
}
