/**
 * THE PUBLIC WORDS, RENDERED — every surface's copy from the two sources
 * (`docs/brand/messaging.json`, `docs/brand/claims.json`) and, where status
 * matters, the floor's checks snapshot and the roadmap feed. Nothing here is
 * typed per surface; a new promise or claim is one edit to a source.
 *
 * Surfaces (each a pure function):
 * - the README's front block (Markdown; GH-7's projector writes it into the README);
 * - the org profile (Markdown; GH-7 writes `profile/README.md` in `.github`);
 * - the release-note header (Markdown; the release train prepends it);
 * - the claims page (`/floor/claims/`, built at publish with the checks
 *   snapshot): every claim with its proof, and a claim whose check is red, or
 *   did not run on the published commit, RETRACTED, publicly and at once
 *   (user decision, 2026-10-21).
 *
 * The visual treatment of the site and the images is DESIGN's; this module
 * writes words and the semantic markup they sit in.
 */
import { escapeHtml } from "../../../shared/markup.ts";
import type { Claim, DecisionState } from "./claims.ts";
import type { Words } from "./words.ts";

/** One check as the floor's status snapshot (`bridlewise-floor-status/v1`) reports it. */
export type CheckResult = Readonly<{ id: string; status: string; headSha: string | null; runUrl: string | null }>;

/** A claim judged at a commit. */
export type JudgedClaim = Readonly<{
  claim: Claim;
  /** holds: every bound check passed on the commit; retracted: one is red or did not run there; unchecked: no snapshot was given. */
  verdict: "holds" | "retracted" | "unchecked" | "designed" | "not-claimed";
  checks: readonly Readonly<{ id: string; status: string; runUrl: string | null }>[];
}>;

/** Every claim's verdict at `commit` from the checks snapshot (`null`: none given, so nothing is retracted by absence). */
export function judgeClaims(claims: readonly Claim[], checks: readonly CheckResult[] | null, commit: string): readonly JudgedClaim[] {
  return claims.map((claim) => {
    if (claim.kind === "designed") return { claim, verdict: "designed", checks: [] };
    if (claim.kind === "not-claimed") return { claim, verdict: "not-claimed", checks: [] };
    const bound = claim.checks.map((id) => {
      const found = checks?.find((c) => c.id === id);
      if (checks === null) return { id, status: "unknown", runUrl: null };
      if (found === undefined) return { id, status: "not-run", runUrl: null };
      if (found.headSha !== null && found.headSha !== commit) return { id, status: "not-run", runUrl: found.runUrl };
      return { id, status: found.status, runUrl: found.runUrl };
    });
    const verdict = checks === null ? "unchecked" : bound.every((c) => c.status === "pass") ? "holds" : "retracted";
    return { claim, verdict, checks: bound };
  });
}

/** Inline code in Markdown. */
const h = escapeHtml;
const code = (text: string): string => ["`", text, "`"].join("");
const md = (text: string): string => text.replace(/([\\`*_[\]|<>])/gu, "\\$1");
/** A repository file as a page the site serves links it: through `site.repository_url`, never a spelled address. */
const siteBlob = (path: string): string => (path.startsWith("https://") ? path : `{{ site.repository_url }}/blob/main/${path}`);
const blob = (m: Words, path: string): string => (path.startsWith("https://") ? path : `${m.repositoryUrl}/blob/main/${path}`);

/** The README's front block: the promise, the summary, the preview warning, and the claims with their proof. */
export function readmeHero(m: Words, claims: readonly Claim[], decisions: ReadonlyMap<string, DecisionState>): string {
  const holds = claims.filter((c) => c.kind === "holds-when-green");
  const designed = claims.filter((c) => c.kind === "designed");
  const not = claims.filter((c) => c.kind === "not-claimed");
  return [
    `**${md(m.promise)}**`,
    "",
    md(m.summary),
    "",
    md(m.repository),
    "",
    "> [!WARNING]",
    `> **${md(m.status)}**`,
    "",
    "### What we claim, and the check behind each",
    "",
    "| Claim | Checked by | Proof |",
    "|---|---|---|",
    ...holds.map((c) => c.kind === "holds-when-green" ? `| ${md(c.text)} | ${c.checks.map(code).join(", ")} | ${c.evidence === null ? "" : `[${md(c.evidence)}](${blob(m, c.evidence)})`} |` : ""),
    "",
    `A claim whose check is red is struck out on the [live claims page](${m.siteUrl}floor/claims/) until it passes again.`,
    "",
    "**Designed, not built yet:** " + designed.map((c) => c.kind === "designed" ? `${md(c.text)} ([${c.decision}](${blob(m, decisions.get(c.decision)?.path ?? "docs/decisions/README.md")}))` : "").join("; ") + ".",
    "",
    "**Not claimed:** " + not.map((c) => c.kind === "not-claimed" ? `${md(c.text)} (${md(c.reason.replace(/\.$/u, ""))})` : "").join("; ") + ".",
  ].join("\n");
}

/** The org profile: who we are, the honest status, where to look, and the name's own story. */
export function orgProfile(m: Words, claims: readonly Claim[]): string {
  const holds = claims.filter((c) => c.kind === "holds-when-green").length;
  const designed = claims.filter((c) => c.kind === "designed").length;
  return [
    `## ${md(m.name)}`,
    "",
    `**${md(m.promise)}** ${md(m.summary)}`,
    "",
    `> ${md(m.status)}`,
    "",
    `- [The roadmap](${m.siteUrl}floor/roadmap/): what is done, what is next, and why; no dates promised.`,
    `- [The claims](${m.siteUrl}floor/claims/): ${holds} claims, each with the check that backs it; ${designed} designed but not built yet.`,
    `- [The source](${m.repositoryUrl}) (${md(m.license)}).`,
    "",
    `*${md(m.about.word)}* (${md(m.about.partOfSpeech)}): ${md(m.about.definition)}. ([${md(m.about.source)}](${m.about.sourceUrl})) ${md(m.about.line)}`,
  ].join("\n");
}

/** The repository's metadata as GitHub takes it. */
/** The README's front block (written by `harness sync` between {@link FRONT_DOORS}' README markers): the name, then the hero. */
export function readmeFront(m: Words, claims: readonly Claim[], decisions: ReadonlyMap<string, DecisionState>): string {
  return [`# ${md(m.name)}`, "", readmeHero(m, claims, decisions)].join("\n");
}

/** The homepage and its metadata use the same preview declaration. */
function hasGuidedDemo(m: Words): boolean {
  return Boolean(m.previewPagesUrl);
}

/** The site home's hero text (written by `harness sync` between {@link FRONT_DOORS}' site markers, inside the page's hero section), in the site's own components. */
export function siteFront(m: Words): string {
  const demo = hasGuidedDemo(m);
  return [
    `  <p class="eyebrow">${h(m.name)} <span class="dot" aria-hidden="true"></span> ${h(m.license)} <span class="dot" aria-hidden="true"></span> Developer preview</p>`,
    `  <h1>${h(m.promise)}</h1>`,
    ...(demo ? [
      `  <div class="actions">`,
      `    <a class="button primary" href="{{ site.preview_pages_url | append: 'run-preview/' | escape }}">Try the guided demo</a>`,
      `  </div>`,
      `  <p>Follow a recorded code change from the failing test to the fix and the passing check. No installation or model key required.</p>`,
    ] : []),
    `  <p class="lede">${h(m.summary)}</p>`,
    `  <p class="lede">${h(m.repository)}</p>`,
    `  <div class="actions">`,
    `    <a class="button${demo ? "" : " primary"}" href="{{ '/quickstart/' | relative_url }}">Start with a disposable copy</a>`,
    `    <a class="button" href="{{ '/floor/claims/' | relative_url }}">Check every claim</a>`,
    `    <a class="button" href="{{ '/floor/roadmap/' | relative_url }}">Read the roadmap</a>`,
    `    <a class="button" href="{{ site.repository_url }}">Read the source</a>`,
    `  </div>`,
    `  <p class="hero-note">${h(m.status)}</p>`,
  ].join("\n");
}

/**
 * THE FRONT DOORS: each file whose opening block is generated from the two
 * sources by `harness sync` (`cli.ts sync`) and judged by `harness check`.
 * The text around a block is hand-written; the block is never edited by hand.
 */
export const FRONT_DOORS: readonly Readonly<{ path: string; begin: string; end: string; render: (m: Words, claims: readonly Claim[], decisions: ReadonlyMap<string, DecisionState>) => string }>[] = Object.freeze([
  {
    path: "README.md",
    begin: "<!-- BEGIN GENERATED: the front door, from docs/brand/ (harness sync; engine/scripts/brand/cli.ts) -->",
    end: "<!-- END GENERATED: the front door -->",
    render: readmeFront,
  },
  {
    path: "docs/index.md",
    begin: "<!-- BEGIN GENERATED: the site's front door, from docs/brand/ (harness sync; engine/scripts/brand/cli.ts) -->",
    end: "<!-- END GENERATED: the site's front door -->",
    render: (m) => siteFront(m),
  },
  {
    path: "docs/index.md",
    begin: "# BEGIN GENERATED: the site's title and description, from docs/brand/messaging.json (harness sync)",
    end: "# END GENERATED: the site's title and description",
    render: (m) => {
      const description = hasGuidedDemo(m)
        ? `${m.description} Follow a fix from its failing test to its passing check in the guided demo.`
        : m.description;
      return [`title: ${JSON.stringify(m.promise)}`, `description: ${JSON.stringify(description)}`].join("\n");
    },
  },
]);


/** The header every release note opens with: the status line and where the evidence lives. */
export function releaseHeader(m: Words): string {
  return [
    `> [!WARNING]`,
    `> **${md(m.status)}** Every release is a preview: the files are attached for inspection, not for deployment.`,
    "",
    `${md(m.promise)} This release's checks and receipts: the promotion receipt and \`SHA256SUMS\` attached below, and the [claims page](${m.siteUrl}floor/claims/).`,
  ].join("\n");
}


/** The artboard and the published files, shared by the page metadata and its browser capture. */
export const SOCIAL_CARD = Object.freeze({
  page: "/social/card/",
  width: 1280,
  height: 640,
  files: Object.freeze({ logbook: "assets/social.png", carbon: "assets/social-dark.png" }),
});

export function verdictCounts(judged: readonly JudgedClaim[]): Record<JudgedClaim["verdict"], number> {
  const counts = { holds: 0, retracted: 0, unchecked: 0, designed: 0, "not-claimed": 0 };
  for (const entry of judged) counts[entry.verdict] += 1;
  return counts;
}

/** The labels people see; machine-readable verdicts keep their original spelling. */
const VERDICT_LABELS: Readonly<Record<JudgedClaim["verdict"], string>> = Object.freeze({
  holds: "Holds", retracted: "Retracted", unchecked: "Not checked in this build",
  designed: "Designed, not built", "not-claimed": "Not claimed",
});

/** The labels and counts visible in the image and in its text alternative. */
function cardRows(counts: ReturnType<typeof verdictCounts>) {
  const row = (verdict: JudgedClaim["verdict"], label = VERDICT_LABELS[verdict]) => ({ verdict, label, count: counts[verdict] });
  return [
    row("holds", "Claims that hold"), row("retracted", "Retracted until their checks pass"),
    ...(counts.unchecked > 0 ? [row("unchecked")] : []), row("designed"), row("not-claimed"),
  ];
}

/** The same verdicts as the claims page, with the original DESIGN card's receipt. */
export function socialCard(m: Words, counts: ReturnType<typeof verdictCounts>, commit: string): string {
  return [
    `<main id="main" class="social-card" data-commit="${h(commit)}">`,
    `<p class="social-brand">{% include brand-mark.svg %}<span>${h(m.name)}</span></p>`,
    `<h1>${h(m.promise)}</h1>`,
    '<dl class="social-receipt">',
    ...cardRows(counts).map(({ verdict, label, count }) =>
      `<div><dt>${h(label)}</dt><dd data-verdict="${verdict}">${String(count)}</dd></div>`),
    "</dl>",
    `<p class="social-status">${h(m.status)} Free and open source, ${h(m.license)}.</p>`,
    "</main>",
  ].join("\n");
}

/** The social image metadata for the shared layouts, with an explicit page image taking precedence. */
export function socialPreview(m: Words, counts: ReturnType<typeof verdictCounts>): string {
  const totals = cardRows(counts).map(({ label, count }) => `${label}: ${String(count)}.`).join(" ");
  const alt = h(`${m.name}. ${m.promise} ${totals} ${m.status} ${m.license}.`);
  return [
    "{% if page.image %}",
    "{% assign share_image = page.image %}{% assign share_alt = page.image_alt | default: page.title | escape %}",
    "{% elsif site.release_version and site.release_version != empty %}",
    "{% assign share_image = '/assets/social-preview.png' %}{% assign share_alt = site.title | escape %}",
    "{% else %}",
    `{% assign share_image = '/${SOCIAL_CARD.files.logbook}' %}{% capture share_alt %}${alt}{% endcapture %}`,
    "{% endif %}",
    '<meta property="og:image" content="{{ share_image | absolute_url | escape }}">',
    '<meta property="og:image:alt" content="{{ share_alt }}">',
    '<meta name="twitter:card" content="summary_large_image">',
    '<meta name="twitter:image" content="{{ share_image | absolute_url | escape }}">',
    '<meta name="twitter:image:alt" content="{{ share_alt }}">',
    "",
  ].join("\n");
}

/** The card shell in the assembled site. Its source carries the markers even before a snapshot exists. */
export const SOCIAL_CARD_BLOCK = Object.freeze({
  path: "social/card.html",
  begin: "<!-- BEGIN GENERATED AT PUBLISH: the social card -->",
  end: "<!-- END GENERATED AT PUBLISH: the social card -->",
});

/** The claims page body (HTML for the one site layout): every claim judged at the published commit. */
export function claimsPage(m: Words, judged: readonly JudgedClaim[], commit: string, decisions: ReadonlyMap<string, DecisionState>, counts = verdictCounts(judged)): string {
  const row = (j: JudgedClaim): string => {
    const c = j.claim;
    const proof = c.kind === "holds-when-green"
      ? `${j.checks.map((k) => `${k.runUrl === null ? h(k.id) : `<a href="${h(k.runUrl)}">${h(k.id)}</a>`} <span class="floor-state" data-status="${h(k.status)}">${h(k.status)}</span>`).join(" · ")}${c.evidence === null ? "" : ` · <a href="${h(siteBlob(c.evidence))}">${h(c.evidence)}</a>`}`
      : c.kind === "designed"
        ? `Decision <a href="${h(siteBlob(decisions.get(c.decision)?.path ?? "docs/decisions/README.md"))}">${h(c.decision)}</a>: ${h(decisions.get(c.decision)?.implementation ?? "unknown")}`
        : `${h(c.reason)}${c.evidence === null ? "" : ` <a href="${h(siteBlob(c.evidence))}">Evidence</a>`}`;
    return `<tr data-verdict="${j.verdict}"><td class="floor-claim">${h(c.text)}</td><td>${proof}</td><td><span class="floor-state" data-status="${j.verdict}">${h(VERDICT_LABELS[j.verdict])}</span></td></tr>`;
  };
  return [
    `<div class="floor-claims" data-commit="${h(commit)}">`,
    `<p class="floor-lede">${h(m.promise)} Each claim below is judged at <a href="${h(`{{ site.repository_url }}/commit/${commit}`)}">main@${h(commit.slice(0, 8))}</a> from the checks that ran on that commit. A claim whose check is red, or did not run there, is struck out until it passes again. Claims we do not make are listed too.</p>`,
    `<p class="floor-facts">${counts["holds"]} hold · ${counts["retracted"]} retracted · ${counts["unchecked"]} not checked · ${counts["designed"]} designed, not built · ${counts["not-claimed"]} not claimed</p>`,
    `<p class="floor-gap">${h(m.status)}</p>`,
    `<table class="floor-claims-table"><thead><tr><th scope="col">Claim</th><th scope="col">Proof you can rerun</th><th scope="col">Verdict</th></tr></thead><tbody>${judged.map(row).join("")}</tbody></table>`,
    `</div>`,
  ].join("\n");
}

/** The claims page as a site page: front matter for the one layout, then the body. */
/**
 * The claims page's shell (`docs/floor/claims.md`, a page the site builds):
 * the site build writes the judged claims between these markers.
 */
export const CLAIMS_PAGE_BLOCK = Object.freeze({
  path: "docs/floor/claims.md",
  begin: "<!-- BEGIN GENERATED AT PUBLISH: the claims, judged at the published commit (engine/scripts/brand/cli.ts build) -->",
  end: "<!-- END GENERATED AT PUBLISH: the claims -->",
});
