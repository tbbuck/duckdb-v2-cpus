# duckdb-v2-cpus

Signed DuckDB `v2.0.1` extensions for `linux_amd64` built with `DUCKDB_OPTIMIZATION_PROFILE=EXTENSION` (`-march=x86-64-v2 -mtune=generic`, no AVX2 / FMA / BMI1 / BMI2), published to GitHub Pages:

- **Repository catalog & prefix:** `https://tbbuck.github.io/duckdb-v2-cpus`
- **Host discovery metadata:** `https://tbbuck.github.io/.well-known/duckdb-extension-repo.json`
- **Pinned signing key fingerprint:** `sha256:2e55fa9a2d93a9f99ee5ddcf6b8c422f25f0995d217c18303f6f78ab8f432fb3`

## Installing extensions

### Option 1: Host-resolved (works under DuckDB's default `allow_extension_repositories = 'hosts'`)

```sql
CREATE EXTENSION REPOSITORY tbbuck.github.io;

INSTALL inflector FROM tbbuck.github.io;
LOAD inflector FROM tbbuck.github.io;

INSTALL stats_duck FROM tbbuck.github.io;
LOAD stats_duck FROM tbbuck.github.io;
```

### Option 2: Short alias with explicit prefix

```sql
SET allow_extension_repositories = 'allowed';
CREATE EXTENSION REPOSITORY v2cpus WITH PREFIX 'https://tbbuck.github.io/duckdb-v2-cpus';

INSTALL inflector FROM v2cpus;
LOAD inflector FROM v2cpus;
```

Once created, repositories stay trusted across sessions without `-unsigned`, and `UPDATE EXTENSIONS;` picks up newer builds automatically.

## Local workflow

Everything runs through `./bin/v2cpus` (zero dependencies — executes directly on Node 24):

```bash
./bin/v2cpus doctor                 # Check toolchain, ../duckdb, vcpkg, and signing key
./bin/v2cpus build-core             # Build x86-64-v2 libduckdb_static.a + minimal CLI once
./bin/v2cpus build                  # Build all extensions in extensions.json (or pass names)
./bin/v2cpus verify                 # Footer check + ISA audit + real hardware LOAD smoke test
./bin/v2cpus package                # Sign, gzip, and assemble build/site/
./bin/v2cpus publish                # Package and force-push squashed gh-pages branch
./bin/v2cpus setup-host             # Create/update tbbuck.github.io host-discovery repo
```

## Adding a new extension

1. Add an entry to [`extensions.json`](extensions.json):
   - Local checkout: `{ "name": "myext", "kind": "external", "source": "../myext", "vcpkg": false, "description": "...", "smokeSql": "SELECT ...;" }`
   - Remote git repo: `{ "name": "myext", "kind": "external", "gitUrl": "https://github.com/org/myext", "gitRef": "v1.0.0", "vcpkg": false, "description": "...", "smokeSql": "SELECT ...;" }`
   - Optional fields: `"submodules"` (selective submodules to initialize without cloning a second `duckdb`), `"includeDir"`, `"patches"` (applied on a staged copy under `build/staged/`, never mutating the source tree), `"cmakeArgs"`, `"extensionVersion"`.
2. Build, verify, and publish:
   ```bash
   ./bin/v2cpus build myext
   ./bin/v2cpus verify myext
   ./bin/v2cpus publish
   ```

## Signing key

- Default path: `~/.duckdb-v2-cpus-signing.pem` (override via `V2CPUS_SIGNING_KEY` or `--key`).
- Must be a 2048-bit RSA private key in PEM format (`chmod 600`), never committed to git.
- `publish` refuses to run unsigned.
