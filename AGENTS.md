# AGENTS.md

## What this project is

A JS package (`packages/s3-optimizer`) that auto-optimizes storage: numbered
tiers (0 fastest, bigger slower), our own tiering logic only — no AWS
Intelligent-Tiering, no Azure Smart Tiering. Cross-cloud (S3 first, Azure
blob next). 4 inputs: env vars (no defaults), tiers (default 2, preset 3,
more = custom), variables (default: age, last read, last edited; custom:
views, likes), functions (default: age / last-read / last-edited check;
custom: user function, pick one default at a time).

## Agent model

Always run agent sessions on `muse-spark-1.3-contributor` ONLY (cheapest).

## Git identity

Every commit as `vsreddyh <shouryanreddyh@gmail.com>`
(`git -c user.name=vsreddyh -c user.email=shouryanreddyh@gmail.com commit ...`).
Never use another name/email.

## Git workflow — main + branch per peer (no exceptions)

- ALL changes land on `main` via branch + PR — never commit or push directly
  to `main`, not even one-line fixes.
- After a PR merges, delete the branch locally AND remotely
  (`git branch -d <b>` + `git push origin --delete <b>`), then prune
  (`git fetch --prune`). Wipe other branches already merged into `main`.
- **The Nth PR of a piece of work targets the branch of PR N−1, never `main`.**
  PR 1 → `main`; PR 2 → PR 1's branch; PR 3 → PR 2's branch, etc. Merge
  strictly bottom-up, one at a time. Why: stacked PRs touching the same
  files (CHANGELOG, version) conflict on out-of-order merge; a chain makes
  the dependency explicit.

## PR review loop (`opencode-review.yml`)

Every push to an open PR triggers an automatic review (~2 min; timeout
10 min; new push cancels in-flight). While waiting for review/checks, sleep
between polls (`sleep 60`, then `gh pr checks` / `gh pr view --comments`) —
never busy-loop. Verify each finding before fixing, then fix correctness,
security, CI, documented rules and docs. Nothing real → ask the user to merge.

## CI

- `node-test.yml`: `npm test --workspace=s3-optimizer` on PRs + `main`.
- `opencode-review.yml`: review-only, `contents: read`, posts findings as
  PR comments. Needs `OPENCODE_API_KEY` secret (fork PRs skip).
- JS verification is local: `npm test --workspace=s3-optimizer`. No SDK
  installs beyond Node 24.

## Gotchas

- `opencode.json` grants `/tmp/*` — the reviewer stages scratch files in
  `/tmp`. Do not delete it as dead config.
- Tests run via workspace script (`node --test test/core.test.js` inside
  `packages/s3-optimizer`). Keep them pure (no network, no creds).
- Tier rule: 0 fastest, bigger slower. Default 2 tiers, preset 3, more =
  custom. One default function at a time; custom function optional.
