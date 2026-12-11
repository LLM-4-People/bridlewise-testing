---
id: GH-IDENTITY
date: 2026-11-13
by: coordinator
group: github
status: in-force
implementation: partial
route: P3.2
acted_in: [engine/scripts/verification/sign-off.ts, engine/test/verification/sign-off.test.ts]
---
# Native attribution and verified project publication

The standing user rule to preserve configured Git author and committer
supersedes this decision's former forced-project identity rule for native
commits. Custody and attribution are separate facts. This clarification
preserves main's existing verified GitHub-publication contract and the ordinary
committer DCO; it does not admit human web-editor commits.

## Native attribution and custody

- **Git resolves the roles.** Native commits preserve the configured author
  and committer independently, including when they differ, use a project's
  domain or belong to an agent's workspace. The actual committer supplies
  `Signed-off-by` through `git commit -s` (a merge: `git merge --signoff`).
  A sign-off naming only a different author does not satisfy this requirement.
- **Custody supplies no identity.** The `agentCheckoutKey` marker and
  `agentAccounts` classification record who owns a checkout or pull request.
  They neither replace a configured role nor excuse its DCO. Workspace and
  candidate writers must capture the effective roles before creating effects,
  preserve their exact native values, and refuse an unresolved role rather
  than invent one. Their integration remains part of the partial workstream.
- **Contributors retain their attribution.** Native commits keep the
  contributor's authored identity trailers and message. No project or Codex
  co-author is injected to substitute for configured native attribution.
- **Identity trailers are parsed by key.** Any case of a `-by` trailer that
  carries an address must be exactly `Name <address>`; unreadable identity
  trailers are refused rather than dropped. Other trailer keys retain their
  own grammar. Git's trailer reader, not a match over a body paragraph,
  determines whether a sign-off is a trailer. A line containing only `---`
  can precede a dependency record in a commit body. The reader checks the
  final trailer block after that record and compares both the signer's name
  and address with the required identity.
- **One canonical comparison.** The judge NFKC-normalises comparison text,
  removes default-ignorable code points and reads ideographic full stops as
  `.`. Its bounded address grammar supports Unicode labels. These comparison
  rules do not rewrite Git's recorded identity bytes.

## Verified project publication

- **A commit GitHub creates and signs.** A commit made through GitHub's API so
  that GitHub signs it (an App-published branch, such as the IssueOps record)
  always has the committer `GitHub <noreply@github.com>`, who signs nothing
  off. Its author's sign-off is accepted instead, exactly when both hold:
  - the committer is GitHub's web-flow identity
    (`ROOT_POLICY.workflow.commitIdentity.webFlowCommitter`);
  - GitHub's own verification, read from its API (`signature.isValid` and
    `wasSignedByGitHub`), reports the signature valid and made by GitHub.

  The author must be the project's agent identity. The committer field alone
  is a claim anyone can write, so a commit that only claims GitHub as its
  committer, or whose verification is false, still needs its committer's
  sign-off and is refused. Every other commit keeps requiring the committer's
  sign-off. The `Commit records` check asks GitHub, with its read-only token,
  only about commits whose committer is GitHub.

For a verified publication, every identity trailer and every address in the
whole recorded message must retain project attribution. Name-only identity
trailers are refused too. This requirement covers subject, body, trailers
and comments retained under verbatim cleanup; Git's actual verbose-commit
diff is cut because Git does not record it. Native commits keep their own
contributor attribution and actual committer DCO.

## One judge and its evidence

`engine/scripts/verification/sign-off.ts` judges both the `commit-msg` hook
and the `Commit records` workflow. Refusals name the role and trailer key;
personal identities appear only as tokens keyed by a random, never-printed
per-process key. No person's name, mailbox or domain is echoed into public
failure output.

The tests resolve real per-role Git configuration, preserve the custody
marker, create actual native commits, and exercise both the pending-hook
and range-reader questions. Missing, author-only and body-paragraph DCO
remain refusals. Publication tests retain main's existing signature-verdict, foreign-identity
and whole-message privacy controls, simulating only GitHub's answer where an
actual GitHub signature is unavailable locally.

In a merge group, the judge first verifies the remote holds the group's
head at a GitHub queue-namespace ref. Only its first-parent merges are
unjudged; each must actually be a merge, and the contributed commits remain
judged.

## Landing boundary still incomplete

The current pre-door Forge phase does not make `Commit records` a required
trusted check or mechanically require an independent approval. The standing
user rule still requires independent verification before every merge.
A `pull_request` run uses the branch's copy of its workflow; a required
context name alone cannot establish that main's unchanged judge produced it.
The lasting boundary remains the door App and the separately admitted Forge
phase transition (P3.2/P3.7), with main's code posting the exact-tree verdict
out of band and the ruleset binding that verdict to its App. This component
is not proof that the unavoidable self-evolution gate or full landing path
is complete.
