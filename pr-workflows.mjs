/** A YAML list or scalar as plain strings: `[main, 'dev']`, `main`, or nothing. */
const yamlList = value => {
  const text = value.trim();
  const items = text.startsWith("[") ? text.replace(/^\[|\]$/g, "").split(",") : text ? [text] : [];
  return items.map(item => item.trim().replace(/^(["'])(.*)\1$/, "$2")).filter(Boolean);
};

/** The top-level `key: value` pairs of a one-line YAML flow mapping (`{ push: { branches: [main] } }`), values as text. */
function flowMapping(text) {
  const entries = {};
  let depth = 0, part = "";
  for (const char of `${text.trim().replace(/^\{|\}$/g, "")},`) {
    if (char === "," && depth === 0) {
      const entry = /^\s*["']?([\w-]+)["']?\s*(?::([\s\S]*))?$/.exec(part);
      if (entry) entries[entry[1]] = (entry[2] ?? "").trim();
      part = "";
      continue;
    }
    if ("[{".includes(char)) depth++;
    if ("]}".includes(char)) depth--;
    part += char;
  }
  return entries;
}

/**
 * Whether a push with these filters (`branches`, `tags`, `paths`, … as lists) can run for a feature branch.
 * Only a `branches` list of plain names (`main`, `release/v1`: no `*`, `?`, `+`, `[` or `!`) rules a PR branch out;
 * `branches-ignore` and `paths` filters may match it. A tag filter with no branch filter runs for tags only,
 * as GitHub skips the branch pushes then.
 */
function pushRunsOnBranches(filters) {
  // An empty `branches: []` names nothing to rule out, so it may run: waiting is the safe answer.
  if (filters.branches) return !filters.branches.length || filters.branches.some(name => /[*?+[!]/.test(name));
  if (filters["branches-ignore"]) return true;
  return !filters.tags && !filters["tags-ignore"];
}

const flowFilters = text => Object.fromEntries(Object.entries(flowMapping(text)).map(([key, value]) => [key, yamlList(value)]));

function workflowHeader(text, foldFilters = false) {
  const lines = text.split(/\r?\n/).map(line => line.replace(/\s+#.*$|^#.*$/, ""));
  const start = lines.findIndex(line => /^["']?on["']?\s*:/.test(line));
  if (start < 0) return { inline: "", block: [] };
  // A flow list or mapping is one value, even when its closing bracket
  // is back at the left margin. Fold it before testing indentation.
  let index = start;
  function value(line) {
    if (!/^(?:[^:]+:\s*)?[[{]/.test(line.trim())) return line;
    let depth = 0, part = line;
    for (;;) {
      const plain = part.replace(/'(?:''|[^'])*'|"(?:\\.|[^"\\])*"/g, "");
      for (const char of plain) {
        if ("[{".includes(char)) depth++;
        if ("]}".includes(char)) depth--;
      }
      if (depth <= 0 || index + 1 >= lines.length) return line;
      part = lines[++index].trim();
      line += " " + part;
    }
  }
  let inline = value(lines[start].replace(/^["']?on["']?\s*:/, "").trim());
  const block = [];
  if (!inline) {
    while (++index < lines.length) {
      const line = lines[index];
      if (!line.trim()) continue;
      if (!/^\s|^-\s/.test(line)) break;
      // Keep the existing conservative push check for split branch lists.
      block.push(foldFilters || !block.length ? value(line) : line);
    }
    if (/^\s*[[{]/.test(block[0] ?? "")) inline = block[0].trim();
  }
  return { inline, block };
}

// GitHub's ? and + repeat the preceding character or range. Its ** can
// cross a slash even within a word. Keep the possible positions after
// each token, so patterns with many wildcards never need backtracking.
function branchMatches(pattern, base) {
  const chars = Array.from(base);
  let positions = new Set([0]);
  for (const [part] of pattern.matchAll(/\\.|\*\*\/|\*\*|\*|(?:\[[A-Za-z0-9-]+\]|.)(?:[?+])?/gu)) {
    const star = part.startsWith("*");
    const repeat = !star && !part.startsWith("\\") && part.length > 1 && /[?+]$/.test(part) ? part.at(-1) : "";
    const value = repeat ? part.slice(0, -1) : part.replace(/^\\/, "");
    const range = /^\[[A-Za-z0-9-]+\]$/.test(value) ? new RegExp(value) : null;
    const next = new Set(star || repeat === "?" ? positions : []);
    // Extending positions while iterating also checks the next repetition.
    for (const i of positions) {
      if (i === chars.length) continue;
      const matches = star ? part !== "*" || chars[i] !== "/" : range ? range.test(chars[i]) : value === chars[i];
      if (!matches) continue;
      if (part !== "**/" || chars[i] === "/") next.add(i + 1);
      if (star || repeat === "+") positions.add(i + 1);
    }
    positions = next;
    if (!positions.size) return false;
  }
  return positions.has(chars.length);
}

function includesBase(branches, base) {
  // Branch names use slashes even on Windows. The last matching pattern
  // decides, so a later positive match can include an excluded branch.
  let included = false;
  for (const branch of branches) {
    const exclude = branch.startsWith("!");
    if (branchMatches(exclude ? branch.slice(1) : branch, base)) included = !exclude;
  }
  return included;
}

// An event with an empty mapping has the same trigger as a bare event.
function expectedInline(value, base) {
  if (value === undefined) return false;
  if (value === "" || value === "null" || value === "~") return true;
  if (!value.startsWith("{") || !value.endsWith("}")) return false;
  const filters = flowFilters(value);
  if (!Object.keys(filters).length) return true;
  if (Object.keys(filters).length !== 1) return false;
  if (filters["branches-ignore"]) return !includesBase(filters["branches-ignore"], base);
  return Boolean(filters.branches && includesBase(filters.branches, base));
}

// A path or event filter can leave no run to wait for. Only insist on
// workflows that always run on pull requests to this destination.
export function expectedWorkflow(text, base) {
  const { inline, block } = workflowHeader(text, true);
  if (inline.startsWith("{")) return expectedInline(flowMapping(inline).pull_request, base);
  if (inline) return yamlList(inline).includes("pull_request");
  if (block[0]?.trim().startsWith("-") && block.some(line => /^\s*-\s+["']?pull_request["']?\s*$/.test(line))) return true;
  const trigger = /^\s+["']?pull_request["']?\s*:\s*(.*)$/;
  const index = block.findIndex(line => trigger.test(line));
  if (index < 0) return false;
  const value = trigger.exec(block[index])[1];
  const filters = [];
  for (const line of block.slice(index + 1)) {
    if (line.search(/\S/) <= block[index].search(/\S/)) break;
    filters.push(line.trim());
  }
  if (value) return expectedInline([value, ...filters].join(" "), base);
  if (!filters.length) return true;
  filters[0] = filters[0].replace(/^["']?(branches(?:-ignore)?)["']?\s*:/, "$1:");
  const key = filters[0].startsWith("branches-ignore:") ? "branches-ignore:" : "branches:";
  if (!filters[0].startsWith(key)) return false;
  let branchList = filters[0].slice(key.length).trim();
  if (filters.length > 1) {
    const rest = filters.slice(1);
    if (!branchList && rest.every(line => /^-\s+/.test(line))) {
      branchList = "[" + rest.map(line => line.slice(1).trim()).join(",") + "]";
    } else if (branchList.startsWith("[")) {
      branchList = filters.join(" ").slice(key.length).trim();
      // A quoted branch pattern may contain its own range brackets.
      const unquoted = branchList.replace(/'(?:''|[^'])*'|"(?:\\.|[^"\\])*"/g, "");
      if (!/^\[[^\]]*\]$/.test(unquoted)) return false;
    } else return false;
  }
  const matched = includesBase(yamlList(branchList), base);
  return key === "branches:" ? matched : !matched;
}

/**
 * Whether a workflow file runs for a PR branch, read from its top-level `on:` triggers: `pull_request` or
 * `pull_request_target`, or a `push` whose filters can match a feature branch (pushRunsOnBranches). Deploy-only
 * (`push: branches: [main]`), scheduled and manual workflows never report on a PR head, so they are not CI to wait for.
 */
export function runsOnPullRequests(text) {
  const { inline, block } = workflowHeader(text);
  const triggers = inline || block.join("\n");
  if (/\bpull_request(?:_target)?\b/.test(triggers)) return true;
  if (!/\bpush\b/.test(triggers)) return false;
  // A one-line flow mapping (`on: { push: { branches: [main] } }`) carries its filters inline; a list or string none.
  if (inline) {
    if (!inline.startsWith("{")) return true;
    const push = flowMapping(inline).push ?? "";
    return !push.startsWith("{") || pushRunsOnBranches(flowFilters(push));
  }
  const push = block.findIndex(line => /^\s+push\s*:/.test(line));
  if (push < 0) return true; // A list (- push) carries no filter.
  const value = block[push].replace(/^\s+push\s*:/, "").trim();
  if (value.startsWith("{")) return pushRunsOnBranches(flowFilters(value));
  // Block filters: `branches: [main]` on one line, or `branches:` followed by `- main` items.
  const indent = block[push].search(/\S/), filters = {};
  let key;
  for (const line of block.slice(push + 1)) {
    if (!line.trim()) continue;
    if (line.search(/\S/) <= indent) break;
    const item = /^\s*-\s*(.*)$/.exec(line), entry = /^\s*([\w-]+)\s*:(.*)$/.exec(line);
    if (item) { if (key) filters[key].push(...yamlList(item[1])); }
    else if (entry) filters[key = entry[1]] = yamlList(entry[2]);
  }
  return pushRunsOnBranches(filters);
}
