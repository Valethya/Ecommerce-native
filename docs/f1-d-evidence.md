# F1-D acceptance evidence

The [canonical specification](spec/ecommerce-native-0.15.5.md) governs this slice. The base was `51a3717` on master. Draft [PR #6](https://github.com/Valethya/Ecommerce-native/pull/6) had 25 commits at `7f14813`, [green CI](https://github.com/Valethya/Ecommerce-native/actions/runs/44556550926) and no reviews. The initial state column records the code audit at that revision.

The numbers follow the [contract](f1-d-catalog-contract.md). Test references link to [edits](../apps/api/test/catalog-edit-integration.test.ts), [public reads](../apps/api/test/catalog-public-integration.test.ts) and [validation](../apps/api/test/catalog-validation.test.ts).

| Gate | Initial state | Evidence on this branch |
| --- | --- | --- |
| 1 · §14.1–3 | Partial | Edits test default variant uniqueness and creation rollback. Validation rejects zero variants. The initial variant has a distinct initialization event. |
| 2 · §14.4,8 | Partial | Edits race slug, SKU and option claims. Unique indexes and a shared product version serialize competing writes. Canonical pairs sort independently of display order. |
| 3 · §14.3–6 | Partial | Validation tests cardinalities. Edits race activations at 99, upload a thirteenth image, verify default 50 and bulk limit edits. Product PATCH applies purchaseLimit to existing variants and records each difference. |
| 4 · §14.9–10 | Partial | Edits reject array actions and missing media, publish without inventory, unpublish, archive and restore to draft. Disabling the last offer atomically returns the product to draft. |
| 5 · §18 | Partial | Edits cover absent session, missing CSRF, read-only access, revoked permission and unrelated inventory permission. Existing F1-C tests run alongside them. |
| 6 · §14.7,11 | Partial | Public tests exercise privacy, escaped search, ordered pages, combined options, malformed keys and injected availability. Edits reject dangling collection IDs. |
| 7 · §14.8,12 | Missing conversion | Edits round-trip a variant with order history through an option schema, retain ID, price and SKU, and reject incompatible activation. No product or variant delete endpoint exists. Order snapshots belong to the later order domain. |
| 8 · §14.6 | Missing upload | Edits exercise invalid bytes, resizing, WebP output, draft and archived privacy, replacement, ordering, removal, fallback, missing references, image cap and audit failure. |
| 9 · §14.5,13 and §20.4–6,11 | Partial | Edits verify variant-only pricing, actor snapshots and request correlation. Forced audit failures roll back product, variant and media writes. Session references contain database IDs only. The transverse ledger remains F6-A. |
| 10 · workflow | Open | Local checks below passed. Verify the [checks for the current commit](https://github.com/Valethya/Ecommerce-native/pull/6/checks). Independent final review remains open. |

## Operating the API

All writes below use the existing MFA session, catalog management permission and CSRF header under `/admin/catalog/products/:productId`.

Read the product detail with GET and preserve its quoted ETag. Pass that exact value as If-Match on PATCH /options with seed, PUT /gallery and PUT /collections when replacing existing memberships. Send it on all product edits to detect stale clients. A missing required tag returns 428. A mismatched tag returns 412. Reload the detail and reconcile the intended edit before retrying. Do not blindly replay a replacement with a newer tag.

- PATCH `/options` with `{"options":[{"name":"Tamaño","values":["M","L"]}],"seed":{"Tamaño":"M"}}` in draft. Explicit seed retires active variants and selects an existing identity or creates an inactive one with zero price. Read the product detail, set variant price and activate explicitly. Reverse with `{"options":[],"seed":{}}`. Existing SKUs stay reserved. Ordinary edits without seed must preserve option names and active combinations.
- PUT `/collections` replaces memberships with `{"collections":[{"id":"<collection ObjectId>","position":1}]}`. Archive retains membership and hides the collection publicly.
- POST `/images` or PUT `/images/:assetId` with raw JPEG, PNG or WebP and matching MIME type. Sharp decodes locally, applies orientation, bounds the longest edge to 1600 px and emits WebP quality 82 without original metadata. Limits are 5 MiB and 16 million input pixels. Store only optimized bytes in separate MongoDB documents. Budget database space and backups per installation. No provider, credentials or paid infrastructure added.
- PUT `/gallery` with ordered `images` entries containing assetId and optional alt plus primaryImageAssetId. Omission removes assets and clears linked variant overrides. Replacement relinks them. Use GET `/admin/catalog/images/:assetId` for authenticated preview or `/catalog/images/:assetId` for published media.
- GET `/catalog/products?collection=summer&option=Tamaño&value=M&option=Color&value=Rojo&page=1` matches one active variant before pagination. Optional available=true/false uses an injected list of available variant IDs. The standalone runtime returns 400 without an authoritative inventory source. No stock simulation or inventory implementation.

## Verification and dependency impact

Node 24.22.3, MongoDB 8.0.12 single-node rs0. Local Docker exited 139 during initial attempts. The successful rerun used native mongod with the same replica-set contract. Run `npm ci --ignore-scripts`, `npm run check` (typecheck, 83 tests in 12 files, build) and the production smoke step in [CI](../.github/workflows/f1-a-ci.yml) covering readiness, database connectivity, liveness, disabled smoke UI and clean SIGTERM. Existing admin routes emit a Mongoose deprecation warning about the new option.

Initial npm audit flagged 10 packages (3 critical, 4 high, 3 moderate). These are dependency findings, not evidence of compromise.

- body-parser and qs process HTTP input. Request parsing resource exhaustion matters on public routes. proxy-addr spoofing depends on proxy trust settings. The app does not enable trust proxy.
- MongoDB driver and Mongoose findings involve connection configuration, timeouts, casting and filters. Local tests use a direct URI without OIDC. Deployed SRV configuration can differ. Catalog writes validate fields server-side. Zod resource consumption depends on input size and constraints.
- Vite, Vitest, mocker and source-map tooling affect development or testing. The production entry point does not start a development server.

Updated Express, Mongoose, Zod, Vitest and transitive locks within their major lines. Both `npm audit` and `npm audit --omit=dev` reported zero known vulnerabilities after clean installation. Recheck against the current advisory database before release.

## Adversarial review of 2713e37

**CHANGES REQUIRED.** The [original run](https://github.com/Valethya/Ecommerce-native/actions/runs/49605369606) and a fresh local run passed 74 tests. I reviewed the 21 changed files against master `51a37170f9bc5e20c7e2d47c5a8519537ab99f1e`, including the admin boundary, catalog routes and indexes, tests, dependency lock and planning documents. The workflow and canonical specification did not change. This is a corrective review by the implementer. Gate 10 still requires independent review of the successor commit.

| Risk and gates | Observed before correction | Correction and regression evidence |
| --- | --- | --- |
| High · 5, 8, 9 | A session revoked while Sharp decoded an upload still received 200. | Every write attempt reloads the session and current account in its MongoDB transaction and checks expiry, revocation, CSRF binding, MFA and permission. Revocation during decode now gives 401 with zero assets or upload events. This check uses the transaction snapshot. |
| High · 7, 8, 9 | A stale gallery PUT returned 200 and removed a later upload. | Product detail reads use a consistent snapshot. The API checks If-Match inside the transaction, including on retries. The test preserves both images and rejects stale and missing tags. The same guard protects replacement of existing collection memberships. |
| High · 1, 2, 4, 7 | Replaying an option conversion after activation returned 200 and disabled the newly activated offer. | Explicit conversions require the observed product version. Two competing conversions yield one 200 and one 412. A failed retirement audit rolls back the new identity, deactivation, version and earlier event. Original round-trip assertions still check the historical ID, SKU, combination and price. |
| Medium · 6 | During an availability lookup a collection was archived and a product then published. The old query returned the product for a collection in which it was never publicly visible. | Collection resolution, product aggregation and active membership projection share a MongoDB snapshot. The interleaving test returns an empty page. |
| Audit coverage · 5, 9 | Rejected publication had no corresponding security evidence. | Catalog handlers record rejected writes in the existing admin security log with server request ID and reason. No successful domain event is fabricated. Extra tests check cross-product variant and image references and duplicate memberships. |

Nine additional tests run in the two integration suites. The existing tests supply versions for protected writes and retain their success, rejection and persistence assertions. Reproduce with the commands above and `git diff --check origin/master`. Inspect the exact remote SHA with `gh pr view 6 --json headRefOid,statusCheckRollup,isDraft`.

### Availability boundary

Sections 14.9 and 14.14 distinguish publication from calculated availability. Section 14.11 includes an optional availability filter. Sections 15.1–2 assign physical, reserved and available quantities to inventory. The [roadmap](roadmap.md) assigns that authority to F1-E. F1-D can test filtering by supplied IDs, including matching options on the same active variant, and reject an unsupported request when no source is configured. Real stock activation is deferred to F1-E. Its implementation must verify consistency with inventory at integration time. The catalog snapshot cannot guarantee consistency for an arbitrary injected source.
