// The PR body kit pr writes and PATCHes (TOOLS-495). GitHub refuses a body over 65,536 characters ("Body is too long"), and
// a release's Summary, one line per commit, passes that on a big release (the Site Editor's 1,658 commits wrote 121,013).
// The cap leaves room under the limit, and the body is measured in UTF-8 bytes: never fewer than the characters GitHub
// counts, however it counts them, so a body under the cap is under GitHub's limit too.
export const bodyCap = 60000;
export const claudeCredit = "🤖 Generated with [Claude Code](https://claude.com/claude-code)";

function ambiguous() {
  throw new Error("cannot separate old Kit output from the PR description. Check the original PR before retrying.");
}

// Older versions flattened each finding and waiver reason onto one line. The line
// after the last labelled finding or the waiver belongs to the author.
const followup = /^(?:Second-look follow-ups|Follow-ups) \(non-blocking (?:after \d+ fix rounds|nits only|no reason given)\):(?: (\d+))?$/;
const finding = /^- (?:Spec|Standards|Defects|Validation gaps|Previous findings|Review) \((?:P[0-3]|gap)(?:, second look)?\): .+$/;
const waiver = /^(?:merged|queued) (?:with \d+ waived findings?(?: and without a feature-list update)?|without a feature-list update): .+$/;
const knownCheck = "(?:skill guard|repeat guard|release check|check|unit|lint|colours|kit-clean|specs|tickets)";
const legacyCommand = "(?:npm|npx|node|pnpm|yarn|bun|tsx|bash|sh|python3?|pytest|make|cargo|go|uv|scripts\\/agents\\/\\S+|\\.\\.?\\/\\S+|\\/\\S+)(?: .+)?";
const check = new RegExp(`^- (?:(?:${knownCheck}|${legacyCommand}): ok$|(?:skill guard|repeat guard|kit release-check --land|checks|flaky under load): |kit specs .*: RESULT: |problem: flock is not installed|skipped for the (?:docs|css|tests|full) tier |(?:check|unit|lint|colours|kit-clean|specs|tickets): (?:skipped|no browser lock|no affected unit tests))`);
const result = /^- (?:affected unit: ok \(\d+ selected\)|specs: (?:ok after retry \(\d+ passed alone\)|none selected|browser lock unavailable)|unit: none affected|release check: waived)$/;
const partialNote = /^(?:(?:Second-look follow-ups|Follow-ups) \(non-blocking [^)]*\):|(?:merged|queued) (?:with \d+ waived findings?|without a feature-list update):|- (?:Spec|Standards|Defects|Validation gaps|Previous findings|Review) \()/;
const verdictReason = "(?:approved|not approved \\((?:budget used, )?\\d+ open findings? (?:left for Lex(?:, waived by the lead|: no reason was given for it)?|waived by the lead)\\))";
const reviewLine = new RegExp(`^(?:${[
  "Verdict: pending \\(the new head [a-f0-9]{7} is being reviewed\\)",
  "Verdict: not approved \\((?:open findings|unreadable review|the review did not finish|the review report could not be posted|the review follow-ups could not be saved) at the new head [a-f0-9]{7}; see (?:the review comments|the kit pr run for the error)\\)",
  `Reviewed with review-loop: \\d+ rounds? with [a-z0-9., /-]+\\. Verdict: ${verdictReason}`,
  `Review: Claude's review skipped \\((?:docs|unknown) tier\\)\\.(?: Verdict: ${verdictReason}\\.)?`,
  "Review: nothing to review \\(the diff is empty\\)\\.",
  "Second look: skipped\\.",
  "Second look: complete \\(model unknown\\)\\.",
  "Second look by [a-z0-9./-]+ \\((?:GPT through Codex|Grok|OpenCode, free|unknown family)\\)\\.",
  "Findings ledger: none\\.",
  "Findings ledger:",
  "\\| id \\| severity \\| outcome \\|",
  "\\| --- \\| --- \\| --- \\|",
  "\\| (?:R\\d+-\\d+|SL-\\d+|unknown) \\| (?:blocker|should|nit) \\| (?:open at the end|resolved|still open|not marked by the next review|open, waived by the lead \\(second look\\)|follow-up, nit \\(second look\\)|open, follow-up for Lex \\(second look\\)) \\|",
  "Reviewed head: (?:[a-f0-9]{40}|[a-f0-9]{64})",
].join("|")})$`);

function withoutNotes(text, generated, current) {
  const lines = text.split("\n"), kept = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i], notes = followup.exec(line);
    if (notes || waiver.test(line)) {
      if (!generated || (current && (notes ? !notes[1] : !line.endsWith(": waived by the lead")))) ambiguous();
      if (notes && !notes[1]) {
        if (!finding.test(lines[i + 1])) ambiguous();
        while (finding.test(lines[i + 1])) i++;
        if (lines[i + 1]?.startsWith("- ")) ambiguous();
      }
      if (kept.at(-1) === "" && lines[i + 1] === "") i++;
    } else {
      if (partialNote.test(line) || (generated && (check.test(line) || result.test(line)))) ambiguous();
      kept.push(line);
    }
  }
  return kept.join("\n").replace(/^\n+|\n+$/g, "");
}

// Older versions wrote "Ticket: <title> (<path>.md)" from the private ticket; later ones only the title's public card code.
const ticketPath = /^[^\w\n]*Ticket:.*\.md\b/im;
function withoutTicket(text, publicTitle, keepOtherCodes) {
  return text.replace(/^Ticket: (.*)(?:\n+|$)/gm, (line, label) => {
    if (label === publicTitle || / \(.+\.md\)$/.test(label)) return "";
    if (/^[A-Z][A-Z0-9_]*-\d+$/.test(label)) return keepOtherCodes && !publicTitle?.endsWith(` (${label})`) ? line : "";
    return ambiguous();
  });
}

function stripSummary(intro, generatedSummary, current, previousSummary) {
  if (typeof generatedSummary === "string") {
    const section = [...intro.matchAll(/^## Summary\n+([\s\S]*?)(?=^#{1,6} |(?![\s\S]))/gm)].at(-1);
    if (!section) return intro;
    const escape = line => line.replaceAll("<!--", "&lt;!--");
    const sync = generatedSummary.startsWith("This joins origin/");
    const countLines = text => {
      const counts = new Map();
      if (typeof text !== "string") return counts;
      for (const raw of text.split("\n").filter(Boolean)) {
        const key = escape(raw);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      return counts;
    };
    const priorText = typeof previousSummary === "string" ? previousSummary : previousSummary?.summary;
    const hasPrior = typeof priorText === "string" && priorText.length > 0;
    const priorExact = typeof previousSummary === "string" ? true : Boolean(previousSummary?.exact);
    // When we have a proven previous remote tip, compare against what that tip could have generated;
    // otherwise fall back to this run's summary and fail closed on any unmatched bullet.
    const sourceCounts = hasPrior ? countLines(priorText) : countLines(generatedSummary);
    const lines = section[1].replace(/\n+$/, "").split("\n");
    const nonEmpty = lines.filter(Boolean);
    const hasMore = nonEmpty.some(line => morePattern.test(line));
    const used = new Map();
    const generatedFlags = lines.map(line => {
      if (!line) return false;
      if (morePattern.test(line)) return true;
      if (sync && /^This joins origin\/[^\n]*$/.test(line)) return true;
      const key = escape(line);
      const limit = sourceCounts.get(key) ?? 0;
      const seen = used.get(key) ?? 0;
      if (seen < limit) {
        used.set(key, seen + 1);
        return true;
      }
      return false;
    });
    const anyGenerated = generatedFlags.some(Boolean);
    const remainingLines = lines.filter((_, i) => !generatedFlags[i]);
    const unmatched = remainingLines.filter(Boolean);
    const unmatchedBullet = unmatched.some(line => line.startsWith("- "));
    const coversAll = () => {
      if (!sourceCounts.size) return false;
      for (const [key, count] of sourceCounts) {
        if ((used.get(key) ?? 0) < count) return false;
      }
      return true;
    };
    // Keep unmatched bullets only when every bullet of an exact, non-truncated proven prior tip is accounted for;
    // otherwise fail closed so squashed/amended subjects, changed bases or unproven provenance never leak or drop edits.
    if (unmatchedBullet && (hasMore || !anyGenerated || !hasPrior || !priorExact || !coversAll())) ambiguous();
    // An older description without any Kit line in its Summary keeps the author's section, heading included.
    if (!current && !anyGenerated) return intro;
    const remaining = remainingLines.join("\n").replace(/^\n+|\n+$/g, "");
    const before = intro.slice(0, section.index).replace(/\n+$/, "");
    const after = intro.slice(section.index + section[0].length).replace(/^\n+/, "");
    return [before, remaining, after].filter(Boolean).join("\n\n");
  }
  // Without this run's commit subjects nothing tells a Kit bullet from the author's.
  if (/^## Summary\n+(?:- |This joins origin\/)/m.test(intro)) ambiguous();
  return intro;
}

// Remove only the lines Kit wrote. A heading or blank line need not separate
// the author's next paragraph from the last check, credit or review.
export function humanSections(body, publicTitle, generatedSummary, previousSummary) {
  const text = body.replace(/\r\n?/g, "\n");
  const reviewBlock = /^<!-- review-loop -->\n([\s\S]*?)^<!-- \/review-loop -->$/gm;
  const blocks = [...text.matchAll(reviewBlock)];
  const parts = text.split(/^<!-- review-loop -->\n[\s\S]*?^<!-- \/review-loop -->$/m);
  if ((text.match(/<!-- \/?review-loop -->/g) ?? []).length !== 2 * blocks.length) ambiguous();
  const tests = [...text.matchAll(/^## Tests\n+Tier: (?:docs|css|tests|full)(?: \(.*\))?$/gm)];
  const end = "<!-- /kit-tests -->";
  const [before, after] = parts[0].split(/^<!-- \/kit-tests -->$/m);
  const current = after !== undefined;
  if (tests.length > 1 || text.split(end).length !== (current ? 2 : 1)) ambiguous();
  if (current) {
    if (blocks.length > 1) ambiguous();
    for (const block of blocks) {
      const blockLines = block[1].replace(/\n$/, "").split("\n").filter(Boolean);
      if (!blockLines.length || blockLines.some(line => !reviewLine.test(line))) ambiguous();
    }
  }
  if (tests.length) {
    const start = tests[0].index;
    if (start >= before.length) ambiguous();
    // A previous ticket label can include a local path. An author may have
    // inserted a paragraph between that label and the generated summary.
    const intro = stripSummary(withoutTicket(before.slice(0, start), publicTitle), generatedSummary, current, previousSummary);
    const lines = before.slice(start + tests[0][0].length).split("\n");
    let i = 1;
    while (/^(?:Feature list|UX check): /.test(lines[i])) i++;
    if (lines[i] === "") i++;
    const first = i;
    while (check.test(lines[i]) || result.test(lines[i])) i++;
    if (i === first || lines[i]?.startsWith("- ") || (current && lines.slice(i).some(Boolean))) ambiguous();
    const extra = current ? after.split("\n") : lines.slice(i);
    const credit = extra.findIndex(Boolean);
    if (extra[credit] === claudeCredit) extra.splice(credit, 1);
    parts[0] = [intro.replace(/^\n+|\n+$/g, ""), extra.join("\n").replace(/^\n+|\n+$/g, "")].filter(Boolean).join("\n\n");
  } else if (current || /^## Tests\n+Tier: /m.test(text)) ambiguous();
  // The author removed the Tests section, but the review block shows that Kit wrote here.
  else if (blocks.length) parts[0] = withoutTicket(parts[0], publicTitle, true);
  const human = parts.map(part => withoutNotes(part, tests.length || parts.length > 1, current)).filter(Boolean).join("\n\n");
  // What is left can still be an old ticket line that moved or changed: it is never sent again.
  if (ticketPath.test(human)) ambiguous();
  return human;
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
