# Next task — F1-D

[Draft PR #6](https://github.com/Valethya/Ecommerce-native/pull/6) remains active on `feat/f1-d-catalog-domain`. See [acceptance evidence](docs/f1-d-evidence.md) for the initial audit, API, dependency findings and local results.

- Completed catalog transitions, collection membership and order, media processing, public filtering, transaction evidence and regression tests. Local typecheck, 83 tests, build, production smoke and both dependency audits passed.
- Review of `2713e37` found four reproducible inconsistencies in session revocation, stale gallery edits, conversion replay and public collection reads. The corrective commit adds version preconditions, authorization rechecks, consistent reads and rejection evidence. See the [findings](docs/f1-d-evidence.md#adversarial-review-of-2713e37).
- **Next task** — Obtain the successor SHA with `gh pr view 6 --json headRefOid`. Verify the [CI run on the exact PR head](https://github.com/Valethya/Ecommerce-native/pull/6/checks). The remaining gate is an independent adversarial review of that same commit against master, §§14, 18 and 20 and the accepted ADRs. Recheck concurrent reactivation, historical identity, image access and audit rollback. Fix findings on this branch and repeat checks after changes.
- No paid service or provider decision is pending. Media uses existing MongoDB storage. The optional availability filter needs authoritative data before runtime activation. Stock and the technical panel remain outside this slice.
- Keep the PR in draft. Do not merge, change master or start F1-E under this authorization.
