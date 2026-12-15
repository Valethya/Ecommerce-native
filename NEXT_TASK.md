# Next task — F1-D

[Draft PR #6](https://github.com/Valethya/Ecommerce-native/pull/6) remains active on `feat/f1-d-catalog-domain`. See [acceptance evidence](docs/f1-d-evidence.md) for the initial audit, API, dependency findings and local results.

- Completed catalog transitions, collection membership and order, media processing, public filtering, transaction evidence and regression tests. Local typecheck, 74 tests, build, production smoke and both dependency audits passed.
- Verify the [CI run on the exact PR head](https://github.com/Valethya/Ecommerce-native/pull/6/checks). The remaining gate is an independent adversarial review of that same commit against master, §§14, 18 and 20 and the accepted ADRs. Recheck concurrent reactivation, historical identity, image access and audit rollback. Fix findings on this branch and repeat checks after changes.
- No paid service or provider decision is pending. Media uses existing MongoDB storage. The optional availability filter needs authoritative data before runtime activation. Stock and the technical panel remain outside this slice.
- Keep the PR in draft. Do not merge, change master or start F1-E under this authorization.
