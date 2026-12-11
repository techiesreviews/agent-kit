#!/usr/bin/env bash
# Usage: bash-guard.sh < hook.json; reject unsafe agent Bash commands.
set -euo pipefail
# Only deliberate policy rejections exit 2; infrastructure errors allow the call.
trap 'exit 0' ERR
payload=$(cat)
command=$(jq -er 'select(.hook_event_name == "PreToolUse" and .tool_name == "Bash") | .tool_input.command | select(type == "string")' <<<"$payload" 2>/dev/null)
# The server hint names the project's own server helper: "servers" in scripts/agents/kit.json, else
# scripts/agents/port.sh where the project has one, else kit bg. Read only when a command could need it.
servers=''
if [[ $command == *setsid* ]]; then
  root=${CLAUDE_PROJECT_DIR:-$(git rev-parse --show-toplevel 2>/dev/null)} || root=''
  servers=$(jq -r '.servers | strings' "$root/scripts/agents/kit.json" 2>/dev/null) || servers=''
  if [[ -z $servers && -f $root/scripts/agents/port.sh ]]; then servers=scripts/agents/port.sh; fi
fi
servers=${servers:-scripts/agents/kit bg <name> -- <command>}
# ENVIRON, unlike awk -v, keeps backslashes in the hint as written.
reason=$(printf '%s\n' "$command" | KIT_SERVERS=$servers awk '
function base(s) { sub(/^.*\//, "", s); return s }
function reject(s) { if (!reason) reason = s }
# A later relative folder is joined to the one before it; an absolute one replaces it.
function within(dir, to) { return to ~ /^[\/~]/ || dir == "" ? to : dir "/" to }
# A folder the shell may or may not be in: the push check tries it beside the session and project folders.
function unsure(dir, to) { sub(/^UNSURE:/, "", dir); return "UNSURE:" within(dir, to) }
function value(word) { return substr(word, index(word, "=") + 1) }
function inspect(a, n, timed, depth, floor,    i,j,k,name,text,dir,gitdir) {
  if (a[1] == "done") loopDepth = loopDepth > floor ? loopDepth - 1 : floor
  i = 1
  # Common execution wrappers leave the following word as the command.
  while (i <= n) {
    if (a[i] ~ /^[A-Za-z_][A-Za-z_0-9]*=/) { if (a[i] ~ /^GIT_(DIR|WORK_TREE)=./) gitdir = value(a[i]); i++; continue }
    name = base(a[i])
    if (name == "while" || name == "until") loopDepth++
    if (name == "for" || name == "select") { loopDepth++; return 0 }
    if (name == "if" || name == "then" || name == "elif" || name == "else" || name == "do" || name == "while" || name == "until" || name == "{" || name == "!" || name == "time") {
      i++; continue
    }
    if (name == "timeout" || name == "gtimeout") {
      timed = 1; i++
      while (i <= n && a[i] ~ /^-/) {
        if (a[i] == "-k" || a[i] == "--kill-after" || a[i] == "-s" || a[i] == "--signal") i++
        i++
      }
      i++; continue
    }
    if (name == "setsid") {
      for (j = i + 1; j <= n; j++)
        if (a[j] ~ /server|vite|http\.server|playwright/)
          reject("start servers through " ENVIRON["KIT_SERVERS"])
      i++; while (i <= n && a[i] ~ /^-/) i++
      continue
    }
    if (name == "env" || name == "sudo" || name == "command" || name == "exec" || name == "nohup") {
      i++
      while (i <= n && (a[i] ~ /^-/ || a[i] ~ /^[A-Za-z_][A-Za-z_0-9]*=/)) {
        # env GIT_DIR=…, env -C or --chdir: the push may run in that folder.
        if (a[i] ~ /^GIT_(DIR|WORK_TREE)=./ || a[i] ~ /^--chdir=./) gitdir = value(a[i])
        if (a[i] == "-C" || a[i] == "--chdir") gitdir = a[i+1]
        if (a[i] == "-u" || a[i] == "--unset" || a[i] == "-C" || a[i] == "--chdir") i++
        i++
      }
      continue
    }
    if (name == "xargs" && pattern) {
      i++
      while (i <= n && a[i] ~ /^-/) {
        if (a[i] ~ /^-(I|n|P|L|s|E|d)$/ || a[i] ~ /^--(max-args|max-procs|max-lines|max-chars|eof|delimiter)$/) i++
        i++
      }
      continue
    }
    break
  }
  name = base(a[i])
  if (loopDepth > 0 && name == "sleep")
    reject("wait with scripts/agents/kit wait (pid, output or ci), not a sleep or pgrep -f loop")
  if (timed) {
    j = i
    if (name ~ /^(ba|da|z|k)?sh$/) {
      j++
      while (j <= n && a[j] ~ /^-/) j++
    }
    if (base(a[j]) == "port.sh" || base(a[j]) == "full-suite.sh")
      reject("run port.sh directly; wait for long runs through your CLI")
  }
  # The folder later commands run in, for the push check: cd here, git -C below.
  # A folder taken from the directory stack (cd -, popd, a bare pushd or pushd +N) is unknown, which the
  # push check treats like a variable. A cd in a pipeline or in the background runs in a subshell and
  # changes nothing; one after && or || may not run, so its folder is only possible.
  if ((name == "cd" || name == "pushd") && !subshell) {
    for (k = i + 1; k <= n && (a[k] ~ /^-[LPe@]+$/ || a[k] == "--"); k++) ;
    if (k > n) cwd = name == "cd" ? within(cwd, "~") : "$OLDPWD"
    else if (a[k] == "-" || (name == "pushd" && a[k] ~ /^[-+][0-9]+$/)) cwd = "$OLDPWD"
    else cwd = uncertain ? unsure(cwd, a[k]) : within(cwd, a[k])
  }
  if (name == "popd") cwd = "$OLDPWD"
  if (name == "export") for (k = i + 1; k <= n; k++) if (a[k] ~ /^GIT_(DIR|WORK_TREE)=./) exported = value(a[k])
  if (name == "git") {
    j = i + 1; dir = gitdir != "" ? unsure(cwd, gitdir) : exported != "" ? unsure(cwd, exported) : cwd
    while (j <= n && a[j] ~ /^-/) {
      if (a[j] == "-C") dir = within(dir, a[j+1])
      # Another repo named by --git-dir or --work-tree is possible too.
      if (a[j] ~ /^--(git-dir|work-tree)=./) dir = unsure(dir, value(a[j]))
      if (a[j] == "--git-dir" || a[j] == "--work-tree") dir = unsure(dir, a[j+1])
      if (a[j] == "-C" || a[j] == "-c" || a[j] == "--git-dir" || a[j] == "--work-tree" || a[j] == "--namespace" || a[j] == "--config-env") j++
      j++
    }
    if (a[j] == "stash" && a[j+1] != "list" && a[j+1] != "show")
      reject("commit work in progress on your own branch")
    # Pushes go back to the shell, which reads the settings and branches (awk runs no git).
    if (a[j] == "push") {
      text = "push\037" (dir == "" ? "." : dir)
      for (k = j + 1; k <= n; k++) text = text "\037" a[k]
      pushes[++pushCount] = text
    }
  }
  if (name == "pkill" || name == "killall")
    reject("kill your own PID or process group: kill -- -PGID")
  if (name == "pgrep") for (j = i + 1; j <= n; j++)
    if (a[j] == "--full" || a[j] ~ /^-[^-]*f/) {
      pattern = 1
      if (loopDepth > 0)
        reject("wait with scripts/agents/kit wait (pid, output or ci), not a sleep or pgrep -f loop")
    }
  if (pattern && name == "kill")
    reject("kill your own PID or process group: kill -- -PGID")
  if (name ~ /^(ba|da|z|k)?sh$/ || name == "eval") {
    for (j = i + 1; j <= n; j++) {
      if (name == "eval" || a[j] ~ /^-[^-]*c/) {
        text = ""
        k = name == "eval" ? j : j + 1
        if (name == "eval") for (; k <= n; k++) text = text " " a[k]
        else text = a[k]
        if (depth < 16) scan(text, timed, depth + 1)
        break
      }
    }
  }
  # A shell without -c or a script path executes its standard input.
  if (name ~ /^(ba|da|z|k)?sh$/) {
    for (j = i + 1; j <= n; j++) {
      if (a[j] ~ /^-[^-]*c/) return 0
      if (a[j] ~ /^-[^-]*s/) return timed ? 2 : 1
      if (a[j] == "--") return j == n ? (timed ? 2 : 1) : 0
      if (a[j] !~ /^-/) return 0
    }
    return timed ? 2 : 1
  }
  return 0
}
function substitutionEnd(s, start,    i,c,q,escaped,level) {
  level = 1
  for (i = start; i <= length(s); i++) {
    c = substr(s, i, 1)
    if (escaped) { escaped = 0; continue }
    if (c == "\\" && q != "\047") { escaped = 1; continue }
    if (q) { if (c == q) q = ""; continue }
    if (c == "\047" || c == "\"") { q = c; continue }
    if (c == "(") level++
    if (c == ")" && --level == 0) return i
  }
  return 0
}
function backtickEnd(s, start,    i,c,escaped) {
  for (i = start; i <= length(s); i++) {
    c = substr(s, i, 1)
    if (escaped) { escaped = 0; continue }
    if (c == "\\") { escaped = 1; continue }
    if (c == "`") return i
  }
  return 0
}
function expansions(s, depth,    i,c,end) {
  # In an unquoted heredoc, quote characters are data, not shell quotes.
  for (i = 1; i <= length(s); i++) {
    c = substr(s, i, 1)
    if (c == "\\" && substr(s, i + 1, 1) ~ /[\\$`\n]/) { i++; continue }
    end = 0
    if (c == "$" && substr(s, i + 1, 1) == "(" && substr(s, i + 2, 1) != "(") {
      end = substitutionEnd(s, i + 2)
      if (end && depth < 16) scan(substr(s, i + 2, end - i - 2), 0, depth + 1)
    } else if (c == "`") {
      end = backtickEnd(s, i + 1)
      if (end && depth < 16) scan(substr(s, i + 1, end - i - 1), 0, depth + 1)
    }
    if (end) i = end
  }
}
function nested(s, timed, depth, first,    opening) {
  opening = first ~ /^(while|until|for|select)$/
  if (opening) loopDepth++
  scan(s, timed, depth)
  if (opening) loopDepth--
}
function scan(s, timed, depth,    a,n,i,c,q,word,started,escaped,quoted,redirect,strip,end,line,hd,hq,hs,hcode,hdepth,hn,bound,j,code,body,input,ni,floor,saved,expect,skip,k,group,gn,outer,after,nxt,prv) {
  # Quotes belong to one argument. Thus literal commit -m strings are skipped;
  # shell -c arguments are scanned explicitly. Never execute the input.
  n = 0
  floor = loopDepth
  # A cd inside bash -c or $( … ) stays there.
  outer = cwd
  for (i = 1; i <= length(s) + 1; i++) {
    c = substr(s, i, 1)
    if (escaped) { if (c != "\n") word = word c; escaped = 0; continue }
    if (c == "\\" && q != "\047") { escaped = 1; started = 1; quoted = 1; continue }
    # Expansions execute even inside a double-quoted commit message.
    if (c == "$" && q != "\047" && substr(s, i + 1, 1) == "(" && substr(s, i + 2, 1) != "(") {
      end = substitutionEnd(s, i + 2)
      if (end && depth < 16) {
        nested(substr(s, i + 2, end - i - 2), 0, depth + 1, a[1])
        word = word "EXPANSION"; started = 1; i = end; continue
      }
    }
    if (c == "`" && q != "\047") {
      end = backtickEnd(s, i + 1)
      if (end && depth < 16) {
        nested(substr(s, i + 1, end - i - 1), 0, depth + 1, a[1])
        word = word "EXPANSION"; started = 1; i = end; continue
      }
    }
    if (q) {
      if (c == q) q = ""
      else word = word c
      continue
    }
    if (c == "\047" || c == "\"") { q = c; started = 1; quoted = 1; continue }
    if (c == "#" && !started) {
      while (i <= length(s) && substr(s, i, 1) != "\n") i++
      c = "\n"
    }
    # Arithmetic for headers are a list too, including their semicolons.
    if (c == "(" && a[1] == "for" && substr(s, i + 1, 1) == "(") {
      end = substitutionEnd(s, i + 1)
      if (end) {
        inspect(a, n, timed, depth, floor)
        expansions(substr(s, i + 2, end - i - 3), depth)
        delete a; n = 0; i = end; continue
      }
    }
    if (c == "<" || c == ">" || (c == "&" && substr(s, i + 1, 1) == ">")) {
      # Only an adjacent unquoted number is a file descriptor. Drop the
      # operator and its target, wherever they occur in the command.
      if (started) {
        if (redirect == 2) { hd[++hn] = word; hq[hn] = quoted; hs[hn] = strip }
        else if (redirect == 3) input[++ni] = word
        else if (!redirect && (quoted || word !~ /^[0-9]+$/)) a[++n] = word
      }
      word = ""; started = 0; quoted = 0
      redirect = 1; strip = 0
      if (c == "&") { i++; c = ">" }
      if (substr(s, i + 1, 1) == c) {
        i++
        if (c == "<") {
          if (substr(s, i + 1, 1) == "<") { i++; redirect = 3 }
          else {
            redirect = 2; strip = substr(s, i + 1, 1) == "-"
            if (strip) i++
          }
        }
      } else if (substr(s, i + 1, 1) ~ /[&|<>]/) i++
      continue
    }
    if (c == "" || c ~ /[ \t\r\n;&|()]/) {
      if (started) {
        if (redirect == 2) { hd[++hn] = word; hq[hn] = quoted; hs[hn] = strip }
        else if (redirect == 3) input[++ni] = word
        else if (!redirect) a[++n] = word
        word = ""; started = 0; quoted = 0; redirect = 0
      }
      if (c == "" || c ~ /[\n;&|()]/) {
        # Case patterns are words, not commands: after "case … in" or ";;", up to ")".
        if (expect && n && (a[1] == "esac" || c !~ /[)|]/)) expect = 0
        skip = expect && n
        if (expect && c == ")") expect = 0
        # Whether this command may not run (it follows && or || or a pipe) or runs in a subshell (it ends in | or &).
        nxt = substr(s, i + 1, 1); prv = substr(s, i - 1, 1)
        uncertain = after
        subshell = (c == "|" && nxt != "|" && prv != "|") || (c == "&" && nxt != "&" && prv != "&")
        code = skip ? 0 : inspect(a, n, timed, depth, floor)
        after = (c == "&" && (nxt == "&" || prv == "&")) || c == "|"
        # A ( … ) group runs in a subshell: a cd inside it ends with the group.
        if (c == "(" && !n) group[++gn] = cwd
        if (c == ")" && !skip && gn) cwd = group[gn--]
        for (k = 1; k < n && a[k] ~ /^(do|then|else|elif|\{|!)$/; k++) ;
        if (!skip && n && a[k] == "case") expect = c == "|" || (c != ")" && a[n] == "in")
        if (c == ";" && substr(s, i + 1, 1) ~ /[;&]/) expect = 1
        if (code && depth < 16) for (j = 1; j <= ni; j++) scan(input[j], timed || code == 2, depth + 1)
        delete input; ni = 0
        for (j = bound + 1; j <= hn; j++) { hcode[j] = code; hdepth[j] = loopDepth }
        bound = hn; delete a; n = 0
        if (c != "|" || substr(s, i + 1, 1) == "|") pattern = 0
        if (c == "|" && substr(s, i + 1, 1) == "|") i++
      }
      if (c == "\n" && hn) {
        for (j = 1; j <= hn; j++) {
          body = ""
          while (i < length(s)) {
            end = index(substr(s, i + 1), "\n")
            if (!end) end = length(s) - i + 1
            line = substr(s, i + 1, end - 1); i += end
            if (hs[j]) sub(/^\t+/, "", line)
            if (line == hd[j]) break
            body = body line "\n"
          }
          saved = loopDepth; loopDepth = hdepth[j]
          if (!hq[j]) expansions(body, depth)
          if (hcode[j] && depth < 16) scan(body, timed || hcode[j] == 2, depth + 1)
          loopDepth = saved
        }
        delete hd; delete hq; delete hs; delete hcode; delete hdepth; hn = 0; bound = 0
      }
      continue
    }
    word = word c; started = 1
  }
  loopDepth = floor
  if (depth) cwd = outer
}
{ source = source $0 "\n" }
END { scan(source, 0, 0); if (reason) print "reason\037" reason; for (i = 1; i <= pushCount; i++) print pushes[i] }
')
# A lone push: one plain git push (an optional -C folder, plain or in quotes) and nothing else, so the push the
# guard checks is the only thing the command does; a trailing 2>&1 is the one redirect allowed. Only a lone push
# may carry notes.
lone_push=''
plain_dir='[A-Za-z0-9._/~@+:-]+'
double_dir='"[^"$`\'$'\n'']*"'
single_dir="'[^'"$'\n'"]*'"
lone_shape='^[[:blank:]]*git([[:blank:]]+-C[[:blank:]]+('"$plain_dir|$double_dir|$single_dir"'))?[[:blank:]]+push([[:blank:]]+[A-Za-z0-9._/~@+:^-]+)*[[:space:]]*$'
shape=${command%' 2>&1'}
if [[ $shape =~ $lone_shape ]]; then lone_push=1; fi
# A push to the project's release branch (branches.release in scripts/agents/kit.json) puts it live
# without review. A landing branch that deploys on push is guarded by setting it as the release branch
# too (land equal to release). Prints the guarded branch a push would reach, else nothing.
guarded_target() {
  local dir=$1 folder named='' notes_here=''
  shift
  if [[ $dir == UNSURE:* ]]; then named=${dir#UNSURE:}; dir='$'; fi
  [[ $dir == '~' || $dir == '~/'* ]] && dir=$HOME${dir#'~'}
  [[ $dir == /* ]] || dir=$base/$dir
  # A folder named through a variable or $( … ), or one that is no repo (a failed cd leaves the shell
  # where it was), is checked as both the session's folder and its project folder.
  if [[ $dir != *'$'* && $dir != *EXPANSION* ]] && git -C "$dir" rev-parse --show-toplevel >/dev/null 2>&1; then
    # Only here, where the push's folder is certain, may a notes-only push go through (notes_only).
    notes_here=$lone_push
    guarded_in "$dir" "$@"
    return 0
  fi
  # The folder the command names, when the shell may be there (a cd after &&, GIT_DIR, --git-dir, env -C).
  if [[ -n $named && $named != *'$'* && $named != *EXPANSION* ]]; then
    [[ $named == '~' || $named == '~/'* ]] && named=$HOME${named#'~'}
    [[ $named == /* ]] || named=$base/$named
    named=${named%/}; named=${named%/.git}
  else
    named=''
  fi
  for folder in "$base" ${CLAUDE_PROJECT_DIR:+"$CLAUDE_PROJECT_DIR"} ${named:+"$named"}; do
    folder=$(guarded_in "$folder" "$@") || folder=''
    if [[ -n $folder ]]; then printf '%s' "$folder"; return 0; fi
  done
}
# The guarded branch a push reaches (see guarded_target), unless it carries only notes in a project that lists
# them (notes_only); when that project's notes were not let through, \036 and the reason follow the branch.
guarded_in() {
  local reached why
  reached=$(release_reached "$@") || reached=''
  [[ -n $reached ]] || return 0
  if why=$(notes_only "$1" "${reached%$'\035'}" "${@:2}"); then return 0; fi
  printf '%s' "$reached"
  if [[ -n $why ]]; then printf '\036%s' "$why"; fi
}
# The notes list (directPush.paths) of the kit.json on standard input, one glob per line; nothing when the
# list is missing, empty or holds anything but plain paths (no pathspec magic, no leading /, no ..). jq on
# Windows may end its lines with \r, hence the tr.
note_globs() {
  jq -r '.directPush.paths | if type == "array" and length > 0 and all(.[]; type == "string" and test("\\A[^/:!\\s][^\\r\\n]*\\z") and (contains("..") | not)) then .[] else empty end' 2>/dev/null | tr -d '\r'
}
# The first file the pushed range tip..head (notes_only's) changes within the pathspecs given: in the net change
# and in each commit (a merge by what differs from all its parents), with renames as a delete and an add, so a
# file counts by its old and its new path. Prints \001 when git cannot tell.
changed_in() {
  local out file
  for out in "$("${g[@]}" diff --name-only --no-renames --no-ext-diff --no-color "$tip" "$head" -- "$@" 2>/dev/null || printf '\001')" \
    "$("${g[@]}" log --name-only --format= --no-renames --full-history -c --no-color "$tip..$head" -- "$@" 2>/dev/null || printf '\001')"; do
    if [[ $out == *$'\001' ]]; then printf '\001'; return 0; fi
    while IFS= read -r file; do
      if [[ -n $file ]]; then printf '%s' "$file"; return 0; fi
    done <<<"$out"
  done
}
# Whether a push to the release branch carries only notes, in a project that lists them (directPush.paths in
# scripts/agents/kit.json, TOOLS-578). Succeeds only for a lone push of a commit on top of the remote's branch
# whose whole range changes only listed, plain files, none of them code, a script or a build file. Otherwise
# prints why the notes were not let through, or nothing in a project without a list. Every step that fails
# refuses: the hook lets a call through on its own errors (the ERR trap at the top), never here.
notes_only() {
  local dir=$1 release=$2 root arg remote='' refspec='' src tip='' head listed glob meta file mode out flag pair summary
  local grafts extras kit=scripts/agents/kit.json lines=0 same=''
  local -a globs=() keep=(':(top)') fields=() g=() code=() wait=()
  shift 2
  local cut="Only notes may go straight to \`$release\` here;"
  local lone="Notes go straight to \`$release\` only by a lone \`git push <remote> <branch>\`, without force, other options or other commands."
  local unread="The guard could not read what this push changes, so notes were not let through."
  local bad="The notes list (directPush.paths in $kit) is not a non-empty list of plain paths, so notes were not let through; \`scripts/agents/kit doctor\` names what is wrong."
  local split="Notes go straight to \`$release\` only in a project that lands on it (branches.land equal to branches.release); here they go through \`kit pr\`."
  # A project that lands on its release branch: elsewhere a note pushed to it would be a change the landing branch lacks.
  # `direct` alone is not enough (a broken dev/main setting may say it); a valid one implies land equal to release.
  local lands='(.branches // {}) as $b | $b.land != null and $b.land == $b.release'
  root=$(git -C "$dir" rev-parse --show-toplevel 2>/dev/null) || return 1
  # The checkout's list only opts in; the list that counts is the one on the remote's branch (below).
  listed=$(note_globs <"$root/$kit" 2>/dev/null) || listed=''
  if [[ -z $listed ]]; then
    if jq -e 'has("directPush")' <"$root/$kit" >/dev/null 2>&1; then printf '%s' "$bad"; fi
    return 1
  fi
  if ! jq -e "$lands" <"$root/$kit" >/dev/null 2>&1; then printf '%s' "$split"; return 1; fi
  # notes_here: set by guarded_target for a lone push in a folder it is sure of.
  if [[ -z ${notes_here-} ]]; then printf '%s' "$lone"; return 1; fi
  for arg; do
    case $arg in
      -u|--set-upstream|-q|--quiet|-v|--verbose|--progress|--no-progress) ;;
      -*) printf '%s' "$lone"; return 1 ;;
      *)
        if [[ -z $remote ]]; then remote=$arg
        elif [[ -z $refspec ]]; then refspec=$arg
        else printf '%s' "$lone"; return 1
        fi ;;
    esac
  done
  if [[ ! $remote =~ ^[A-Za-z0-9._][A-Za-z0-9._-]*$ || -z $refspec || $refspec == [+:]* || $refspec == *[*\$]* || $refspec == *EXPANSION* ]]; then
    printf '%s' "$lone"; return 1
  fi
  src=${refspec%%:*}
  local behind="Notes go straight to \`$release\` only on top of the remote's \`$release\`: run \`git fetch $remote\` and rebase first."
  # Settings that change what diff and log print are pinned, so the lists read the same on every machine;
  # replace refs are ignored, so every check reads the commits the push really sends.
  g=(git --no-replace-objects -C "$root" -c core.quotePath=false -c log.showSignature=false -c diff.relative=false -c diff.ignoreSubmodules=none)
  # Grafts (info/grafts) rewrite a commit's parents for every reader and could hide commits from the checks.
  grafts=$("${g[@]}" rev-parse --git-path info/grafts 2>/dev/null) || grafts=''
  [[ -z $grafts || $grafts == /* || $grafts == [A-Za-z]:* ]] || grafts=$root/$grafts
  if [[ -z $grafts ]]; then printf 'The guard could not check this checkout for grafts, so notes were not let through.'; return 1; fi
  if [[ -e $grafts ]]; then
    printf 'This checkout has grafts (info/grafts) that can hide commits, so notes were not let through.'
    return 1
  fi
  head=$("${g[@]}" rev-parse --verify --quiet "$src^{commit}" 2>/dev/null) || head=''
  if [[ -z $head ]]; then printf '%s' "$lone"; return 1; fi
  # The remote's branch as the remote has it now (tip), asked by a dry run of this very push: a tracking ref
  # in this checkout could be set to anything. A ' ' line (a fast-forward) names the remote's commit, which
  # git has then found here and below the pushed one. No prompts, hooks or signing; at most 30 seconds.
  if command -v timeout >/dev/null 2>&1; then wait=(timeout 30); fi
  out=$(GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never ${wait[@]+"${wait[@]}"} "${g[@]}" -c core.abbrev=no -c push.gpgSign=false \
    -c push.recurseSubmodules=no push --dry-run --porcelain --no-verify "$remote" "$refspec" </dev/null 2>/dev/null) || true
  while IFS=$'\t' read -r flag pair summary; do
    [[ $pair == *":refs/heads/$release" ]] || continue
    lines=$((lines + 1))
    case $flag in
      '=') same=1 ;;
      ' ')
        if [[ $summary =~ ^([0-9a-f]{40}|[0-9a-f]{64})\.\.([0-9a-f]{40}|[0-9a-f]{64})$ && ${BASH_REMATCH[2]} == "$head" ]]; then
          tip=${BASH_REMATCH[1]}
        fi ;;
      '*') printf 'The remote `%s` has no `%s` yet, so notes were not let through.' "$remote" "$release"; return 1 ;;
      *) printf '%s' "$behind"; return 1 ;;
    esac
  done <<<"$out"
  # One answer only: a remote with several push addresses answers once per address, and an address already up
  # to date says nothing about what the others would get.
  if [[ $lines != 1 ]] || [[ -z $same && -z $tip ]]; then
    printf 'The guard could not ask `%s` where its `%s` is, so notes were not let through.' "$remote" "$release"
    return 1
  fi
  [[ -z $same ]] || return 0
  if ! "${g[@]}" merge-base --is-ancestor "$tip" "$head" 2>/dev/null; then printf '%s' "$behind"; return 1; fi
  listed=$("${g[@]}" show "$tip:$kit" 2>/dev/null | note_globs) || listed=''
  if [[ -z $listed ]]; then
    if "${g[@]}" show "$tip:$kit" 2>/dev/null | jq -e 'has("directPush")' >/dev/null 2>&1; then printf '%s' "$bad"
    else printf 'The notes list (directPush.paths in %s) counts only once it is on `%s/%s`; land it with kit pr first.' "$kit" "$remote" "$release"
    fi
    return 1
  fi
  if ! "${g[@]}" show "$tip:$kit" 2>/dev/null | jq -e "$lands" >/dev/null 2>&1; then printf '%s' "$split"; return 1; fi
  while IFS= read -r glob; do globs+=("$glob"); done <<<"$listed"
  # The rulebook extras (rulebookExtras) pick the builder and reviewer models: never a note, whatever their name.
  extras=$("${g[@]}" show "$tip:$kit" 2>/dev/null | jq -r '.rulebookExtras | strings' 2>/dev/null | tr -d '\r') || extras=''
  # The rulebook takes the path from the top folder or absolute: an absolute one inside the checkout is made
  # relative (Windows folders ignore case, so the checkout's folder is matched without it). A path the guard
  # cannot place as a plain one inside the checkout keeps notes out rather than leave the extras unguarded.
  local place="The rulebook extras path (rulebookExtras in $kit) is not a plain path inside this checkout, so notes were not let through."
  extras=${extras//\\//}
  if [[ $extras == /* || $extras == [A-Za-z]:/* ]]; then
    if [[ $(printf '%s' "$extras" | tr 'A-Z' 'a-z') == "$(printf '%s/' "$root" | tr 'A-Z' 'a-z')"* ]]; then
      extras=${extras:${#root}+1}
    else
      printf '%s' "$place"; return 1
    fi
  fi
  extras=${extras#./}
  if [[ $extras == ../* || $extras == .. || $extras == ./* || $extras == */../* || $extras == */.. || $extras == */./* || $extras == */. || $extras == *//* ]]; then
    printf '%s' "$place"; return 1
  fi
  if [[ -n $extras ]]; then
    file=$(changed_in ":(top,icase,literal)$extras")
    if [[ $file == $'\001' ]]; then printf '%s' "$unread"; return 1; fi
    if [[ -n $file ]]; then
      printf '%s `%s` is the rulebook extras (rulebookExtras), which pick the builder and reviewer models.' "$cut" "$file"
      return 1
    fi
  fi
  # A link, a submodule or an executable file is not a note, whatever its name: every mode in the range
  # (old and new, each commit and the net change) is a plain file's or none.
  for out in "$("${g[@]}" diff --raw --no-renames --no-ext-diff --no-abbrev --no-color "$tip" "$head" 2>/dev/null || printf '\001')" \
    "$("${g[@]}" log --raw --format= --no-renames --full-history -c --no-abbrev --no-color "$tip..$head" 2>/dev/null || printf '\001')"; do
    if [[ $out == *$'\001' ]]; then printf '%s' "$unread"; return 1; fi
    while IFS=$'\t' read -r meta file; do
      [[ $meta == :* ]] || continue
      read -r -a fields <<<"${meta//:/}"
      for mode in "${fields[@]}"; do
        if [[ $mode =~ ^[0-7]{6}$ && $mode != 100644 && $mode != 000000 ]]; then
          printf '%s `%s` is a link, a submodule or an executable file.' "$cut" "$file"
          return 1
        fi
      done
    done <<<"$out"
  done
  # Code, scripts and build files by name, whatever the list says (case ignored, as on Windows and macOS); then
  # anything off the list. Other kinds of file are kept out only by a list that names what it means.
  code=(":(glob,icase)**/*."{js,mjs,cjs,ts,mts,cts,tsx,jsx,py,sh,bash,zsh,ps1,psm1,bat,cmd,vbs,rb,go,rs,php,pl,lua,java,kt,swift,c,h,cc,cpp,cs,html,htm,vue,svelte}
    ":(glob,icase)**/"{scripts,automations,hooks,tests}"/**" ':(glob,icase)**/'{kit.json,package.json,package-lock.json,npm-shrinkwrap.json,Makefile,Dockerfile}
    ':(glob)**/.*' ':(glob)**/.*/**')
  file=$(changed_in "${code[@]}")
  if [[ $file == $'\001' ]]; then printf '%s' "$unread"; return 1; fi
  if [[ -n $file ]]; then printf '%s `%s` is code, a script or a build file.' "$cut" "$file"; return 1; fi
  for glob in "${globs[@]}"; do keep+=(":(exclude,glob)$glob"); done
  file=$(changed_in "${keep[@]}")
  if [[ $file == $'\001' ]]; then printf '%s' "$unread"; return 1; fi
  if [[ -n $file ]]; then printf '%s `%s` is not on the notes list (directPush.paths in %s).' "$cut" "$file" "$kit"; return 1; fi
  return 0
}
release_reached() {
  local dir=$1 root release current arg mark='' remote='' all=0 skip=0 tag=0 tags=0 dst upstream
  local -a refs=() dsts=()
  shift
  root=$(git -C "$dir" rev-parse --show-toplevel 2>/dev/null) || return 0
  release=$(jq -r '.branches.release | strings' "$root/scripts/agents/kit.json" 2>/dev/null) || return 0
  [[ -n $release ]] || return 0
  # A direct project (branches.direct) has no release step; its branch is printed with a trailing \035 so the refusal can say so.
  if [[ $(jq -r '.branches.direct // false' "$root/scripts/agents/kit.json" 2>/dev/null) == true ]]; then mark=$'\035'; fi
  for arg; do
    if (( skip )); then skip=0; continue; fi
    case $arg in
      --dry-run) return 0 ;;
      --repo|--push-option|-o|--receive-pack|--exec) skip=1 ;;
      -o*) ;;
      --all|--mirror|--branches) all=1 ;;
      --tags) tags=1 ;;
      --*) ;;
      -*) [[ $arg =~ ^-[a-zA-Z0-9]*n[a-zA-Z0-9]*$ ]] && return 0 ;;
      *) if [[ -z $remote ]]; then remote=$arg; else refs+=("$arg"); fi ;;
    esac
  done
  if (( all )); then printf '%s%s' "$release" "$mark"; return 0; fi
  current=$(git -C "$dir" symbolic-ref -q --short HEAD 2>/dev/null) || current=''
  # --tags alone pushes tags only.
  if (( ! ${#refs[@]} && ! tags )); then
    # No refspec: where push.default and the upstream send the current branch.
    dst=$(git -C "$dir" rev-parse --symbolic-full-name '@{push}' 2>/dev/null) || dst=''
    dsts=("${dst#refs/remotes/*/}")
  fi
  for arg in "${refs[@]}"; do
    if (( tag )); then tag=0; continue; fi
    if [[ $arg == tag ]]; then tag=1; continue; fi
    arg=${arg#+}
    # A lone colon pushes every branch that exists on both sides.
    if [[ $arg == : ]]; then printf '%s%s' "$release" "$mark"; return 0; fi
    if [[ $arg == *:* ]]; then dst=${arg#*:}; [[ -n $dst ]] || dst=${arg%%:*}; else dst=$arg; fi
    # A destination from a variable or $( … ) is taken as the current branch and where it pushes.
    if [[ $dst == *'$'* || $dst == *EXPANSION* ]]; then
      upstream=$(git -C "$dir" rev-parse --symbolic-full-name '@{push}' 2>/dev/null) || upstream=''
      dsts+=("$current" "${upstream#refs/remotes/*/}")
      continue
    fi
    [[ $dst == HEAD || $dst == @ ]] && dst=$current
    # A named branch without a destination goes where push.default sends it (its upstream with "upstream").
    if [[ $arg != *:* && $arg != HEAD && $arg != @ ]]; then
      upstream=$(git -C "$dir" rev-parse --symbolic-full-name "${arg#refs/heads/}@{push}" 2>/dev/null) || upstream=''
      dsts+=("${upstream#refs/remotes/*/}")
    fi
    case $dst in
      refs/heads/*) dst=${dst#refs/heads/} ;;
      # A wildcard such as refs/*:refs/* takes branches along.
      refs/*) [[ $dst == *'*'* && refs/heads/$release == $dst ]] && dsts+=("$release"); continue ;;
    esac
    dsts+=("$dst")
  done
  for dst in "${dsts[@]}"; do
    # Unquoted on the right, so a wildcard refspec (refs/heads/*) matches too.
    if [[ -n $dst && $release == $dst ]]; then printf '%s%s' "$release" "$mark"; return 0; fi
  done
}
base=''
refusal=''
while IFS=$'\037' read -r -a fields; do
  if [[ ${fields[0]-} == reason ]]; then refusal=${fields[1]-}; break; fi
  [[ ${fields[0]-} == push ]] || continue
  # The session's folder, read only when a command pushes.
  if [[ -z $base ]]; then
    base=$(jq -r '.cwd | strings' <<<"$payload" 2>/dev/null) || base=''
    base=${base:-${CLAUDE_PROJECT_DIR:-$PWD}}
  fi
  branch=$(guarded_target "${fields[@]:1}") || branch=''
  if [[ -n $branch ]]; then
    # Why a project's notes list did not let this push through (notes_only), after \036.
    why=''
    if [[ $branch == *$'\036'* ]]; then why=${branch#*$'\036'}; branch=${branch%%$'\036'*}; fi
    direct=''
    if [[ $branch == *$'\035' ]]; then branch=${branch%$'\035'}; direct=1; fi
    if [[ -n $direct ]]; then
      refusal="Pushing straight to \`$branch\` puts it live without review. Land it with \`scripts/agents/kit pr --ticket <ticket>\` (this project lands directly on \`$branch\`; there is no release step)."
    else
      refusal="Pushing straight to \`$branch\` puts it live without review. Land it with \`scripts/agents/kit pr --ticket <ticket>\` (or \`kit pr --release --base $branch\` for a release)."
    fi
    refusal="$refusal${why:+ $why}"
    break
  fi
done <<<"$reason"
if [[ -n $refusal ]]; then
  printf '%s\n' "$refusal" >&2
  exit 2
fi
