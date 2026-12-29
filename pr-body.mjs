// The PR body kit pr writes and PATCHes (TOOLS-495). GitHub refuses a body over 65,536 characters ("Body is too long"), and
// a release's Summary, one line per commit, passes that on a big release (the Site Editor's 1,658 commits wrote 121,013).
// The cap leaves room under the limit, and the body is measured in UTF-8 bytes: never fewer than the characters GitHub
// counts, however it counts them, so a body under the cap is under GitHub's limit too.
export const bodyCap = 60000;
export const claudeCredit = "🤖 Generated with [Claude Code](https://claude.com/claude-code)";

// Keep the author's sections on a rerun. Older Kit versions put diagnostics under Tests and
// appended notes and waivers outside the review block. Never copy those sections into a new request.
export function humanSections(body) {
  const text = body.replace(/\r\n?/g, "\n");
  const markers = text.match(/<!-- \/?review-loop -->/g) ?? [];
  if (markers.length % 2 || markers.some((marker, index) => marker !== (index % 2 ? "<!-- /review-loop -->" : "<!-- review-loop -->")))
    throw new Error("cannot separate the old review from the PR description");
  // A note an author adds below the checks or below the verdict need not have its own heading.
  const parts = text.split(/<!-- review-loop -->[\s\S]*?<!-- \/review-loop -->/);
  const [before, ...after] = parts[0].split("<!-- /kit-tests -->");
  if (after.length > 1) throw new Error("cannot separate the old checks from the PR description");
  if (/^## Tests\n+Tier: /m.test(before)) {
    const start = before.search(/^## Tests\n+Tier: /m);
    // A human may have edited the summary or inserted a section before Tests. Drop the
    // old ticket path independently. Replace only the generated list nearest the checks.
    let intro = before.slice(0, start).replace(/^Ticket: [^\n]*\n+(?=## Summary\n)/m, "");
    const summary = [...intro.matchAll(/^## Summary\n+(?:(?:- [^\n]*\n)+|This joins origin\/[^\n]*\n)\n*(?=^#{1,6} |(?![\s\S]))/gm)].at(-1);
    if (summary) intro = intro.slice(0, summary.index) + intro.slice(summary.index + summary[0].length);
    // A legacy PR has no end marker. Its next heading starts the author's own section.
    const extra = after.length ? after[0].trimStart()
      : before.slice(start).replace(/^## Tests\n+Tier: [\s\S]*?(?=^#{1,6} |(?![\s\S]))/m, "");
    parts[0] = intro + (extra.startsWith(claudeCredit) ? extra.slice(claudeCredit.length).trimStart() : extra);
  } else if (after.length) throw new Error("cannot separate the old checks from the PR description");
  return parts.map(part => part
    .replace(/^(?:Second-look follow-ups|Follow-ups) \(non-blocking [^\n]*[\s\S]*?(?=^#{1,6} |(?![\s\S]))/gm, "")
    .replace(/^(?:merged|queued) (?:with \d+ waived findings?|without a feature-list update)[\s\S]*?(?=^#{1,6} |(?![\s\S]))/gm, "")
    .trim()).filter(Boolean).join("\n\n");
}

const size = text => Buffer.byteLength(text, "utf8");
const moreLine = (count, range) => `- …and ${count} more commit${count === 1 ? "" : "s"} (git log --oneline ${range})`;
const morePattern = /^- …and (\d+) more commits? \(git log --oneline [^)]*\)$/;

// The body as it is when it fits under `cap`; otherwise its Summary list keeps, in order, the subject lines that fit, and
// ends with one line saying how many more commits there are and the git log range that shows them all. A body cut before
// (a later PATCH added the review-loop block or the ledger) is cut again, and its count adds up. Only a Summary that is a
// list is cut: a sync's sentence, or a body with no Summary, is left as it is. A body cut before names `range` in its
// ending line even when it fits: the head moves after the first cut (a follow-ups commit, a "behind" rebase), and a
// rebased head is gone from the branch.
export function fitBody(text, { cap = bodyCap, range }) {
  const section = /(## Summary\n\n)([\s\S]*?)(\n\n## Tests\n)/.exec(text);
  if (!section) return text;
  const lines = section[2].split("\n");
  if (!lines.every(line => line.startsWith("- "))) return text;
  const earlier = morePattern.exec(lines.at(-1));
  const items = earlier ? lines.slice(0, -1) : lines;
  const hidden = earlier ? Number(earlier[1]) : 0;
  const before = text.slice(0, section.index + section[1].length), after = text.slice(section.index + section[1].length + section[2].length);
  if (size(text) <= cap) {
    if (!earlier) return text;
    const named = `${before}${[...items, moreLine(hidden, range)].join("\n")}${after}`;
    if (size(named) <= cap) return named;
  }
  // Room for the list, with the ending line at its longest count; a shorter count only leaves more room.
  let room = cap - size(before) - size(after) - size(moreLine(items.length + hidden, range));
  let kept = 0;
  for (const item of items) {
    const cost = size(item) + 1;
    if (cost > room) break;
    room -= cost;
    kept++;
  }
  return `${before}${[...items.slice(0, kept), moreLine(items.length - kept + hidden, range)].join("\n")}${after}`;
}
