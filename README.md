# Fast Forward PR Action

Fast-forward-only merge of a pull request, triggered by a `/fast-forward`
comment. When someone comments on a PR, the action moves the **base** branch
forward to the PR's **head** commit — the equivalent of:

```sh
git checkout <base> && git merge <head> --ff-only
```

…but it does it **entirely through the GitHub REST API** — no repository
checkout, no `git`, and **zero dependencies**.

This is a fresh, independent implementation inspired by
[`endre-spotlab/fast-forward-js-action`](https://github.com/endre-spotlab/fast-forward-js-action).
It keeps a compatible set of inputs but is faster and simpler.

## Why it's faster

| | This action | Typical git-based action |
| --- | --- | --- |
| Repository checkout | ❌ none | ✅ full/partial clone |
| Runtime | `node20` | older `node12`/`node16` |
| Dependencies installed | **0** | `@actions/*` + Octokit (bundled `dist/`) |
| Work done | 2–3 API calls | clone + git merge + push |
| Build step | none (single `index.js`) | `ncc`/`tsc` bundle |

A run is just: look up the PR → `compare base...head` → move the base ref.
No clone means it doesn't get slower as the repository grows.

## How it works

1. On an `issue_comment` containing `/fast-forward`, the action looks up the PR.
2. It calls `GET /repos/{owner}/{repo}/compare/{base}...{head}`.
   - `ahead` → base is a strict ancestor of head → **fast-forward possible**.
   - `identical` → already up to date → success (no-op).
   - `behind` / `diverged` → **not possible**, the action fails.
3. If possible, it updates the base ref with
   `PATCH /repos/{owner}/{repo}/git/refs/heads/{base}` (non-forced), which the
   server only accepts if it is a true fast-forward — so it is race-safe.
4. It comments the result on the PR, optionally sets a commit status, and adds
   a 👍 / 👎 reaction to the triggering comment.

## Usage

Create `.github/workflows/fast-forward.yml`:

```yaml
name: Fast Forward

on:
  issue_comment:
    types: [created]

permissions:
  contents: write        # move the base branch ref
  pull-requests: write   # comment on the PR
  statuses: write        # only needed when update_status is true

jobs:
  fast-forward:
    if: ${{ github.event.issue.pull_request }}
    runs-on: ubuntu-latest
    steps:
      - uses: KieranBeals/fast-forward-action@v1
        with:
          github_token: ${{ secrets.GITHUB_TOKEN }}
```

Then comment `/fast-forward` on any pull request.

### Restrict which branches can be fast-forwarded

Use `allowed_base_branches` to only permit fast-forwarding into specific
branches (e.g. `staging` and `dev`) and block every other base:

```yaml
- uses: KieranBeals/fast-forward-action@v1
  with:
    github_token: ${{ secrets.GITHUB_TOKEN }}
    allowed_base_branches: 'staging, dev'
    # optional custom message when blocked:
    # blocked_message: ':no_entry: `{base}` is protected — only `staging` and `dev` accept fast-forwards.'
```

A `/fast-forward` on a PR whose base is, say, `main` is then rejected with a
comment and a failing status (`status` output is `blocked`).

> **Note:** `issue_comment` workflows always run from the workflow file on your
> repository's **default branch**, so merge this workflow to the default branch
> before the trigger will fire.

### Advanced example (custom messages + merge gating)

```yaml
- uses: KieranBeals/fast-forward-action@v1
  with:
    github_token: ${{ secrets.GITHUB_TOKEN }}
    merge_command: '/ff'
    update_status: 'true'
    success_message: ':rocket: `{base}` fast-forwarded to `{sha}`.'
    failure_message: ':x: `{base}` cannot be fast-forwarded to `{head}`. Rebase and retry.'
    production_branch: 'main'
    staging_branch: 'staging'
    failure_message_same_stage_and_prod: 'Staging matches production but the FF still failed — rebase `{head}`.'
    failure_message_diff_stage_and_prod: 'Staging and production differ; promote staging first.'
```

## Inputs

| Name | Required | Default | Description |
| --- | --- | --- | --- |
| `github_token` | no\* | — | Token for API calls, usually `${{ secrets.GITHUB_TOKEN }}`. Falls back to the `GITHUB_TOKEN` env var. |
| `merge_command` | no | `/fast-forward` | Comment text that triggers the action on `issue_comment` events. |
| `update_status` | no | `false` | If `true`, sets a commit status (context `fast-forward`) on the head, usable to gate merging. |
| `allowed_base_branches` | no | — (all allowed) | Allowlist of base branches that may be fast-forwarded, comma/space/newline separated (e.g. `staging, dev`). A fast-forward targeting any other base branch is blocked. |
| `blocked_message` | no | built-in | Comment posted when a fast-forward is blocked by `allowed_base_branches`. Supports the same placeholders. |
| `success_message` | no | built-in | Comment posted on success. Supports `{base}`, `{head}`, `{sha}` placeholders. |
| `failure_message` | no | built-in | Comment posted on failure. Supports the same placeholders. |
| `production_branch` | no | `master` | Production branch name, used only for the staging/production messages below. |
| `staging_branch` | no | `staging` | Staging branch name, used only for the staging/production messages below. |
| `failure_message_same_stage_and_prod` | no | — | Failure message used when staging is at the **same** commit as production. |
| `failure_message_diff_stage_and_prod` | no | — | Failure message used when staging **differs** from production. |
| `pull_request_number` | no | — | Explicit PR number, for events other than `issue_comment`/`pull_request`. |

\* Either provide `github_token` or have `GITHUB_TOKEN` in the environment.

## Outputs

| Name | Description |
| --- | --- |
| `merged` | `true` if the base branch was fast-forwarded (or already up to date), else `false`. |
| `base` | The base branch (fast-forward target). |
| `head` | The pull request head branch. |
| `sha` | The commit SHA the base points to after the run. |
| `status` | Comparison result: `ahead` \| `behind` \| `identical` \| `diverged` \| `blocked` \| `error`. |

## Permissions & notes

- The `GITHUB_TOKEN` needs `contents: write` to move the branch ref and
  `pull-requests: write` to comment. Add `statuses: write` only if you set
  `update_status: true`.
- Branch protection on the base branch can still block the ref update; the
  action will report the failure.
- Pull requests from forks are supported as long as the head commit is
  reachable in the base repository (GitHub keeps PR head commits available).

## Development

No build step. The action is a single `index.js` using Node 20's global
`fetch`. Run the tests with:

```sh
npm test       # spins up a mock GitHub API and runs the action against it
npm run check  # syntax check
```

## License

MIT — see [LICENSE](LICENSE).
