# Dependency security posture

Last reviewed December 21, 2026

LineLight treats dependency updates as part of the production build, even when
the affected package is primarily development tooling. CI installs from the
lockfile, audits the complete dependency graph at high severity, type-checks,
builds the Sites Worker, runs the test suite, and validates the packaged
artifact.

## December 2026 dependency update

On December 21, `npm audit --package-lock-only` reported 35 findings in the
old lockfile and zero in the updated one. CI repeats the audit on each pull
request because the advisory database changes over time.

The updated build uses Next.js 16.4.5, React and React Server Components
19.2.9, Vite 8.4.5, the Cloudflare Vite plugin 1.72.2 and Wrangler 4.171.0.
This combination supports the project's Node.js 22.13 minimum. XML parsing in
the test suite uses `@xmldom/xmldom` 0.9.12.

The lockfile no longer needs the two existing development-only exceptions
for `image-size` 2.0.2. The audit policy in
[`scripts/audit-dependencies.mjs`](../scripts/audit-dependencies.mjs) is
unchanged. The new dependency tree passes without using either exception.

## Audited overrides

- `postcss` 8.5.26 keeps the CSS build on a patched PostCSS 8 release.
- `esbuild` 0.28.1 replaces the older copy used by Drizzle Kit's deprecated
  `@esbuild-kit` loader. The regression suite runs `drizzle-kit check`.
- `sharp` 0.35.6 replaces the older image adapter dependency of
  Transformers 3.8.1. The tests resize, pad, crop and round-trip a PNG through
  the Transformers adapter.
- Transformers resolves `onnxruntime-node` 1.29.0. Its installer uses
  `adm-zip` 0.6.1 and drops the earlier dependency on `tar` 7. Overriding
  `tar` directly with version 8 would break the old installer's stream API.
  The tests run a matrix multiplication through Transformers on Node. The
  browser still uses the same vendored ONNX Runtime Web archive.
- Within `vinext`, `@vercel/og` 1.4.0 brings in the patched Satori renderer
  and `image-size` 2.0.3 replaces 2.0.2. The tests render a small PNG through
  the framework's image response API and read its dimensions. Keeping
  `vinext` 0.0.50 preserves the Sites artifact's ability to load in Node.

The [compatibility tests](../tests/dependency-hardening.test.mjs) exercise
these integrations alongside the production build and artifact checks.

The [vendored SPDX inventory](../vendor/onnxruntime-web/sbom.spdx.json)
records the original build with `protobufjs` 7.6.5. The current application
lockfile resolves that dependency to 7.6.6 within the Web archive's declared
range. The archive, its checksums and its original build records are unchanged.

## Sharp production exposure

Local audiobook alignment runs Transformers in a browser Web Worker. That path
does not invoke the Node-only Sharp adapter. Offline narration now calls ONNX
Runtime directly for Supertonic and does not bundle Transformers. No Sharp
native addon, `@img` platform package, or libvips binary is packaged in `dist`.

The artifact test enforces that boundary after every production build. Sharp is
still installed for Node-side development imports, so the adapter compatibility
test remains necessary while the local alignment worker imports Transformers.

## Transformers inference-queue and cancellation-diagnostic patch

LineLight applies a narrow compatibility patch to
`@huggingface/transformers` 3.8.1 during installation. In the browser inference
path, a canceled ONNX run rejects its own promise. The upstream serialization
chain retained that rejection as the queue tail, which made every later run
reject before it could start. The LineLight patch keeps the current run promise
for its caller, preserving the original fulfillment or rejection, while a
private continuation normalizes both outcomes before that promise becomes the
tail used to schedule the next run. That queue-tail change is applied to
`src/backends/onnx.js` and the equivalent code in
`dist/transformers.web.js`.

The same install step modifies the model wrapper in `src/models.js` and the
equivalent code in `dist/transformers.web.js`. It rethrows only an error whose
name is exactly `AbortError` and whose code is exactly
`ERR_ORT_WASM_RUN_CANCELED`, before the upstream catch path formats tensor or
model inputs or writes its error diagnostic. This expected cooperative
cancellation still rejects the current caller, but it cannot serialize private
model input through the browser console. Ordinary failures and similar-looking
errors continue through Transformers' unchanged diagnostic, rejection, and
queue-recovery behavior.

The reviewed whole-file SHA-256 boundaries are:

| Installed Transformers 3.8.1 file | Upstream preimage                                                  | LineLight result                                                   |
| --------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------ |
| `src/backends/onnx.js`            | `3265edafb24d321eb4b214f45684fa1d498407e2e0eca5fea9e720958f1635f3` | `3d026ce1714db9aee4e5b6d2aead761d006ae9dea2a8e9d05800878ac881acd8` |
| `src/models.js`                   | `6ba3e066c05b5a4ae35281b0cafff0504e13a6b18d7e2e3799eb9f243a610108` | `4152078945cce8defb4807e8f17b30211f7621555f6223c2ff2c34a2bffb1530` |
| `dist/transformers.web.js`        | `1b41438d839ca3ea1346031472edee8cb3eefbf0bad48945f969559e2eb03394` | `56528ad2d27d93dfc5326346298ef47bc75fe83ac8e284d6811909c14467abe7` |

[`scripts/apply-dependency-patches.mjs`](../scripts/apply-dependency-patches.mjs)
is deliberately fail closed. Before writing any file, it checks the exact
package version, lockfile integrity, and every complete SHA-256 preimage or
already-patched digest. A partial match or unexpected dependency update aborts
installation; a fully patched installation is accepted idempotently. The
source and distributed browser representations are both covered because
development and production bundling can resolve different package entry
points. The modification and upstream package remain under Apache-2.0, with
the distributed notice in
[`public/offline-voice-license.txt`](../public/offline-voice-license.txt).
This install-time Transformers patch does not modify the repository-bundled
ONNX Runtime package, so the focused ONNX Runtime SBOM and checksum manifest
remain unchanged.

## Modified ONNX Runtime Web

LineLight uses a repository-bundled
`onnxruntime-web` 1.22.0-dev.20250409-89f8206ba4 package built from upstream
commit `89f8206ba4f1c22c39e0297fb55272e8ce8cd7d0`. The source modification adds a
generation-scoped cancellation mailbox and WebAssembly API bridge so a
multi-threaded CPU inference can observe cancellation between graph execution
steps. LineLight publishes that bridge only when the active backend is
multi-threaded WebAssembly. Single-thread WebAssembly and WebGPU do not opt in,
even in an environment where `SharedArrayBuffer` exists.

The package is a direct local file dependency rather than an unrecorded edit to
`node_modules`. [`vendor/onnxruntime-web/README.md`](../vendor/onnxruntime-web/README.md)
records the pinned source and toolchain, build procedure, and artifact layout;
the same directory contains the source patch, reproduction script, package
tarball, exact upstream MIT license and component notices, LineLight
modification notice (`LINELIGHT-NOTICE.txt`), deterministic SPDX generator and
evidence plan, and SHA-256 manifest. Artifact and input digests are recorded in
`CHECKSUMS.sha256`; this document intentionally does not duplicate them.

The retained SPDX 2.3 SBOM was generated only after the final artifact evidence
and local dependency lock agreed. The offline generator reads the exact direct
JavaScript dependency set from the notice-bearing tarball and LineLight
lockfile, then takes the union of vcpkg archives on both final linker command
lines and vcpkg-owned headers included by the local object targets those
commands link. It rejects unresolved license conclusions and keeps the vcpkg
tool checkout distinct from the source registry baseline. The generation
procedure, focused [`sbom.spdx.json`](../vendor/onnxruntime-web/sbom.spdx.json),
official-schema validation record, and npm whole-application dependency-graph
cross-check are retained under
[`vendor/onnxruntime-web/`](../vendor/onnxruntime-web/README.md) and bound by its
checksum manifest.

The runtime remains inside the private offline-narration boundary. During
installed synthesis, its worker processes locally supplied narration text and
model assets from browser storage, and forwards the same-origin shared Wasm
memory reference plus the two reviewed mailbox indices to the page. The page
helper accesses only those atomic generation cells; the protocol does not copy
narration text or document content, add a service, or add a network destination.
If a canceled run fails to acknowledge within the bounded page watchdog,
LineLight replaces that worker and permits the replacement to load the
already-prepared voice only from Cache Storage.

ONNX Runtime is MIT-licensed. The complete upstream text and a prominent notice
describing LineLight's modification are distributed in
[`public/offline-voice-license.txt`](../public/offline-voice-license.txt) and in
the vendor provenance directory. ONNX Runtime's complete upstream component
notices are also deployed unchanged in
[`public/offline-voice-third-party-notices.txt`](../public/offline-voice-third-party-notices.txt).

## Maintenance

When Supertonic, Transformers, or ONNX Runtime Web changes:

1. remove or update the corresponding override or guarded patch in a dedicated
   dependency update;
2. when ONNX Runtime Web changes, regenerate the modified runtime only from the
   pinned source and reproduction procedure, then refresh its checksums, SBOM,
   and notices;
3. regenerate the lockfile from a clean install and confirm that only the
   intended ONNX Runtime Web package is installed;
4. rerun the audit, Drizzle check, type check, lint, production build, tests,
   artifact validation, and applicable real-browser backend gates;
5. keep the compatibility, cancellation-lifecycle, and artifact tests unless
   the patched path is no longer installed at all.
