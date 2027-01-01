// Anchors name a value. A reference to another value is not a literal
// branch glob, so an unresolved alias cannot make a check mandatory.
const withoutAnchor = text => text.trim().replace(/^&[^\s,{}[\]]+(?=\s|$)\s*/, "");
const alias = Symbol("alias");

/** A YAML list or scalar as plain strings: `[main, 'dev']`, `main`, or nothing. */
const yamlList = value => {
  const text = withoutAnchor(value);
  const items = text.startsWith("[") ? text.replace(/^\[|\]$/g, "").split(",") : text ? [text] : [];
  return items.map(withoutAnchor).map(item =>
    /^\*[^\s,{}[\]]+$/.test(item) ? alias : item.replace(/^(["'])(.*)\1$/, "$2")
  ).filter(Boolean);
};

/** The top-level `key: value` pairs of a one-line YAML flow mapping (`{ push: { branches: [main] } }`), values as text. */
function flowMapping(text) {
  const entries = {};
  let depth = 0, part = "";
  for (const char of `${text.trim().replace(/^\{|\}$/g, "")},`) {
    if (char === "," && depth === 0) {
      const entry = /^\s*["']?([\w-]+)["']?\s*(?::([\s\S]*))?$/.exec(part);
      if (entry) entries[entry[1]] = withoutAnchor(entry[2] ?? "");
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
 * Only a `branches` list of plain names (`main`, `release/v1`: no `*`, `?`, `+`, `[` or `!`) can rule out an unlisted PR branch;
 * `branches-ignore` and `paths` filters may match it. A tag filter with no branch filter runs for tags only,
 * as GitHub skips the branch pushes then.
 */
function pushRunsOnBranches(filters, branch) {
  // An empty `branches: []` names nothing to rule out, so it may run: waiting is the safe answer.
  if (filters.branches) return !filters.branches.length || filters.branches.includes(branch) || filters.branches.includes(alias) || filters.branches.some(name => /[*?+[!]/.test(name));
  if (filters["branches-ignore"]) return true;
  return !filters.tags && !filters["tags-ignore"];
}

const flowFilters = text => Object.fromEntries(Object.entries(flowMapping(text)).map(([key, value]) => [key, yamlList(value)]));

function workflowHeader(text) {
  // An anchor names a value without changing which event it declares.
  const lines = text.split(/\r?\n/).map(line => line
    .replace(/\s+#.*$|^#.*$/, "")
    .replace(/^(\s*(?:["']?[\w-]+["']?\s*:|-)?\s*)&[^\s,{}[\]]+(?=\s|$)\s*/, "$1")
    .trimEnd());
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
      block.push(value(line));
    }
    const first = block[0]?.trim();
    if (first && (/^[[{]/.test(first) || (!first.includes(":") && !first.startsWith("-")))) inline = first;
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

function requiredForBase(filters, base) {
  const events = ["opened", "synchronize", "reopened"];
  return Object.entries(filters).every(([key, values]) => {
    if (values.includes(alias)) return false;
    if (key === "types") return events.every(event => values.includes(event));
    if (key === "branches") return includesBase(values, base);
    if (key === "branches-ignore") return !includesBase(values, base);
    return false;
  });
}

// No entry means the event is absent. An empty mapping runs without filters.
function inlineFilters(value) {
  if (value === undefined) return;
  if (value === "" || value === "null" || value === "~") return {};
  return value.startsWith("{") && value.endsWith("}") ? flowFilters(value) : { unreadable: [] };
}

function eventFilters({inline, block}, event) {
  if (inline.startsWith("{")) return inlineFilters(flowMapping(inline)[event]);
  if (inline) return yamlList(inline).includes(event) ? {} : undefined;
  if (block[0]?.trim().startsWith("-")) {
    return block.some(line => yamlList(line.trim().slice(1)).includes(event)) ? {} : undefined;
  }
  const pair = /^\s*["']?([\w-]+)["']?\s*:\s*(.*)$/;
  const indent = block[0]?.search(/\S/);
  const index = block.findIndex(line => line.search(/\S/) === indent && pair.exec(line)?.[1] === event);
  if (index < 0) return;
  const value = pair.exec(block[index])[2].trim();
  if (value) return inlineFilters(value);
  const settings = {};
  let key;
  for (const line of block.slice(index + 1)) {
    if (line.search(/\S/) <= block[index].search(/\S/)) break;
    const entry = pair.exec(line);
    if (entry) {
      key = entry[1];
      settings[key] = yamlList(entry[2]);
    } else if (key && /^\s*-\s+/.test(line)) {
      settings[key].push(...yamlList(line.trim().slice(1)));
    } else return { unreadable: [] };
  }
  return settings;
}

// Pull requests filter the destination. Push checks filter the source.
// Do not require a report when a path or a special event may skip it.
export function expectedWorkflow(text, base, branch) {
  const header = workflowHeader(text);
  const pr = eventFilters(header, "pull_request");
  if (pr && requiredForBase(pr, base)) return true;
  const push = eventFilters(header, "push");
  return Boolean(branch && push && requiredForBase(push, branch));
}

// A deploy-only push, a schedule or a manual trigger has no run on a PR head.
export function runsOnPullRequests(text, branch) {
  const header = workflowHeader(text);
  if (eventFilters(header, "pull_request") || eventFilters(header, "pull_request_target")) return true;
  const push = eventFilters(header, "push");
  return Boolean(push && pushRunsOnBranches(push, branch));
}
