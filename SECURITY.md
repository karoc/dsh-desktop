# Security and public-repository policy

This repository is **public**. Treat every commit, issue, PR, comment, release note,
source archive, and CI log as visible to everyone on the internet.

## Never commit or publish

- Local absolute paths, including user/home directories, drive roots, and machine-specific worktrees.
- Usernames, hostnames, machine names, production PIDs, systemd unit names, or operator-only commands.
- Private email addresses that are not designated as the project's public contact. A deliberately public project contact email may appear in project metadata and documentation.
- Internal boards, notes, plans, audits, handoffs, and agent working records (for example, `KANBAN.json`, `.agents/`, `.dsh/`, and internal `docs/` trees).
- Access tokens, cookies, passwords, private keys, OAuth codes, or any value that authenticates a request.
- Customer data, session transcripts, prompts, model responses, screenshots, logs, or dumps.
- Internal URLs, private endpoints, credentials-bearing query strings, or internal service names.
- Anything copied from a private archive, incident report, or operator runbook.

Use generic placeholders instead: `/home/user`, `C:\\Users\\alice`, `D:\\workspace\\sample`, `example.invalid`, or synthetic fixture values.

## Required checks before every commit

1. `npm run test:public-repo` — fails on tracked internal paths, personal paths, and private operator names.
2. `npm test` — full gate, including bundled-resource personal-path scan.
3. `git status --ignored` — confirm local records are ignored, not just invisible.
4. Review the staged diff; never use `git add -f` for an ignored internal file.
5. For dependency/package changes: inspect the published tarball, not only the source tree.
6. Use the project's public contact or a noreply alias for git/npm metadata; never expose a private mailbox that is not intended as the project contact.

CI runs the same checks. A green build does not make a leak acceptable.

## If something leaked

1. Rotate any exposed credential immediately; deleting the file does not revoke it.
2. Treat the repository as compromised: stop publishing and make the exposure boundary explicit.
3. Deleting a file from the current branch is not enough. Git history, PR refs, comments,
   Actions logs, source archives, and caches may retain it.
4. Purge or recreate the public surface, verify anonymous access, then resume publishing.

Internal material belongs outside this repository, not in an ignored file that a future
`git add -f` can publish.
