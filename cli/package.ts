import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import {
  PROJ,
  SITE_DIR,
  extOutputPath,
  resolveSigningKey,
  type ExtensionEntry,
  type Manifest,
} from "./config.ts";
import { footerOf, misfiled } from "./metadata.ts";
import {
  compactPublicKey,
  loadKey,
  publicKeyFingerprint,
  signFile,
} from "./sign.ts";

const MAX_FILE_BYTES = 95 * 1024 * 1024;
const MAX_SITE_BYTES = 900 * 1024 * 1024;
const PAGES_REF = "refs/heads/gh-pages";
const RETAINED_EXTENSIONS = ".retained-extensions";
const KEY_METADATA = ".well-known/duckdb-extension-repo.json";

interface PackagedItem {
  entry: ExtensionEntry;
  abiType: string;
  extensionVersion: string;
  rawBytes: number;
  gzBytes: number;
}

function fmtMB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderIndexHtml(
  manifest: Manifest,
  items: PackagedItem[],
  fingerprint?: string,
): string {
  const rows = items
    .map(
      (it) => `      <tr>
        <td><code>${escapeHtml(it.entry.name)}</code></td>
        <td>${escapeHtml(it.entry.kind)}</td>
        <td><code>${escapeHtml(it.extensionVersion || "—")}</code></td>
        <td><code>${escapeHtml(it.abiType)}</code></td>
        <td class="num">${fmtMB(it.rawBytes)}</td>
        <td class="num">${fmtMB(it.gzBytes)}</td>
        <td>${escapeHtml(it.entry.description)}</td>
      </tr>`,
    )
    .join("\n");

  const totalGz = items.reduce((a, b) => a + b.gzBytes, 0);
  const fpHtml = fingerprint
    ? `<p><strong>Signing key fingerprint:</strong> <code>${escapeHtml(fingerprint)}</code></p>`
    : `<p><strong>Unsigned build</strong> (development only)</p>`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>duckdb-v2-cpus — DuckDB ${escapeHtml(manifest.duckdbVersion)} x86-64-v2 Extension Repository</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 1080px; margin: 2rem auto; padding: 0 1rem; line-height: 1.5; color: #1b1f23; }
    code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; background: #f6f8fa; border-radius: 4px; }
    code { padding: 0.15em 0.35em; font-size: 0.9em; }
    pre { padding: 0.9rem 1rem; overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; margin-top: 1rem; font-size: 0.92rem; }
    th, td { border-bottom: 1px solid #e1e4e8; padding: 0.5rem 0.6rem; text-align: left; }
    th { background: #f6f8fa; }
    td.num, th.num { text-align: right; white-space: nowrap; }
    .meta { color: #57606a; font-size: 0.95rem; }
  </style>
</head>
<body>
  <h1>duckdb-v2-cpus</h1>
  <p class="meta">
    Signed DuckDB <code>${escapeHtml(manifest.duckdbVersion)}</code> extensions for
    <code>${escapeHtml(manifest.platform)}</code> compiled with
    <code>DUCKDB_OPTIMIZATION_PROFILE=${escapeHtml(manifest.optimizationProfile)}</code>
    (<code>-march=x86-64-v2</code>, no AVX2 / FMA / BMI1 / BMI2).
  </p>
  ${fpHtml}

  <h2>Install (host-resolved, works under default DuckDB settings)</h2>
  <pre><code>CREATE EXTENSION REPOSITORY ${escapeHtml(manifest.hostName)};
INSTALL inflector FROM ${escapeHtml(manifest.hostName)};
LOAD inflector FROM ${escapeHtml(manifest.hostName)};</code></pre>

  <h2>Install (explicit prefix alias)</h2>
  <pre><code>SET allow_extension_repositories = 'allowed';
CREATE EXTENSION REPOSITORY v2cpus WITH PREFIX '${escapeHtml(manifest.repoUrl)}';
INSTALL inflector FROM v2cpus;
LOAD inflector FROM v2cpus;</code></pre>

  <h2>Published extensions (${items.length}, ${fmtMB(totalGz)} compressed)</h2>
  <table>
    <thead>
      <tr>
        <th>Extension</th>
        <th>Kind</th>
        <th>Version</th>
        <th>ABI</th>
        <th class="num">Raw</th>
        <th class="num">Gzip</th>
        <th>Description</th>
      </tr>
    </thead>
    <tbody>
${rows}
    </tbody>
  </table>
</body>
</html>
`;
}

export function packageSite(
  manifest: Manifest,
  opts: { keyPath?: string; outDir?: string; allowUnsigned?: boolean } = {},
): { outDir: string; count: number; totalGzBytes: number; fingerprint?: string } {
  const outDir = opts.outDir ?? SITE_DIR;
  const resolvedKeyPath = resolveSigningKey(opts.keyPath);
  if (!resolvedKeyPath && !opts.allowUnsigned) {
    throw new Error(
      "Refusing to package unsigned: no signing key found (expected ~/.duckdb-v2-cpus-signing.pem or --key / V2CPUS_SIGNING_KEY)",
    );
  }
  const key = resolvedKeyPath ? loadKey(resolvedKeyPath) : undefined;
  const fingerprint = key ? publicKeyFingerprint(key) : undefined;

  const builtEntries: Array<{ entry: ExtensionEntry; path: string }> = [];
  for (const entry of manifest.extensions) {
    const p = extOutputPath(entry.name);
    if (existsSync(p)) {
      builtEntries.push({ entry, path: p });
    }
  }
  if (builtEntries.length === 0) {
    throw new Error("No built extensions found under build/extensions/. Run './bin/v2cpus build' first.");
  }

  // Validate all footers before clearing outDir.
  for (const { entry, path } of builtEntries) {
    const footer = footerOf(path);
    const problem = misfiled(footer, manifest.duckdbVersion, manifest.platform);
    if (problem) {
      throw new Error(`${entry.name}: ${problem}`);
    }
  }

  rmSync(outDir, { recursive: true, force: true });
  const extRepoDir = join(outDir, manifest.duckdbVersion, manifest.platform);
  mkdirSync(extRepoDir, { recursive: true });

  const work = mkdtempSync(join(tmpdir(), "v2cpus-package-"));
  const items: PackagedItem[] = [];
  let totalGzBytes = 0;

  try {
    for (const { entry, path } of builtEntries) {
      const footer = footerOf(path);
      const tmpExt = join(work, `${entry.name}.duckdb_extension`);
      copyFileSync(path, tmpExt);
      if (key) {
        signFile(tmpExt, key);
      }
      const rawBytes = statSync(tmpExt).size;
      const gzBuf = gzipSync(readFileSync(tmpExt), { level: 6 });
      if (gzBuf.length > MAX_FILE_BYTES) {
        throw new Error(
          `${entry.name}.duckdb_extension.gz is ${fmtMB(gzBuf.length)}, exceeding the ${fmtMB(MAX_FILE_BYTES)} safety limit for GitHub`,
        );
      }
      const gzDest = join(extRepoDir, `${entry.name}.duckdb_extension.gz`);
      writeFileSync(gzDest, gzBuf);
      totalGzBytes += gzBuf.length;

      items.push({
        entry,
        abiType: footer.abiType,
        extensionVersion: footer.extensionVersion,
        rawBytes,
        gzBytes: gzBuf.length,
      });
      console.log(
        `  ${entry.name.padEnd(16)} ${fmtMB(rawBytes).padStart(8)} -> ${fmtMB(gzBuf.length).padStart(7)} ${key ? "(signed)" : "(unsigned)"}`,
      );
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }

  if (totalGzBytes > MAX_SITE_BYTES) {
    throw new Error(
      `Total packaged site size ${fmtMB(totalGzBytes)} exceeds ${fmtMB(MAX_SITE_BYTES)} GitHub Pages safety limit`,
    );
  }

  writeFileSync(join(outDir, ".nojekyll"), "");
  if (key) {
    const wk = join(outDir, ".well-known");
    mkdirSync(wk, { recursive: true });
    writeFileSync(
      join(wk, "duckdb-extension-repo.json"),
      `${JSON.stringify({ signature_keys: [compactPublicKey(key)] })}\n`,
    );
  }
  writeFileSync(join(outDir, "index.html"), renderIndexHtml(manifest, items, fingerprint));

  console.log(`\nPackaged ${items.length} extensions (${fmtMB(totalGzBytes)}) into ${outDir}`);
  if (fingerprint) {
    console.log(`Public key fingerprint: ${fingerprint}`);
  }
  return { outDir, count: items.length, totalGzBytes, fingerprint };
}

function runGit(args: string[], cwd: string): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed:\n${res.stderr ?? res.stdout ?? ""}`);
  }
  return (res.stdout ?? "").trim();
}

// Keep explicitly retained releases whose artifacts are built outside this repository.
function retainPublishedExtensions(stage: string, totalGzBytes: number) {
  const result = { previous: "", count: 0, bytes: 0 };
  if (!runGit(["ls-remote", "--refs", "origin", PAGES_REF], stage)) {
    return result;
  }

  runGit(["config", "remote.origin.promisor", "true"], stage);
  runGit(["config", "remote.origin.partialclonefilter", "blob:none"], stage);
  runGit(["fetch", "--no-tags", "--depth=1", "--filter=blob:none", "origin", PAGES_REF], stage);
  result.previous = runGit(["rev-parse", "FETCH_HEAD"], stage);
  if (!runGit(["ls-tree", "--name-only", result.previous, "--", RETAINED_EXTENSIONS], stage)) {
    return result;
  }

  const list = runGit(["show", `${result.previous}:${RETAINED_EXTENSIONS}`], stage);
  const paths = [...new Set(list.split("\n").filter(Boolean))];
  for (const path of paths) {
    if (!/^[\w][\w.+-]*\/[\w-]+\/\w+\.duckdb_extension\.gz$/.test(path)) {
      throw new Error(`Invalid path in ${RETAINED_EXTENSIONS}: ${path}`);
    }
  }
  const retained = paths.filter((path) => !existsSync(join(stage, path)));
  if (retained.length === 0) {
    return result;
  }

  const publishedKeys = JSON.parse(runGit(["show", `${result.previous}:${KEY_METADATA}`], stage)).signature_keys;
  const packagedKeys = JSON.parse(readFileSync(join(stage, KEY_METADATA), "utf8")).signature_keys;
  if (publishedKeys.some((key: string) => !packagedKeys.includes(key))) {
    throw new Error("Re-sign the retained extensions before changing repository signing keys");
  }

  runGit(["restore", `--source=${result.previous}`, "--worktree", "--", ...retained], stage);
  for (const path of retained) {
    const bytes = statSync(join(stage, path)).size;
    if (bytes > MAX_FILE_BYTES) {
      throw new Error(`${path} exceeds the GitHub file size limit`);
    }
    result.bytes += bytes;
  }
  if (totalGzBytes + result.bytes > MAX_SITE_BYTES) {
    throw new Error("Published site exceeds the GitHub Pages size limit with retained extensions");
  }
  writeFileSync(join(stage, RETAINED_EXTENSIONS), `${retained.join("\n")}\n`);
  result.count = retained.length;
  return result;
}

export function publishSite(
  manifest: Manifest,
  opts: { dryRun?: boolean; keyPath?: string } = {},
): void {
  const { outDir, count, totalGzBytes } = packageSite(manifest, {
    keyPath: opts.keyPath,
    allowUnsigned: false,
  });

  const remoteUrl = runGit(["remote", "get-url", "origin"], PROJ);
  if (opts.dryRun) {
    console.log(
      `\n[dry-run] Would force-push ${count} extensions (${fmtMB(totalGzBytes)}) to ${remoteUrl} branch gh-pages`,
    );
    return;
  }

  const stage = mkdtempSync(join(tmpdir(), "v2cpus-ghpages-"));
  try {
    cpSync(outDir, stage, { recursive: true });
    runGit(["init", "-b", "gh-pages"], stage);
    runGit(["remote", "add", "origin", remoteUrl], stage);
    runGit(["config", "http.postBuffer", "524288000"], stage);
    const retained = retainPublishedExtensions(stage, totalGzBytes);
    const publishedCount = count + retained.count;
    const publishedBytes = totalGzBytes + retained.bytes;
    runGit(["add", "-A"], stage);
    runGit(
      [
        "commit",
        "-m",
        `Publish DuckDB ${manifest.duckdbVersion} ${manifest.platform} (${publishedCount} extensions)`,
      ],
      stage,
    );
    console.log(`\nPushing gh-pages to ${remoteUrl} ...`);
    const pushRes = spawnSync(
      "git",
      ["push", `--force-with-lease=${PAGES_REF}:${retained.previous}`, "origin", `HEAD:${PAGES_REF}`],
      { cwd: stage, stdio: "inherit" },
    );
    if (pushRes.status !== 0) {
      throw new Error(`git push gh-pages failed with code ${pushRes.status}`);
    }
    console.log(`\nPublished gh-pages (${publishedCount} extensions, ${fmtMB(publishedBytes)}).`);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

export function setupHostRepo(manifest: Manifest): void {
  const hostRepo = `tbbuck/${manifest.hostName}`;
  const viewRes = spawnSync("gh", ["repo", "view", hostRepo], {
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
  });
  if (viewRes.status !== 0) {
    console.log(`Creating public host repo ${hostRepo} ...`);
    const createRes = spawnSync(
      "gh",
      [
        "repo",
        "create",
        hostRepo,
        "--public",
        "--description",
        `DuckDB extension repository host discovery for ${manifest.hostName}`,
      ],
      { stdio: "inherit" },
    );
    if (createRes.status !== 0) {
      throw new Error(`gh repo create ${hostRepo} failed`);
    }
  } else {
    console.log(`Host repo ${hostRepo} already exists.`);
  }

  const stage = mkdtempSync(join(tmpdir(), "v2cpus-host-"));
  try {
    mkdirSync(join(stage, ".well-known"), { recursive: true });
    writeFileSync(join(stage, ".nojekyll"), "");
    writeFileSync(
      join(stage, ".well-known", "duckdb-extension-repo.json"),
      `${JSON.stringify({ version: 1, repository_url: manifest.repoUrl }, null, 2)}\n`,
    );
    writeFileSync(
      join(stage, "index.html"),
      `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="refresh" content="0; url=${escapeHtml(manifest.repoUrl)}" />
  <title>${escapeHtml(manifest.hostName)}</title>
</head>
<body>
  <p>DuckDB extension repository: <a href="${escapeHtml(manifest.repoUrl)}">${escapeHtml(manifest.repoUrl)}</a></p>
</body>
</html>
`,
    );

    runGit(["init", "-b", "main"], stage);
    runGit(["add", "-A"], stage);
    runGit(
      ["commit", "-m", `Configure DuckDB extension repo discovery -> ${manifest.repoUrl}`],
      stage,
    );
    const pushRes = spawnSync(
      "git",
      ["push", "--force", `https://github.com/${hostRepo}.git`, "HEAD:refs/heads/main"],
      { cwd: stage, stdio: "inherit" },
    );
    if (pushRes.status !== 0) {
      throw new Error(`git push ${hostRepo} failed`);
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }

  // Enable GitHub Pages on main branch (idempotent).
  const checkPages = spawnSync("gh", ["api", `repos/${hostRepo}/pages`], {
    encoding: "utf8",
  });
  if (checkPages.status === 0) {
    console.log(`GitHub Pages already enabled on ${hostRepo}.`);
    return;
  }
  const pagesRes = spawnSync(
    "gh",
    [
      "api",
      "-X",
      "POST",
      `repos/${hostRepo}/pages`,
      "-f",
      "build_type=legacy",
      "-f",
      "source[branch]=main",
      "-f",
      "source[path]=/",
    ],
    { encoding: "utf8" },
  );
  if (pagesRes.status === 0) {
    console.log(`Enabled GitHub Pages on ${hostRepo} (main /).`);
  } else {
    throw new Error(
      `Failed to enable Pages on ${hostRepo}: ${pagesRes.stderr ?? pagesRes.stdout ?? ""}`,
    );
  }
}
