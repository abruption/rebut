# Local macOS verification

Run the macOS suite on the repository owner's ARM64 Mac. The required `verify` check reads the owner's latest `rebut/macos-arm64-local` commit status. A missing result, a failed or pending status, and a result for another commit fail the check. Linux and Windows still run through GitHub Actions.

## Choose the execution environment

Use a disposable ARM64 macOS VM for candidates with external contributions, code or dependencies that the owner has not already trusted to run with their OS privileges, or uncertain provenance. Give the guest an empty home directory, access to the public source and npm registry, and no host folders, host accounts, authentication agents, GitHub credentials, or other secrets. Run both worktrees inside the guest. Preserve only sanitized test evidence and shut down and destroy the guest before using the authenticated GitHub session on the host to report the result. Detached worktrees keep build outputs separate. Repository-defined npm commands execute candidate code even with install lifecycle scripts disabled, so worktrees alone provide no security isolation.

Run directly on the Mac only when the owner already trusts the entire candidate and its dependencies for host execution. Verify the candidate's exact SHA and its inputs against that trusted source before running it.

## Test the CI commit

1. Open the candidate Actions run and find **Local macOS verification commit** in the `verify` log. Use that full SHA. For a pull request it is the test merge commit, and for a push it is the pushed commit.
2. Fetch that commit and use two fresh, detached worktrees outside any active checkout. Confirm `git rev-parse HEAD` in each worktree equals the SHA from the log. Use one worktree for Node 24 and the other for Node 26.
3. With the corresponding Node installation selected in each worktree, run the sequence below. Set `expected_node_major` to `24` in the first worktree and to `26` in the second. Keep the command output and exit results with the commit SHA, architecture, and Node versions.

   ```bash
   set -euo pipefail
   git rev-parse HEAD
   uname -m
   test "$(uname -m)" = arm64
   node --version
   test "$(node -p 'process.versions.node.split(".")[0]')" = "$expected_node_major"
   npm ci --ignore-scripts --no-audit --no-fund
   npm run typecheck
   npm run build
   npm test
   npm run test:package
   ```

## Report the result

After both suites pass, use the repository owner's authenticated GitHub session to report the result for the same SHA. Optionally add `-f target_url=...` with a link to an approved verification record. Keep raw local logs private unless they have been reviewed for publication.

```bash
gh api --method POST "repos/abruption/rebut/statuses/$candidate_sha" \
  -f context=rebut/macos-arm64-local \
  -f state=success \
  -f description='ARM64 Mac: Node 24 and 26 suites passed'
gh run rerun "$candidate_run_id" --repo abruption/rebut --failed
```

If either suite fails or is interrupted, record `failure` or `error` instead of `success`. A later status from the owner supersedes an earlier one. When the CI commit changes, run both suites again for the new SHA.

## Rollback

Revert the workflow change through a pull request to restore the hosted macOS job as a dependency of `verify`. A new run of the restored workflow will collect a hosted macOS result for its candidate commit.
