/**
 * THE DCO AT ITS TWO DOORS (scripts/verification/sign-off.ts): the commit-msg
 * question over a raw message, and CI's question over a range of commits.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { commitRecordProblems, committerIdentity, isAgentAccount, isAgentCheckout, messageSignOffProblem, signedByGitHubCommits, unsignedCommits } from "../../scripts/verification/sign-off.ts";
import { messageTrailers } from "../../scripts/verification/commit-trailers.ts";
import { ROOT_POLICY } from "../../src/kernel/root-policy.ts";
import { createTempDir } from "../support/temp-dir.ts";
import { TEST_GIT_IDENTITY, testGitIdentityEnvironment } from "../support/test-git-identity.ts";

/** The agent-checkout marker key, from its one source (the root policy). */
const AGENT_CHECKOUT_KEY = ROOT_POLICY.workflow.commitIdentity.agentCheckoutKey;

const SIGNED = `Signed-off-by: ${TEST_GIT_IDENTITY.name} <${TEST_GIT_IDENTITY.email}>`;
const PROJECT_ATTRIBUTION = `Signed-off-by: ${ROOT_POLICY.workflow.commitIdentity.agent.name} <${ROOT_POLICY.workflow.commitIdentity.agent.email}>\nCo-authored-by: ${ROOT_POLICY.workflow.commitIdentity.agent.name} <${ROOT_POLICY.workflow.commitIdentity.agent.email}>`;

type Who = Readonly<{ name: string; email: string }>;
/** The commit-msg question with explicit idents (the hook reads them from git). */
function judge(root: string, message: string, committer: Who, author: Who = committer, agentCheckout = false): string | null {
  return messageSignOffProblem(root, message, { author, committer }, agentCheckout);
}

function repository(): Readonly<{ root: string; git: (args: readonly string[], environment?: Readonly<Record<string, string>>) => string }> {
  const root = createTempDir("sign-off-");
  const git = (args: readonly string[], environment: Readonly<Record<string, string>> = {}): string =>
    execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], {
      cwd: root, encoding: "utf8", env: { ...process.env, ...testGitIdentityEnvironment(), ...environment },
    });
  git(["init", "-q", "-b", "main"]);
  return { root, git };
}

function commit(git: (args: readonly string[]) => string, root: string, file: string, message: string): string {
  writeFileSync(join(root, file), `${file}\n`);
  git(["add", "--", file]);
  git(["commit", "-q", "-m", message]);
  return git(["rev-parse", "HEAD"]).trim();
}

/** Real Git trailer parsing with main's existing verified project-author publication shape. */
function projectPublication(root: string, message: string) {
  return {
    author: ROOT_POLICY.workflow.commitIdentity.agent,
    committer: ROOT_POLICY.workflow.commitIdentity.webFlowCommitter,
    trailers: messageTrailers(root, message), message, signedByGitHub: true,
  };
}

/** Real Git resolves each configured role; custody remains an independent local mark. */
function configuredNativeRepository(author: Who, committer: Who): Readonly<{ root: string; git: (args: readonly string[]) => string }> {
  const { root } = repository();
  assert.ok(lstatSync(join(root, ".git")).isDirectory(), "hook controls belong only to this isolated fixture");
  const environment = { ...process.env };
  for (const key of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "EMAIL"]) delete environment[key];
  const git = (args: readonly string[]): string => execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: root, encoding: "utf8", env: environment });
  git(["config", "user.useConfigOnly", "true"]);
  for (const [role, identity] of [["author", author], ["committer", committer]] as const) {
    git(["config", `${role}.name`, identity.name]);
    git(["config", `${role}.email`, identity.email]);
  }
  git(["config", AGENT_CHECKOUT_KEY, "true"]);
  return { root, git };
}

function assertNativeConfiguredAttribution(author: Who, committer: Who): void {
  const { root, git } = configuredNativeRepository(author, committer);
  const signed = `fix: configured attribution\n\nSigned-off-by: ${committer.name} <${committer.email}>\n`;
  const base = commit(git, root, "base.txt", signed);
  const head = commit(git, root, "native.txt", signed);
  assert.equal(isAgentCheckout(root), true, "the custody mark remains present");
  assert.deepEqual(git(["log", "-1", "--format=%an%x00%ae%x00%cn%x00%ce"]).replace(/\r?\n$/u, "").split("\0"), [author.name, author.email, committer.name, committer.email], "only the output protocol newline is removed; identity bytes are preserved");
  assert.equal(messageSignOffProblem(root, signed), null, "the pending hook reads Git's configured roles, without a supplied identity");
  assert.deepEqual(unsignedCommits(root, `${base}..${head}`, { agentPullRequest: true }), [], "the range door preserves the same actual roles even in agent custody");
  assert.equal(git(["config", "--get", "author.name"]).replace(/\r?\n$/u, ""), author.name);
  assert.equal(git(["config", "--get", "committer.name"]).replace(/\r?\n$/u, ""), committer.name);
}

test("native configured attribution: custody preserves actual author and committer DCO at both doors", () => {
  assertNativeConfiguredAttribution({ name: "Configured Author", email: "author@example.invalid" }, { name: "Configured Integrator", email: "integrator@example.invalid" });
});

test("native configured attribution: Git display names can contain @", () => {
  assertNativeConfiguredAttribution({ name: "Configured@Author", email: "author@example.invalid" }, { name: "Configured@Integrator", email: "integrator@example.invalid" });
});

test("native configured attribution: Git display names preserve edge Unicode whitespace", () => {
  assertNativeConfiguredAttribution({ name: "\u3000Configured Author\u00a0", email: "author@example.invalid" }, { name: "\u3000Configured Integrator\u00a0", email: "integrator@example.invalid" });
});

test("native configured attribution: mixed project and configured roles do not substitute either identity", () => {
  const personal = { name: "Configured Contributor", email: "contributor@example.invalid" };
  const project = ROOT_POLICY.workflow.commitIdentity.agent;
  const sameDomain = { name: "Configured Project Contributor", email: `contributor@${project.email.split("@")[1]!}` };
  for (const [author, committer] of [[personal, project], [project, personal], [sameDomain, personal]] as const) {
    assertNativeConfiguredAttribution(author, committer);
  }
});

test("native configured attribution: custody never excuses missing, author-only or body-paragraph committer DCO", () => {
  const author = { name: "Configured Author", email: "author@example.invalid" };
  const committer = { name: "Configured Integrator", email: "integrator@example.invalid" };
  const { root, git } = configuredNativeRepository(author, committer);
  const good = `fix: valid base\n\nSigned-off-by: ${committer.name} <${committer.email}>\n`;
  const base = commit(git, root, "base.txt", good);
  for (const [index, message] of [
    "fix: no DCO\n",
    `fix: author's DCO only\n\nSigned-off-by: ${author.name} <${author.email}>\n`,
    `fix: a body line\n\nSigned-off-by: ${committer.name} <${committer.email}>\n\nThis closing paragraph makes that line prose.\n`,
  ].entries()) {
    const head = commit(git, root, `bad-${index}.txt`, message);
    assert.match(messageSignOffProblem(root, message) ?? "", /has no "Signed-off-by" trailer naming its committer/u);
    const refusals = unsignedCommits(root, `${base}..${head}`, { agentPullRequest: true });
    assert.ok(refusals.some((line) => line.startsWith(head.slice(0, 12)) && line.includes('has no "Signed-off-by" trailer naming its committer')));
    assert.doesNotMatch(refusals.join("\n"), /Configured Author|Configured Integrator|author@example|integrator@example/u, "a failed DCO never publishes configured identities");
  }
});

test("a commit message divider preserves the final sign-off at both doors and does not attest an alternate address", () => {
  const signer = { name: "Update Bot", email: "native@example.invalid" };
  const { root, git } = configuredNativeRepository(signer, signer);
  const body = "build: update the dependency\n\n---\nupdated-dependencies:\n- dependency-name: example\n...\n\n";
  const signed = `Signed-off-by: ${signer.name} <${signer.email}>`;
  const baseline = commit(git, root, "base.txt", `base\n\n${signed}`);
  const valid = `${body}${signed}\n`;
  const validHead = commit(git, root, "valid.txt", valid);

  assert.equal(messageSignOffProblem(root, valid), null);
  assert.deepEqual(unsignedCommits(root, `${baseline}..${validHead}`, { agentPullRequest: true }), []);

  const alternate = `${body}Signed-off-by: ${signer.name} <alternate@example.invalid>\n`;
  const alternateHead = commit(git, root, "alternate.txt", alternate);
  const refusals = unsignedCommits(root, `${validHead}..${alternateHead}`, { agentPullRequest: true });
  assert.equal(refusals.length, 1);
  for (const refusal of [messageSignOffProblem(root, alternate) ?? "", refusals[0]!]) {
    assert.match(refusal, /has no "Signed-off-by" trailer naming its committer/u);
    assert.match(refusal, /it carries <redacted/u);
    assert.doesNotMatch(refusal, /alternate@example|native@example|Update Bot/u);
  }

  const bodyOnly = `${valid}\nA final paragraph follows the sign-off.\n`;
  const bodyOnlyHead = commit(git, root, "body.txt", bodyOnly);
  assert.match(messageSignOffProblem(root, bodyOnly) ?? "", /it carries none/u);
  assert.match(unsignedCommits(root, `${alternateHead}..${bodyOnlyHead}`).join("\n"), /it carries none/u);
});

test("commit-msg: a message signed off by the committer passes; none, another's or a body line is refused", () => {
  const { root } = repository();
  const committer = TEST_GIT_IDENTITY;
  assert.equal(judge(root, `feat: a change\n\n${SIGNED}\n`, committer), null);
  assert.equal(judge(root, `feat: a change\n\nSigned-off-by: ${committer.name} <${committer.email.toUpperCase()}>\n`, committer), null, "an address compares without case");
  assert.match(judge(root, "feat: a change\n", committer) ?? "", /carries none/u);
  const other = judge(root, "feat: a change\n\nSigned-off-by: Someone Else <else@example.invalid>\n", committer) ?? "";
  assert.match(other, /it carries <redacted [0-9a-f]{12}>/u);
  assert.doesNotMatch(other, /Someone Else|else@/u, "a refusal never echoes a person");
  // A `Signed-off-by:` paragraph in the body, followed by more prose, is no trailer (git's own parse).
  assert.notEqual(judge(root, `feat: a change\n\n${SIGNED}\n\nAnd a closing paragraph of prose.\n`, committer), null);
  // Merges included: a merge message is a message like any other.
  assert.match(judge(root, "Merge branch 'topic'\n", committer) ?? "", /git merge --signoff/u);
});

test("commit-msg: the committer is the one git will record here", () => {
  const { root } = repository();
  process.env.GIT_COMMITTER_NAME = TEST_GIT_IDENTITY.name;
  process.env.GIT_COMMITTER_EMAIL = TEST_GIT_IDENTITY.email;
  try {
    assert.deepEqual(committerIdentity(root), TEST_GIT_IDENTITY);
  } finally {
    delete process.env.GIT_COMMITTER_NAME;
    delete process.env.GIT_COMMITTER_EMAIL;
  }
});

test("CI: every commit of a range carries its own committer's sign-off; no committer name exempts a merge", () => {
  const { root, git } = repository();
  const base = commit(git, root, "base.txt", `base\n\n${SIGNED}`);
  commit(git, root, "signed.txt", `signed\n\n${SIGNED}`);
  assert.deepEqual(unsignedCommits(root, `${base}..HEAD`), [], "a signed range passes (liveness)");

  const unsigned = commit(git, root, "unsigned.txt", "unsigned");
  git(["checkout", "-q", "-b", "topic", base]);
  commit(git, root, "topic.txt", `topic\n\n${SIGNED}`);
  git(["checkout", "-q", "main"]);
  git(["merge", "-q", "--no-ff", "--no-edit", "topic"]);
  const merge = git(["rev-parse", "HEAD"]).trim();
  assert.deepEqual(
    unsignedCommits(root, `${base}..HEAD`).map((line) => line.slice(0, 12)).toSorted(),
    [merge.slice(0, 12), unsigned.slice(0, 12)].toSorted(),
    "an unsigned commit and an unsigned merge are both named",
  );

  // NO NAME IS AN EXEMPTION: a merge whose committer SAYS it is GitHub is judged like any other.
  git(["reset", "-q", "--hard", "HEAD~1"]);
  git(["merge", "-q", "--no-ff", "--no-edit", "topic"], { GIT_COMMITTER_NAME: "GitHub", GIT_COMMITTER_EMAIL: "noreply@github.com" });
  const forged = git(["rev-parse", "HEAD"]).trim();
  assert.deepEqual(
    unsignedCommits(root, `${base}..HEAD`).map((line) => line.slice(0, 12)).toSorted(),
    [forged.slice(0, 12), unsigned.slice(0, 12)].toSorted(),
    "a merge claiming GitHub as its committer is not exempt",
  );
});

test("CI: a merge group is VERIFIED (its ref in GitHub's queue namespace, held at the head); only then do the queue's first-parent merges go unjudged", () => {
  const { root, git } = repository();
  const base = commit(git, root, "base.txt", `base\n\n${SIGNED}`);
  git(["checkout", "-q", "-b", "pr", base]);
  const unsigned = commit(git, root, "pr.txt", "a pull request's commit without a sign-off");
  git(["checkout", "-q", "main"]);
  // The queue's merge: unsigned, as GitHub makes it, on its own queue ref of the remote.
  git(["merge", "-q", "--no-ff", "--no-edit", "pr"], { GIT_COMMITTER_NAME: "GitHub", GIT_COMMITTER_EMAIL: "noreply@github.com" });
  const head = git(["rev-parse", "HEAD"]).trim();
  const remote = createTempDir("sign-off-remote-");
  execFileSync("git", ["init", "-q", "--bare", remote]);
  const queueRef = "refs/heads/gh-readonly-queue/main/pr-1-0000000000000000000000000000000000000000";
  git(["push", "-q", remote, `HEAD:${queueRef}`]);
  assert.deepEqual(unsignedCommits(root, `${base}..HEAD`, { mergeGroup: { ref: queueRef, remote } }).map((line) => line.slice(0, 12)), [unsigned.slice(0, 12)],
    "the queue's merge is not judged; the commit it brings in is");
  // Not the queue's namespace, or not held at the head: nothing is taken for the queue's.
  git(["push", "-q", remote, "HEAD:refs/heads/elsewhere"]);
  assert.match(unsignedCommits(root, `${base}..HEAD`, { mergeGroup: { ref: "refs/heads/elsewhere", remote } }).join("\n"), /not in GitHub's queue namespace/u);
  git(["push", "-q", "--force", remote, `${base}:${queueRef}`]);
  assert.match(unsignedCommits(root, `${base}..HEAD`, { mergeGroup: { ref: queueRef, remote } }).join("\n"), new RegExp(`does not hold the merge group's ref ${queueRef} at ${head.slice(0, 12)}`, "u"));
  // A plain commit on the chain is not the queue's.
  git(["push", "-q", "--force", remote, `HEAD:${queueRef}`]);
  const plain = commit(git, root, "plain.txt", "pushed onto the chain");
  git(["push", "-q", "--force", remote, `HEAD:${queueRef}`]);
  const refused = unsignedCommits(root, `${base}..HEAD`, { mergeGroup: { ref: queueRef, remote } });
  assert.ok(refused.some((line) => line.startsWith(`${plain.slice(0, 12)} is on the merge group's first-parent chain but is not a merge`)), refused.join("\n"));
});

test("a GitHub-signed web-flow commit carries its AUTHOR's sign-off — only when GitHub's own verification says GitHub signed it", () => {
  const agent = ROOT_POLICY.workflow.commitIdentity.agent;
  const github = ROOT_POLICY.workflow.commitIdentity.webFlowCommitter;
  const signedOffByAuthor = `${"Signed-off-by"}: ${agent.name} <${agent.email}>`;
  const record = { author: agent, committer: github, trailers: [{ key: "Signed-off-by", value: `${agent.name} <${agent.email}>` }], message: `publish\n\n${signedOffByAuthor}\n` };
  assert.deepEqual(commitRecordProblems({ ...record, signedByGitHub: true }), [], "an App-published, GitHub-verified commit with its author's sign-off passes");
  for (const [why, recorded] of [
    ["GitHub's verification is false", { ...record, signedByGitHub: false }],
    ["an unsigned commit that only claims GitHub as its committer", record],
  ] as const) {
    const problems = commitRecordProblems(recorded);
    assert.ok(problems.some((problem) => problem.includes("has no \"Signed-off-by\" trailer naming its committer")), `${why}: ${problems.join("; ")}`);
  }
  // GitHub's verdict without GitHub as the committer changes nothing: the committer's sign-off is still the DCO.
  const otherCommitter = { name: "Robin Example", email: "robin@example.invalid" };
  assert.ok(commitRecordProblems({ ...record, committer: otherCommitter, signedByGitHub: true }).some((problem) => problem.includes("has no \"Signed-off-by\" trailer naming its committer")), "a signed commit committed by someone else needs that committer's sign-off");
  // The author must still be the project's agent identity: GitHub's door does not launder a person's commit.
  const person = { name: "Pat Example", email: "pat@example.invalid" };
  const byPerson = { ...record, author: person, trailers: [{ key: "Signed-off-by", value: `${person.name} <${person.email}>` }], message: "edit\n", signedByGitHub: true };
  assert.ok(commitRecordProblems(byPerson).some((problem) => problem.includes("GitHub-signed web-flow commit and its author is")), "a person's web-flow commit is refused");
});

test("the range reader asks GitHub only about web-flow commits, and takes as signed only those GitHub says it signed", async () => {
  const { root, git } = repository();
  const base = commit(git, root, "base.txt", `base\n\n${SIGNED}`);
  const github = ROOT_POLICY.workflow.commitIdentity.webFlowCommitter;
  const asGitHub = { GIT_COMMITTER_NAME: github.name, GIT_COMMITTER_EMAIL: github.email };
  writeFileSync(join(root, "a.txt"), "a\n");
  git(["add", "--", "a.txt"]);
  git(["commit", "-q", "-m", "signed by GitHub"], asGitHub);
  const verified = git(["rev-parse", "HEAD"]).trim();
  writeFileSync(join(root, "b.txt"), "b\n");
  git(["add", "--", "b.txt"]);
  git(["commit", "-q", "-m", "claims GitHub"], asGitHub);
  const forged = git(["rev-parse", "HEAD"]).trim();
  commit(git, root, "c.txt", `ordinary\n\n${SIGNED}`);
  const asked: string[] = [];
  const signed = await signedByGitHubCommits(root, `${base}..HEAD`, async (sha) => {
    asked.push(sha);
    return sha === verified;
  });
  assert.deepEqual(asked.toSorted(), [verified, forged].toSorted(), "only commits whose committer is GitHub's web-flow identity are asked about");
  assert.deepEqual([...signed], [verified]);
});

test("identity trailers are judged by KEY (any -by key, any case): one carrying an address is exactly Name <address>; other keys keep their own grammar", () => {
  const { root } = repository();
  const committer = TEST_GIT_IDENTITY;
  // The review's plants: each was ACCEPTED when unreadable trailers were dropped.
  for (const trailer of ["Signed-off-by: person@example.invalid", "Signed-off-by: <person@example.invalid>", `Signed-off-by: ${committer.name} <${committer.email}> person@example.invalid`, "Reviewed-BY: person@example.invalid"]) {
    const refusal = judge(root, `feat: a change\n\n${SIGNED}\n${trailer}\n`, committer) ?? "";
    assert.match(refusal, /carries an address but is not exactly one "Name <address>"/u, `${trailer} was accepted`);
    assert.doesNotMatch(refusal, /person@/u, "a refusal never echoes the address");
  }
  // No address, no mailbox: a human's Reported-by passes; so do the binding Flake-cause trailer and a Link with an @.
  for (const trailer of ["Reported-by: Bob Smith", "Reported-by: @octocat", "Flake-cause: engine/test/x.test.ts::a case => engine/src/x.ts @ 0123456789abcdef0123456789abcdef01234567", "Link: https://example.com/@someone/a-post"]) {
    assert.equal(judge(root, `feat: a change\n\n${SIGNED}\n${trailer}\n`, committer), null, `${trailer} was refused`);
  }
  // Any case of a sign-off key is a sign-off (and is judged as one).
  assert.equal(judge(root, `feat: a change\n\nsigned-off-by: ${committer.name} <${committer.email}>\n`, committer), null);
});

test("verified App publication: every -by key and NFKC-normalised message address keeps project attribution without echoing a person", () => {
  const { root } = repository();
  const agent = PROJECT_ATTRIBUTION;
  const person = `${PERSONAL.name} <${PERSONAL.email}>`;
  const plants: ReadonlyArray<readonly [string, string, RegExp]> = [
    ["a lower-case sign-off", `feat: a change\n\n${agent}\nsigned-off-by: ${person}\n`, /signed-off-by trailer is <redacted [0-9a-f]{12}>/u],
    ["Signed-Off-By", `feat: a change\n\n${agent}\nSigned-Off-By: ${person}\n`, /Signed-Off-By trailer is <redacted [0-9a-f]{12}>/u],
    ["Reviewed-BY", `feat: a change\n\n${agent}\nReviewed-BY: ${person}\n`, /Reviewed-BY trailer is <redacted [0-9a-f]{12}>/u],
    ["Co-authored-by", `feat: a change\n\n${agent}\nCo-authored-by: ${person}\n`, /Co-authored-by trailer is <redacted [0-9a-f]{12}>/u],
    ["a Cc with an address", `feat: a change\n\n${agent}\nCc: ${person}\n`, /message names <redacted [0-9a-f]{12}>/u],
    ["a fullwidth ＠", `feat: a change\n\nreach me at person＠example.invalid\n\n${agent}\n`, /message names <redacted [0-9a-f]{12}>/u],
    ["a body-paragraph sign-off", `feat: a change\n\nSigned-off-by: ${person}\n\nmore prose\n\n${agent}\n`, /message names <redacted [0-9a-f]{12}>/u],
    ["\"Signed off by:\" with spaces", `feat: a change\n\nSigned off by: ${person}\n\n${agent}\n`, /message names <redacted [0-9a-f]{12}>/u],
    ["a bare address in the subject", `feat: thanks ${PERSONAL.email}\n\n${agent}\n`, /message names <redacted [0-9a-f]{12}>/u],
    ["a zero-width space beside the @", `feat: a change\n\nreach person\u200b@\u200bexample.invalid\n\n${agent}\n`, /message names <redacted [0-9a-f]{12}>/u],
    ["a soft hyphen beside the @", `feat: a change\n\nreach person\u00ad@example.invalid\n\n${agent}\n`, /message names <redacted [0-9a-f]{12}>/u],
    ["an ideographic full stop", `feat: a change\n\nreach person@example\u3002invalid\n\n${agent}\n`, /message names <redacted [0-9a-f]{12}>/u],
    ["an IDN domain", `feat: a change\n\nreach person@bücher.example\n\n${agent}\n`, /message names <redacted [0-9a-f]{12}>/u],
    ["a name-only Signed-off-by", `feat: a change\n\n${agent}\nSigned-off-by: Mia Keller\n`, /"Signed-off-by" trailer names someone other than the project's agent identity/u],
    ["a name-only Co-authored-by", `feat: a change\n\n${agent}\nCo-authored-by: Mia Keller\n`, /"Co-authored-by" trailer names someone other than the project's agent identity/u],
    ["an address in a comment line, kept by --cleanup=verbatim", `feat: a change\n\n${agent}\n# ------------------------ >8 ------------------------\n# person@example.invalid\n`, /message names <redacted [0-9a-f]{12}>/u],
  ];
  for (const [name, message, expected] of plants) {
    const refusal = commitRecordProblems(projectPublication(root, message)).join("; ");
    assert.match(refusal, expected, `${name} was accepted`);
    assert.doesNotMatch(refusal, /A Person|person|example\.invalid|mia|keller|bücher/iu, `${name}: a refusal never echoes the person, their mailbox or their domain`);
  }
  assert.deepEqual(commitRecordProblems(projectPublication(root, `feat: a change\n\n${agent}\n`)), [], "a valid verified publication passes (liveness)");
});

test("verified App publication: foreign lower-case signoff and co-author attribution are refused; native co-authors are retained", () => {
  const { root } = repository();
  const agent = PROJECT_ATTRIBUTION;
  assert.match(commitRecordProblems(projectPublication(root, `feat: a change\n\n${agent}\nsigned-off-by: ${PERSONAL.name} <${PERSONAL.email}>\n`)).join("; "), /signed-off-by trailer is <redacted [0-9a-f]{12}>/u);
  assert.match(commitRecordProblems(projectPublication(root, `feat: a change\n\n${agent}\nCo-authored-by: ${PERSONAL.name} <${PERSONAL.email}>\n`)).join("; "), /Co-authored-by trailer is <redacted [0-9a-f]{12}>/u);
  // On a native commit, a co-author is the contributor's to name.
  assert.equal(judge(root, `feat: a change\n\n${SIGNED}\nCo-authored-by: ${PERSONAL.name} <${PERSONAL.email}>\n`, TEST_GIT_IDENTITY), null);
});

test("redaction: a refusal prints only this run's keyed token of an address — the same address the same token, another address another, never its domain", () => {
  const { root } = repository();
  const agent = PROJECT_ATTRIBUTION;
  const tokens = (text: string): readonly string[] => [...text.matchAll(/<redacted ([0-9a-f]{12})>/gu)].map((match) => match[1]!);
  const twice = commitRecordProblems(projectPublication(root, `feat: a\n\nperson@vanity-name.example and person@vanity-name.example\n\n${agent}\n`)).join("; ");
  const other = commitRecordProblems(projectPublication(root, `feat: a\n\nsomeone@vanity-name.example\n\n${agent}\n`)).join("; ");
  const first = commitRecordProblems(projectPublication(root, `feat: a\n\nperson@vanity-name.example\n\n${agent}\n`)).join("; ");
  assert.equal(tokens(twice).length, 1, "one address, one refusal");
  assert.deepEqual(tokens(first), tokens(twice), "the same address, the same token within a run");
  assert.notDeepEqual(tokens(other), tokens(first), "another address, another token");
  assert.doesNotMatch(`${twice}${other}`, /vanity|person|someone/u, "nothing of the address, its mailbox or its domain");
});

test("the verified publication range reader reads each message whole: separators neither hide the rest nor leak into the log", async () => {
  const { root, git } = repository();
  const message = `feat: a change\n\nhidden\x1f person@example.invalid then perso\x1en@example.invalid\n\n${PROJECT_ATTRIBUTION}\n`;
  const publication = projectPublication(root, message);
  const publicationEnvironment = { GIT_AUTHOR_NAME: publication.author.name, GIT_AUTHOR_EMAIL: publication.author.email, GIT_COMMITTER_NAME: publication.committer.name, GIT_COMMITTER_EMAIL: publication.committer.email };
  const base = commit(git, root, "base.txt", `base\n\n${SIGNED}`);
  writeFileSync(join(root, "agent.txt"), "agent\n");
  git(["add", "--", "agent.txt"]);
  // A \x1f before the address (it used to end the field and hide the rest), a \x1e inside it (it used to start a "record").
  git(["commit", "-q", "--cleanup=verbatim", "-m", message], publicationEnvironment);
  const signedByGitHub = await signedByGitHubCommits(root, `${base}..HEAD`, async () => true);
  const refused = unsignedCommits(root, `${base}..HEAD`, { agentPullRequest: true, signedByGitHub });
  assert.ok(refused.some((line) => /message names <redacted [0-9a-f]{12}>/u.test(line)), refused.join("\n"));
  assert.doesNotMatch(refused.join("\n"), /person|example\.invalid/u, "nothing of the address reaches the log");
  assert.ok(refused.every((line) => /^[0-9a-f]{12}: /u.test(line)), "every line names a real commit");
});

test("a human's byte-exact `git commit -s` passes at BOTH doors whatever their name's spelling: a ZWNJ, an NFD accent, fullwidth letters", () => {
  for (const name of ["Mehr\u200cdad Example", "Jose\u0301 Example", "\uff2a\uff4f\uff53\uff45 Example"]) {
    const { root, git } = repository();
    const person = { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: "human@example.invalid", GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: "human@example.invalid" };
    const base = commit(git, root, "base.txt", `base\n\n${SIGNED}`);
    writeFileSync(join(root, "human.txt"), "human\n");
    git(["add", "--", "human.txt"]);
    git(["commit", "-q", "-s", "-m", "a human's change"], person);
    assert.deepEqual(unsignedCommits(root, `${base}..HEAD`), [], `the range door refused ${JSON.stringify(name)}`);
    const identity = { name, email: "human@example.invalid" };
    assert.equal(judge(root, `a human's change\n\nSigned-off-by: ${name} <human@example.invalid>\n`, identity), null, `the hook refused ${JSON.stringify(name)}`);
  }
});

test("a hook run where git resolves no author refuses typed and clear (commit_identity_unreadable), never with git's raw failure", () => {
  const { root, git } = repository();
  git(["config", "user.useConfigOnly", "true"]);
  const saved = Object.fromEntries(["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "EMAIL", "HOME", "XDG_CONFIG_HOME"].map((key) => [key, process.env[key]]));
  for (const key of Object.keys(saved)) delete process.env[key];
  process.env["HOME"] = createTempDir("sign-off-no-identity-home-");
  process.env["XDG_CONFIG_HOME"] = process.env["HOME"];
  try {
    assert.throws(() => messageSignOffProblem(root, "a change\n"), (error: unknown) =>
      (error as { code?: unknown }).code === "commit_identity_unreadable" && /git names no (author|committer) here/u.test((error as Error).message));
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("the native hook cuts Git's actual verbose diff; a verified publication judges recorded text below a forged scissors line", () => {
  const { root } = repository();
  const agent = `Signed-off-by: ${AGENT.name} <${AGENT.email}>`;
  const verbose = `feat: a change\n\n${agent}\n# ------------------------ >8 ------------------------\n# Do not modify or remove the line above.\n# Everything below it will be ignored.\ndiff --git a/x b/x\n+contact person@example.invalid\n`;
  assert.equal(judge(root, verbose, AGENT), null, "the -v diff is cut by git: an address in it is never published");
  const forged = `feat: a change\n\n${PROJECT_ATTRIBUTION}\n# ------------------------ >8 ------------------------\n# person@example.invalid\n`;
  assert.match(commitRecordProblems(projectPublication(root, forged)).join("; "), /message names <redacted [0-9a-f]{12}>/u, "a comment below a bare scissors line is recorded under verbatim");
});

test("the redaction key is per run: two runs print different tokens for the same address", () => {
  const { root, git } = repository();
  const nativeEnvironment = { GIT_AUTHOR_NAME: PERSONAL.name, GIT_AUTHOR_EMAIL: PERSONAL.email, GIT_COMMITTER_NAME: PERSONAL.name, GIT_COMMITTER_EMAIL: PERSONAL.email };
  const base = commit(git, root, "base.txt", `base\n\n${SIGNED}`);
  writeFileSync(join(root, "agent.txt"), "agent\n");
  git(["add", "--", "agent.txt"]);
  git(["commit", "-q", "-m", `feat: a change\n\nSigned-off-by: ${AGENT.name} <${AGENT.email}>\n`], nativeEnvironment);
  const script = join(import.meta.dirname, "..", "..", "scripts", "verification", "sign-off.ts");
  const tokenOfRun = (): string => {
    const run = spawnSync(process.execPath, [script, "--range", `${base}..HEAD`], { cwd: root, encoding: "utf8" });
    const token = /<redacted ([0-9a-f]{12})>/u.exec(run.stderr)?.[1];
    assert.ok(token !== undefined, `the run printed no token: ${run.stderr}`);
    return token;
  };
  assert.notEqual(tokenOfRun(), tokenOfRun(), "a constant key would make a token a stable public handle of the address");
});

test("agent checkout: custody classification remains independent of the configured native identity", () => {
  const { root, git } = repository();
  assert.equal(isAgentCheckout(root), false, "a plain repository is no agent checkout");
  git(["config", AGENT_CHECKOUT_KEY, "true"]);
  assert.equal(isAgentCheckout(root), true);
  assert.equal(judge(root, signedBy(PERSONAL), PERSONAL, PERSONAL, true), null);
  const refusal = judge(root, "fix: no DCO\n", PERSONAL, PERSONAL, true) ?? "";
  assert.match(refusal, /custody-marked commit has no "Signed-off-by" trailer naming its committer/u);
  assert.ok(refusal.endsWith(`(${AGENT_CHECKOUT_KEY} records custody; sign off with Git's configured committer identity)`), refusal);
  assert.equal(judge(root, signedBy(AGENT), AGENT, AGENT, true), null);
});

// ---------------------------------------------------------------------------
// THE PROJECT PUBLICATION IDENTITY has one declared source. Native author,
// committer and contributor attribution remain Git's own recorded identities.
// ---------------------------------------------------------------------------

const AGENT = ROOT_POLICY.workflow.commitIdentity.agent;
const PERSONAL = { name: "A Person", email: "person@example.invalid" } as const;
const signedBy = (...identities: readonly { name: string; email: string }[]): string =>
  `feat: a change\n\n${identities.map((identity) => `Signed-off-by: ${identity.name} <${identity.email}>`).join("\n")}\n`;

test("agent identity: declared once — the root policy is its one source, and no other source spells it", () => {
  assert.deepEqual(AGENT, ROOT_POLICY.workflow.commitIdentity.agent);
  const engine = join(import.meta.dirname, "..", "..");
  const spelled = execFileSync("git", ["grep", "-l", "-F", AGENT.email, "--", "src", "scripts", "../.github", "../scripts"], { cwd: engine, encoding: "utf8" })
    .trim().split("\n").filter(Boolean);
  assert.deepEqual(spelled, ["src/kernel/root-policy.ts"], "the identity is read from the policy, never restated");
});

test("commit-msg: configured native roles and additional sign-offs are preserved, with the actual committer's DCO", () => {
  const { root } = repository();
  assert.equal(judge(root, signedBy(AGENT), AGENT, AGENT), null, "the project identity throughout passes (liveness)");
  assert.equal(judge(root, signedBy(AGENT, PERSONAL), AGENT, AGENT), null);
  assert.equal(judge(root, signedBy(AGENT), AGENT, PERSONAL), null);
  assert.equal(judge(root, signedBy(PERSONAL), PERSONAL, AGENT), null);
  assert.match(judge(root, signedBy(AGENT), PERSONAL, AGENT) ?? "", /has no "Signed-off-by" trailer naming its committer/u);
  const sameDomain = { name: "someone", email: `someone@${AGENT.email.split("@")[1]!}` };
  assert.equal(judge(root, signedBy(sameDomain), sameDomain, sameDomain), null);
});

test("commit-msg: a human outside contributor keeps the ordinary DCO — their own name and address, signed off as committer", () => {
  const { root } = repository();
  assert.equal(judge(root, signedBy(PERSONAL), PERSONAL, PERSONAL), null);
  assert.equal(judge(root, signedBy(PERSONAL, { name: "Co Author", email: "co@example.invalid" }), PERSONAL, PERSONAL), null, "a human's chain of sign-offs is theirs");
});

test("CI: declared agent account custody and a native project's domain keep the actual committer DCO", () => {
  const { root, git } = repository();
  const base = commit(git, root, "base.txt", `base\n\n${SIGNED}`);
  // A commit that looks human (the test identity, properly signed off).
  commit(git, root, "human.txt", `human\n\n${SIGNED}`);
  assert.deepEqual(unsignedCommits(root, `${base}..HEAD`), [], "in a human's pull request, the ordinary DCO holds");
  assert.deepEqual(unsignedCommits(root, `${base}..HEAD`, { agentPullRequest: true }), [], "declared account custody does not substitute native identity");
  assert.equal(isAgentAccount(ROOT_POLICY.workflow.commitIdentity.agentAccounts[0]!), true);
  assert.equal(isAgentAccount("an-outside-contributor"), false);

  // A project's native commit keeps contributor-supplied additional sign-offs.
  const agentEnvironment = { GIT_AUTHOR_NAME: AGENT.name, GIT_AUTHOR_EMAIL: AGENT.email, GIT_COMMITTER_NAME: AGENT.name, GIT_COMMITTER_EMAIL: AGENT.email };
  writeFileSync(join(root, "agent.txt"), "agent\n");
  git(["add", "--", "agent.txt"]);
  git(["commit", "-q", "-m", signedBy(AGENT, PERSONAL)], agentEnvironment);
  assert.deepEqual(unsignedCommits(root, "HEAD~1..HEAD", { agentPullRequest: true }), []);
});

test("the commit-records workflow checks out the base and only fetches the branch's commits — a spelling pin, not a boundary (a pull_request run uses the branch's copy; the boundary is the door App, #67)", () => {
  const workflows = join(import.meta.dirname, "..", "..", "..", ".github", "workflows");
  const dco = readFileSync(join(workflows, "commit-records.yml"), "utf8");
  assert.match(dco, /ref: \$\{\{ github\.event_name == 'pull_request' && github\.event\.pull_request\.base\.sha \|\| github\.event\.merge_group\.base_sha \}\}/u, "the checkout is the base, never the branch");
  assert.match(dco, /git fetch --no-tags "\$SERVER\/\$REPOSITORY" "refs\/pull\/\$PR_NUMBER\/head"/u, "the branch's commits are fetched as objects");
  assert.match(dco, /--pull-request-author "\$PR_AUTHOR"/u, "the pull request's author decides an agent pull request");
  assert.doesNotMatch(dco, /pull_request_target/u, "no pull_request_target (write access beside a fork's code)");
  assert.match(dco, /^ {2}merge_group:$/mu);
  assert.match(dco, /node scripts\/verification\/sign-off\.ts --range/u, "the one commit-records workflow runs the sign-off judge");
  assert.match(dco, /--range "\$GROUP_BASE\.\.\$GROUP_HEAD" --merge-group "\$GROUP_REF" --remote "\$SERVER\/\$REPOSITORY"/u, "a merge group is verified by its queue ref");
  assert.match(dco, /A `pull_request` run uses the BRANCH's copy/u, "the header states what it does not guarantee");
  // One owner: CI carries no second DCO job a trimmed branch could edit.
  assert.doesNotMatch(readFileSync(join(workflows, "ci.yml"), "utf8"), /sign-off\.ts/u);
});
