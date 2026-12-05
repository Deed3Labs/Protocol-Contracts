# CLAUDE.md

## Branches

Changes move feature branch → `dev` → `preview` → `main`, each step a pull request:

| Branch | What it is | API (Railway) | Apps (Vercel) |
|---|---|---|---|
| feature | One piece of work, opened as a PR into `dev` and deleted once merged | none | a preview, once the PR exists |
| `dev` | Where work lands | `dev` environment: `protocol-contracts-dev.up.railway.app`, Base Sepolia | demo.useclear.org, merchant.useclear.org, command.useclear.org |
| `preview` | `main`'s next release, tested before it ships | `preview` environment: `api-preview.useclear.org`, Base mainnet, providers on sandbox | a preview of every app it changes |
| `main` | Production | `production` environment: `api.useclear.org`, Base mainnet | production, held while `.production-hold` exists |

- Open feature PRs against `dev`, never `preview` or `main`. Promote with a `dev` → `preview` PR, then `preview` → `main`.
- Merge the promotion PRs with a merge commit, not a squash, so the three branches keep one history.
- `preview` and `main` take pull requests only, and the `ci` check must pass, admins included. `dev` requires the `ci` check.
- The `production` API deploys from `main`. The `preview` API environment is being set up ([Deploying the server → Environments](docs/operators/api-deploy.md#environments)); until it is, nothing deploys from `preview` to Railway, and the old production API (`legacy-production`, at `protocol-contracts-preview.up.railway.app`) keeps running, frozen.

## Pushing and Vercel previews

Every push to a branch can start a Vercel build of `apps/member` and `apps/merchant`, and those builds are billed. `scripts/vercel-ignore.sh` decides which ones run:

- Production (`main`) always builds.
- `dev` and `preview` build an app whenever a push changes something that app is built from: its folder, the `packages/*` it uses, or the root install files. demo.useclear.org and merchant.useclear.org follow `dev`.
- Other branches only get previews once they have a pull request, and then by the same rule.

So:

- Commit as often as you like, but push at the end of a phase or a hard stop, not after every commit.
- The first push of a new branch happens before its PR exists, so it gets no preview. If you need one straight away, open the PR and push again.
- For pushes that only touch docs or prompts, put `[skip preview]` in the commit message.

## CI

Vercel only builds the sites (`build:vercel`, no `tsc`). Type checking and tests run in GitHub Actions (`.github/workflows/ci.yml`) on pull requests, and the `ci` check is what blocks a merge. Before pushing, run `npx turbo run typecheck test --affected` (Node 22, with bun installed).
