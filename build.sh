#!/usr/bin/env bash
set -euo pipefail
RECIPE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORK="$(mktemp -d "${RUNNER_TEMP:-/tmp}/fkh-php-build.XXXXXXXX")"
OUT="$RECIPE/qa-artifact"
SOURCE_OUT="$RECIPE/qa-source"
test ! -e "$OUT"
test ! -e "$SOURCE_OUT"
mkdir -p "$OUT" "$SOURCE_OUT" "$WORK/upstream"
echo "SOURCE_DOWNLOAD_STARTED"
curl --fail --location --retry 3 --max-time 600 --proto '=https' 'https://api.github.com/repos/seanmorris/php-wasm/tarball/dcd79d8d9d37ceafe7e686d38667d6df789df4fc' -o "$WORK/upstream.tar.gz"
echo "2550f6f7353d1ac9262a2e5b35b8ac6d880de1e998b7bb0cfa191a0644667abf  $WORK/upstream.tar.gz" | sha256sum -c -
curl --fail --location --retry 3 --max-time 300 --proto '=https' 'https://www.php.net/distributions/php-8.4.29.tar.xz' -o "$WORK/php.tar.xz"
echo "f9b561a9990affaf48d0bec376a6b8c15c3324db0eac178b2a90a31bd285db47  $WORK/php.tar.xz" | sha256sum -c -
tar -xzf "$WORK/upstream.tar.gz" --strip-components=1 -C "$WORK/upstream"
cd "$WORK/upstream"
echo "271a6fbd3b86fc79d301dc1b52570e24e6ade5f4ae5f4bc405a11f9d6339409f  Makefile" | sha256sum -c -
echo "62e8d8ca3fb917610ac1e072c90f8c5c8e6f726b7217e4bda395e4c527e897fe  patch/php8.4.patch" | sha256sum -c -
echo "f3ea7fb279a2fe13ec08601a152b5fe3dfa039d805611939287875599f6bf37e  package-lock.json" | sha256sum -c -
mkdir -p third_party/php8.4-src
tar -xJf "$WORK/php.tar.xz" --strip-components=1 -C third_party/php8.4-src
grep -F '#define PHP_VERSION "8.4.29"' third_party/php8.4-src/main/php_version.h
test -f third_party/php8.4-src/.gitignore
echo "3ccb32665d5222e809b27a03c3db46a0b1535bca274ebb7829fa4111d5b2aede  $RECIPE/patches/php8.4.29-fkh-compat.patch" | sha256sum -c -
cp "$RECIPE/patches/php8.4.29-fkh-compat.patch" patch/php8.4.patch
git apply --check --no-index patch/php8.4.patch
# Let upstream Make apply the checked patch; no manual patched stamp.
cp "$RECIPE/fkh-minimal.mak" .env
# Pin base OCI image digest. Record the final image ID and package versions separately.
python3 - <<'PY'
from pathlib import Path
p=Path('emscripten-builder.dockerfile')
s=p.read_text(); old='FROM emscripten/emsdk:${EMSDK_VERSION}'
assert s.count(old)==1
p.write_text(s.replace(old,'FROM emscripten/emsdk:6.0.6@sha256:be96eff5810e42c632f3f8b795388a6b596e4fb21ec28b9e1fb1bc49bb3b1eef'))
PY
echo "PINNED_SOURCES_AND_PATCH=PASS"
docker compose version
npm ci --ignore-scripts --no-audit --no-fund
# Run harness checks before the expensive native compilation.
cp "$RECIPE/smoke.mjs" "$WORK/upstream/fkh-smoke.mjs"
./node_modules/.bin/playwright install --with-deps chromium firefox webkit
for browser in chromium firefox webkit; do FKH_QA_BROWSER="$browser" node fkh-smoke.mjs --self-test; done
# The upstream aggregate worker target requires source/PhpCliWorker.mjs,
# which is absent at the pinned commit. FKH uses the raw loader, not that wrapper.
echo "e1b00078c14c3be24cc536c5ccfc2213afdb75497cff892e9bad4f3230ffbb3b  packages/php-cli-wasm/static.mak" | sha256sum -c -
LOADER=packages/php-cli-wasm/php8.4-cli-worker.mjs
BUILD_ARGS=(PHP_VERSION=8.4 PHP_VERSION_FULL=8.4.29 MAKE_SHUFFLE= CPU_COUNT=2)
make -n "$LOADER" "${BUILD_ARGS[@]}" > "$WORK/direct-plan.log" 2>&1 || { cat "$WORK/direct-plan.log"; exit 1; }
grep -F -- 'emmake make cli install-cli' "$WORK/direct-plan.log" >/dev/null
grep -F -- '-s ENVIRONMENT=worker' "$WORK/direct-plan.log" >/dev/null
grep -F -- '-s MAIN_MODULE=0' "$WORK/direct-plan.log" >/dev/null
grep -F -- '--enable-mbstring' "$WORK/direct-plan.log" >/dev/null
echo "RAW_WORKER_BUILD_PLAN=PASS"
make image MAKE_SHUFFLE=
# Exact raw worker target still applies PHP patch, configures and compiles.
make "$LOADER" "${BUILD_ARGS[@]}" 2>&1 | tee "$WORK/native-build.log"
grep -E "warning: undefined symbol:" "$WORK/native-build.log" > "$OUT/link-warnings.txt" || test "$?" -eq 1
python3 - "$OUT/link-warnings.txt" <<'PY2'
import re,sys
from pathlib import Path
text=Path(sys.argv[1]).read_text()
symbols=set(re.findall(r'warning: undefined symbol:\s+([A-Za-z_][A-Za-z_0-9]*)',text))
assert 'getdtablesize' not in symbols, 'Native FD patch did not eliminate getdtablesize'
assert symbols <= {'php_embed_init','php_embed_shutdown','posix_spawnp'}, f'Unexpected linker warnings: {symbols}'
print('LINK_SYMBOL_GUARD=PASS',sorted(symbols))
PY2
# Verify the native patch actually ran, not merely the dry-run check.
grep -F 'Direct numeric file descriptors are not supported in browser PHP' third_party/php8.4-src/ext/standard/php_fopen_wrapper.c

test -s "$LOADER"
WASM=()
for path in packages/php-cli-wasm/php8.4-cli-worker.mjs.wasm packages/php-cli-wasm/php8.4-cli-worker.wasm; do
  if [ -s "$path" ]; then WASM+=("$path"); fi
done
test "${#WASM[@]}" -eq 1
cp "$LOADER" "$OUT/php-cli-worker.mjs"
cp "${WASM[0]}" "$OUT/php.wasm"
cp "$RECIPE/fkh-minimal.mak" "$OUT/build-profile.mak"
cp "$RECIPE/patches/php8.4.29-fkh-compat.patch" "$OUT/"
cp -r "$RECIPE/licenses" "$OUT/"
# Record the native dependency licenses present in the source tree, not a claim of complete review.
mkdir -p "$OUT/licenses/php-source"
find third_party/php8.4-src -type f \( -iname 'license*' -o -iname 'copying*' -o -iname 'notice*' \) -print0 | while IFS= read -r -d '' file; do
  relative="${file#third_party/php8.4-src/}"; mkdir -p "$OUT/licenses/php-source/$(dirname "$relative")"; cp "$file" "$OUT/licenses/php-source/$relative"
done
docker image inspect seanmorris/php-emscripten-builder --format '{{.Id}}' >"$OUT/builder-image-id.txt"
docker compose run -T --rm emscripten-builder emcc --version >"$OUT/emscripten-version.txt"
docker compose run -T --rm emscripten-builder dpkg-query -W >"$OUT/builder-packages.txt"
# Browser fixture uses an opaque iframe and a classic blob Worker; no localhost server.
for browser in chromium firefox webkit; do
  FKH_QA_BROWSER="$browser" node fkh-smoke.mjs "$OUT" | tee "$OUT/browser-smoke-$browser.log"
done
cp "$OUT/browser-smoke-chromium.log" "$OUT/browser-smoke.log"
# Keep source/relink materials in a separate downloadable artifact; only the
# pinned public upstream sources and allowlisted recipe are included.
SOURCE="$WORK/source-bundle"
mkdir -p "$SOURCE"
cp "$WORK/upstream.tar.gz" "$SOURCE/php-wasm-upstream-pinned.tar.gz"
cp "$WORK/php.tar.xz" "$SOURCE/php-8.4.29.tar.xz"
tar -C "$RECIPE" -czf "$SOURCE/fkh-build-recipe.tar.gz" \
  build.sh smoke.mjs fkh-minimal.mak README.md .github/workflows/build.yml licenses patches
cp "$WORK/native-build.log" "$SOURCE/native-build.log"
cp "$WORK/direct-plan.log" "$SOURCE/direct-plan.log"
cp "$OUT/builder-image-id.txt" "$OUT/emscripten-version.txt" "$OUT/builder-packages.txt" "$SOURCE/"
# Actual SDK system-library source and JavaScript glue; record toolchain source
# identity plus its local compatibility patch. No environment/credentials.
docker compose run -T --rm emscripten-builder bash -lc \
  'cd /emsdk/upstream/emscripten && git rev-parse HEAD' > "$SOURCE/emscripten-commit.txt"
grep -Ex '[0-9a-f]{40}' "$SOURCE/emscripten-commit.txt"
cp patch/emscripten-6.0.6.patch "$SOURCE/"
docker compose run -T --rm emscripten-builder bash -lc \
  'set -e; cd /emsdk/upstream/emscripten; test -f LICENSE; test -d system; test -d src; tar -czf - LICENSE system src' > "$SOURCE/emscripten-linked-sources.tar.gz"
tar -tzf "$SOURCE/emscripten-linked-sources.tar.gz" >/dev/null
docker compose run -T --rm emscripten-builder bash -lc \
  'set -euo pipefail; cd /emsdk/upstream/emscripten; { printf "LICENSE\0"; find system src -type f \( -iname "license*" -o -iname "copying*" -o -iname "notice*" -o -iname "copyright*" \) -print0; } | tar --null -T - -czf -' > "$OUT/licenses/emscripten-notices.tar.gz"
tar -tzf "$OUT/licenses/emscripten-notices.tar.gz" >/dev/null
cp "$OUT/licenses/emscripten-notices.tar.gz" "$SOURCE/"
# Include generated linker inputs where present, for relinking review.
(
 cd third_party/php8.4-src
 find . -type f \( -name '*.o' -o -name '*.lo' -o -name '*.a' \) -print0 > "$WORK/object-list"
 python3 - "$WORK/object-list" <<'PY2'
import sys
from pathlib import Path
names=[v for v in Path(sys.argv[1]).read_bytes().split(b'\0') if v]
assert len(names)>100, 'No substantial compiled linker inputs captured'
assert any(b'libmbfl' in v for v in names), 'libmbfl objects missing'
print('RELINK_OBJECT_INVENTORY=PASS',len(names))
PY2
 tar --null -T "$WORK/object-list" -czf "$SOURCE/php-link-objects.tar.gz"
)
cp third_party/php8.4-src/Makefile "$SOURCE/php-generated-Makefile"
cp third_party/php8.4-src/main/php_config.h "$SOURCE/php_config.h"
# The entire exact PHP and upstream archives are included for rebuilds; the
# patch and recipe contain the FKH changes. This is a review package, not a
# legal conclusion or an authorization to distribute publicly.
cat > "$SOURCE/README.txt" <<'EOF'
FKH R4B2G source and relink review materials.
PHP 8.4.29 with mbstring/libmbfl (LGPL-2.1) statically linked.
Original source archives, exact recipe and patches, SDK linked sources and
notices, build logs, object inventory and generated build configuration
are included. The recipe uses the pinned upstream container and source hashes.
For a modified libmbfl build, review the recipe, extract the pinned sources,
apply the recipe's PHP patch, modify libmbfl source and rerun the documented
raw worker target with the same environment. The stock recipe itself checks
the pristine input hashes; a custom rebuild must deliberately update those
pins to match its modified sources. The production site's hash gate accepts
only its approved binary; it does not restrict independent local rebuilding
or modification of the runtime. No production approval is implied.
EOF
tar -C "$SOURCE" -czf "$SOURCE_OUT/FKH_PHP_8.4.29_SOURCE_RELINK.tar.gz" .
tar -tzf "$SOURCE_OUT/FKH_PHP_8.4.29_SOURCE_RELINK.tar.gz" > "$SOURCE_OUT/source-inventory.txt"
python3 - "$SOURCE_OUT" "$OUT" <<'PY2'
from pathlib import Path
import hashlib,json,sys
p=Path(sys.argv[1]); out=Path(sys.argv[2])
entries={}
for f in sorted(p.iterdir()):
    if f.is_file():
        with f.open('rb') as stream: digest=hashlib.file_digest(stream,'sha256').hexdigest()
        entries[f.name]={'sha256':digest,'bytes':f.stat().st_size}
(out/'source-artifact-manifest.json').write_text(json.dumps(entries,indent=2)+'\n')
PY2
echo "SOURCE_RELINK_REVIEW_MATERIALS=PASS"
# Candidate only: a passing CI run does not authorize redistribution or production.
python3 - "$OUT" <<'PY'
from pathlib import Path
import json,hashlib,sys,os
p=Path(sys.argv[1]); data={}
for f in sorted(p.rglob('*')):
    if f.is_file(): data[f.relative_to(p).as_posix()]={'sha256':hashlib.sha256(f.read_bytes()).hexdigest(),'bytes':f.stat().st_size}
(p/'manifest.json').write_text(json.dumps({'status':'R4B2G_QA_RUNTIME_CANDIDATE_NOT_PRODUCTION_APPROVED','phase':'R4B2G','memory_policy':'128MiB initial; 256MiB WASM linear maximum; PHP allocator limit not enforced','browser_engines':['chromium','firefox','webkit'],'php_version_measured':'8.4.29','upstream_commit':'dcd79d8d9d37ceafe7e686d38667d6df789df4fc','php_source_sha256':'f9b561a9990affaf48d0bec376a6b8c15c3324db0eac178b2a90a31bd285db47','github_repository':os.getenv('GITHUB_REPOSITORY'),'github_run_id':os.getenv('GITHUB_RUN_ID'),'github_sha':os.getenv('GITHUB_SHA'),'files':data},indent=2)+'\n')
PY
echo "STATUS=PASS_R4B2G_CI_QA_RUNTIME_BUILD; DEPLOYMENT=NO"
