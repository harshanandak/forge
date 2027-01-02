const heredocPattern = /<<(-?)[ \t]*(?:'([^']*)'|"([^"]*)"|([^\s;&|<>()]+))/y;
const maxHeredocDepth = 32;
function createBudget(length) {
  return { remaining: length * 16 + 10_000, exceeded: false };
}
function spend(budget, amount) {
  if (!budget || amount <= 0) return true;
  if (budget.exceeded || amount > budget.remaining) {
    budget.remaining = 0;
    budget.exceeded = true;
    return false;
  }
  budget.remaining -= amount;
  return true;
}
function readSegments(text, body = false, depth = 0, budget = undefined) {
  const result = [];
  let words = body ? [{ text: "echo", expanded: "" }] : [],
    word = "",
    expanded = "",
    started = false,
    quote = body ? '"' : "";
  let start = 0,
    i = 0;
  const frames = [];
  const heredocs = [];
  const flushWord = () => {
    if (started) words.push({ text: word, expanded, start, end: i });
    word = expanded = "";
    started = false;
  };
  const flush = () => {
    flushWord();
    if (words.length) result.push(words);
    words = [];
  };
  const enter = (close) => {
    frames.push({ close, quote, words, word, expanded, started, start, body });
    words = [];
    word = expanded = quote = "";
    started = false;
    body = false;
  };
  const leave = () => {
    flush();
    ({ quote, words, word, expanded, started, start, body } = frames.pop());
    word += "$()";
    expanded += " ";
    started = true;
  };
  for (; i < text.length; i++) {
    if (!started) start = i;
    const c = text[i],
      next = text[i + 1];
    if (
      c === "\\" &&
      quote !== "'" &&
      (!quote || (body ? /[\\$`\n]/ : /["\\$`\n]/).test(next ?? ""))
    ) {
      if (next === "\n") {
        i++;
        continue;
      }
      started = true;
      word += next ?? "\\";
      expanded += " ";
      i++;
      continue;
    }
    if (quote === "'") {
      if (c === quote) {
        quote = "";
        expanded += " ";
      } else word += c;
      continue;
    }
    if (c === "$" && next === "(") {
      enter(")");
      i++;
      continue;
    }
    if (c === "`") {
      if (frames.at(-1)?.close === "`") leave();
      else enter("`");
      continue;
    }
    if (!quote && c === "(") {
      enter(")");
      continue;
    }
    if (!quote && c === ")") {
      if (frames.at(-1)?.close === ")") leave();
      else flush();
      continue;
    }
    if (!body && c === quote) {
      quote = "";
      expanded += " ";
      continue;
    }
    if (!quote && (c === "'" || c === '"')) {
      quote = c;
      expanded += " ";
      started = true;
      continue;
    }
    if (!quote && c === "#" && !started) {
      while (i < text.length && text[i] !== "\n") i++;
      i--;
      continue;
    }
    if (!quote && /[;&|\n]/.test(c)) {
      flush();
      if (c === "\n") {
        for (const [delimiter, tabs, quoted] of heredocs) {
          if (!quoted && depth >= maxHeredocDepth) {
            if (budget) budget.exceeded = true;
            return result;
          }
          const bodyStart = i + 1;
          let bodyEnd = bodyStart;
          let line;
          let hasCr = false;
          let lines = !quoted && tabs ? [] : undefined;
          let linesLen = 0;
          do {
            const end = text.indexOf("\n", i + 1);
            const rawEnd = end < 0 ? text.length : end;
            const cr = rawEnd > i + 1 && text[rawEnd - 1] === "\r";
            const lineEnd = cr ? rawEnd - 1 : rawEnd;
            if (cr) hasCr = true;
            line = text.slice(i + 1, lineEnd);
            i = rawEnd;
            if (tabs) line = line.replace(/^\t+/, "");
            if (line !== delimiter) {
              if (lines) {
                linesLen += line.length + (lines.length ? 1 : 0);
                if (budget && linesLen > budget.remaining) {
                  budget.remaining = 0;
                  budget.exceeded = true;
                  return result;
                }
                lines.push(line);
              }
              bodyEnd = lineEnd;
            }
          } while (line !== delimiter && i < text.length);
          if (!quoted) {
            let bodyText;
            if (lines) {
              bodyText = lines.join("\n");
            } else {
              if (!spend(budget, bodyEnd - bodyStart)) return result;
              bodyText = hasCr
                ? text.slice(bodyStart, bodyEnd).replace(/\r\n/g, "\n")
                : text.slice(bodyStart, bodyEnd);
            }
            if (lines && !spend(budget, bodyText.length)) return result;
            for (const segment of readSegments(
              bodyText,
              true,
              depth + 1,
              budget,
            ))
              result.push(segment);
            if (budget?.exceeded) return result;
          }
        }
        heredocs.length = 0;
      }
      continue;
    }
    if (!quote && c === "<" && next === "<") {
      heredocPattern.lastIndex = i;
      const doc = heredocPattern.exec(text);
      if (doc) {
        flushWord();
        heredocs.push([
          doc[2] ?? doc[3] ?? doc[4].replace(/\\(.)/g, "$1"),
          doc[1] === "-",
          /['"\\]/.test(doc[0]),
        ]);
        i += doc[0].length - 1;
        continue;
      }
    }
    if (!quote && /[<>]/.test(c)) {
      if (/^\d+$/.test(word)) {
        word = "";
        started = false;
      }
      flushWord();
      words.push({ text: c, expanded: "" });
      if (next === c) i++;
      continue;
    }
    if (!quote && /\s/.test(c)) {
      flushWord();
      continue;
    }
    started = true;
    word += c;
    expanded += c;
  }
  flush();
  return result;
}
export function segments(text, body = false) {
  const budget = createBudget(text.length);
  const result = readSegments(text, body, 0, budget);
  if (budget.exceeded) throw new Error("Command exceeded guard limits");
  return result;
}
const basename = (word) => (word ?? "").split(/[\\/]/).pop().toLowerCase();
const name = (word) => basename(word).replace(/\.exe$/, "");
const assignment = (word) => /^[A-Za-z_][\w]*=/.test(word ?? "");
const secret = (word) =>
  /^[A-Z_][A-Z0-9_]*$/.test(word) &&
  /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CRED|(?:^|_)(?:SESSION_COOKIE|DATABASE_URL|CONNECTION_STRING)$/.test(
    word,
  );
const secretExpansion = (text) =>
  [
    ...text
      .replace(/\$\{[A-Za-z_]\w*:?\+|\$\{#[A-Za-z_]\w*\}/g, "")
      .matchAll(/\$\{?([A-Za-z_]\w*)/g),
  ].some((match) => secret(match[1]));
function trimSuffix(value, chars) {
  let end = value.length;
  while (end && chars.includes(value[end - 1])) end--;
  return value.slice(0, end);
}
function normalizePath(word, platform) {
  const win = platform === "win32";
  const slashed = word.replaceAll("\\", "/");
  const value = win ? slashed.replace(/^[a-z]:(?!\/)/i, "") : slashed;
  const root = value.match(win ? /^(?:[a-z]:)?\//i : /^\//)?.[0] ?? "";
  const parts = [];
  for (const part of value.slice(root.length).split("/")) {
    if (part === "..") {
      if (parts.length && parts.at(-1) !== "..") parts.pop();
      else if (!root) parts.push(part);
    } else if (part && part !== ".") parts.push(part);
  }
  const clean = (part) => {
    if (part === "..") return part;
    const colon = part.indexOf(":");
    return trimSuffix(colon < 0 ? part : part.slice(0, colon), ". ");
  };
  return root + (win ? parts.map(clean).filter(Boolean) : parts).join("/");
}
function secretPath(word, platform) {
  const path = normalizePath(word, platform),
    base = basename(path);
  return (
    (/^\.env(?:\.|$)/i.test(base) &&
      !/\.(example|sample|template|dist)$/i.test(base)) ||
    /^(id_rsa|id_ed25519|id_ecdsa|id_dsa|credentials|credentials\.json|\.credentials\.json|\.git-credentials|\.netrc|\.npmrc|\.pypirc|\.envrc)$/i.test(
      base,
    ) ||
    (/^id_(?:rsa|ed25519)_/i.test(base) && !/\.pub$/i.test(base)) ||
    /\.(pem|p12|pfx|key)$/i.test(base) ||
    /(?:^|\/)(?:\.codex\/auth\.json|\.docker\/config\.json|\.kube\/config|\.config\/gh\/hosts\.yml)$/i.test(
      path,
    ) ||
    /\/proc\/[^/]+\/environ$/i.test(path)
  );
}
function normalized(path, platform) {
  path = path.replaceAll("\\", "/").replace(/^\/([a-z])(?=\/|$)/i, "$1:");
  let end = path.length;
  while (end > 0) {
    if (path[end - 1] === "/") end--;
    else if (
      end >= 2 &&
      path[end - 2] === "/" &&
      (path[end - 1] === "*" || path[end - 1] === ".")
    )
      end -= 2;
    else break;
  }
  path = path.slice(0, end);
  return platform === "win32" ? path.toLowerCase() : path;
}
function rootOrHome(value, device) {
  return (
    value === "" ||
    /^[a-z]:$/i.test(value) ||
    /^~[^/]*$/.test(value) ||
    /^\$(?:HOME|\{HOME\})$/i.test(value) ||
    device.homes.includes(value)
  );
}
function readerFiles(cmd, args, inputs) {
  const files = [...inputs];
  const values = {
    grep: /^(?:-[efmABCdD]|--(?:regexp|file|max-count|after-context|before-context|context|group-separator|include|exclude|exclude-from|exclude-dir|label|binary-files|devices|directories))$/,
    rg: /^(?:-[efgtTmABCMjErd]|--(?:regexp|file|glob|iglob|type|type-not|type-add|type-clear|max-count|after-context|before-context|context|context-separator|max-columns|threads|encoding|max-depth|maxdepth|max-filesize|ignore-file|replace|sort|sortr|color|colors|engine|pre|pre-glob|path-separator|dfa-size-limit|regex-size-limit|field-context-separator|field-match-separator|generate|hostname-bin|hyperlink-format))$/,
    jq: /^(?:-L|--(?:library-path|arg|argjson|rawfile|slurpfile|indent))$/,
    awk: /^(?:-[vF]|--(?:assign|field-separator))$/,
    cut: /^(?:-[bcdf]|--(?:bytes|characters|delimiter|fields|output-delimiter))$/,
  }[/^(egrep|fgrep)$/.test(cmd) ? "grep" : cmd];
  let pattern =
    !/^(grep|egrep|fgrep|rg|awk|sed|jq)$/.test(cmd) ||
    (cmd === "rg" && args.includes("--files")) ||
    (cmd !== "jq" &&
      args.some((arg) =>
        /^(?:-[ef]|--(?:regexp|expression|file)(?:=|$))/.test(arg),
      ));
  let options = true;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (options && arg === "--") {
      options = false;
      continue;
    }
    if (options && arg.startsWith("-")) {
      if (
        (cmd === "jq"
          ? /^(?:-f|--from-file(?:=|$))/
          : /^(?:-f|--file(?:=|$))/
        ).test(arg)
      ) {
        const attached = arg.replace(/^(?:-f|--(?:file|from-file)=)/, "");
        files.push(attached === arg || arg === "-f" ? args[++i] : attached);
        pattern = true;
      } else if (
        cmd !== "jq" &&
        /^(?:-e|--(?:regexp|expression)(?:=|$))/.test(arg)
      ) {
        if (/^(?:-e|--regexp|--expression)$/.test(arg)) i++;
        pattern = true;
      } else if (cmd === "jq" && /^--(?:rawfile|slurpfile)$/.test(arg)) {
        files.push(args[i + 2]);
        i += 2;
      } else if (values?.test(arg))
        i +=
          cmd === "jq" && /^--(?:arg|argjson|rawfile|slurpfile)$/.test(arg)
            ? 2
            : 1;
      continue;
    }
    if (pattern) files.push(arg);
    else pattern = true;
  }
  return files.filter((file) => file !== undefined);
}

const windowsShell = /^(cmd|pwsh|powershell)$/;
function windowsRule(text, device, depth, budget, cmd) {
  if (!spend(budget, 2 * (text.length + 1))) return "unreadable";
  if (!cmd) return scanWindows(text, device, depth, budget);
  const args = text.trim();
  const prefix =
    cmd === "cmd"
      ? /^(?:\/\S+\s+)*?\/[ck]\s+/i
      : /^(?:-(?!(?:c|command)\s)(?:(?:ep|ex(?:e(?:c(?:u(?:t(?:i(?:o(?:n(?:p(?:o(?:l(?:i(?:c(?:y)?)?)?)?)?)?)?)?)?)?)?)?)?|windowstyle|w|version|v|inputformat|if|outputformat|of|workingdirectory|wd|configurationname|settingsfile)\s+(?:"[^"]*"|'[^']*'|\S+)|\S+)\s+)*(?:-(?:c|command)\s+)?/i;
  const match = prefix.exec(args);
  if (!match) return;
  const rest = args.slice(match[0].length);
  if (depth >= 3) return "unreadable";
  if (
    /^"[\s\S]*"$/.test(rest) &&
    !(cmd === "cmd" && /^"[^"]+(?<!\\)"\s+/.test(rest))
  )
    return scanWindows(
      rest.slice(1, -1).replaceAll('\\"', '"'),
      device,
      depth + 1,
      budget,
    );
  const quoted = /^'[^']*'$/.test(rest);
  return scanWindows(
    quoted ? rest.slice(1, -1) : rest,
    device,
    depth + 1,
    budget,
  );
}
function windowsPaths(args, search) {
  const paths = [];
  let pattern = !search || args.some((a) => /^(-pattern(?::|$)|\/c:)/i.test(a));
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const path = /^-(?:literal)?path(?::(.*))?$/i.exec(arg);
    if (path) paths.push(path[1] || args[++i]);
    else if (
      /^-(pattern|encoding|context|include|exclude|culture|inputobject|totalcount|tail|delimiter|filter|readcount|stream|credential|erroraction|warningaction|errorvariable|outvariable|informationaction):?$/i.test(
        arg,
      )
    )
      i++;
    else if (/^(?:-|\/(?:c:|[a-z?](?:\/[a-z])*$))/i.test(arg)) continue;
    else if (pattern) paths.push(arg);
    else pattern = true;
  }
  return paths.filter(Boolean);
}
function windowsRoot(path, device) {
  const value = normalized(
    path.replaceAll("\\", "/").replace(/\/\*\.\*$/, "/*"),
    device.platform,
  );
  return (
    rootOrHome(value, device) ||
    /^(?:%(?:userprofile|homepath)%|\$env:(?:userprofile|home)|[a-z]:\/users\/[^/]+)$/i.test(
      value,
    )
  );
}
function windowsCommand(words, text, device, depth, budget) {
  let i = 0;
  if (/^\$\w+$/.test(words[0]?.value) && words[1]?.value === "=") i = 2;
  while (/^(if|else|not|exist)$/i.test(words[i]?.value))
    i += /^exist$/i.test(words[i].value) ? 2 : 1;
  const token = words[i];
  if (!token) return;
  const cmd = name(token.value);
  if (windowsShell.test(cmd)) {
    return windowsRule(text.slice(token.end), device, depth, budget, cmd);
  }
  const args = words.slice(i + 1).map((w) => w.value);
  if (cmd === "set" && !args.length) return "env-dump";
  const search = /^(select-string|sls|findstr)$/.test(cmd);
  const paths = windowsPaths(args, search);
  if (
    /^(gci|get-childitem|dir|ls)$/.test(cmd) &&
    paths.some((p) => /^env:[\\*]?$/i.test(p))
  )
    return "env-dump";
  if (
    (search || /^(type|more|get-content|gc|cat|head)$/.test(cmd)) &&
    paths.some((path) => secretPath(path, device.platform))
  )
    return "secret-file";
  if (
    /^(remove-item|ri|rm|rmdir|rd|del|erase)$/.test(cmd) &&
    args.some(
      (a) =>
        (cmd === "rm" && /^-f*rf*$/i.test(a)) ||
        /^-r(?:e(?:c(?:u(?:r(?:s(?:e)?)?)?)?)?)?(?::\$true)?$/i.test(a) ||
        (/^(?:\/[a-z])+$/i.test(a) && /\/s/i.test(a)),
    ) &&
    paths.some((p, index) => p !== paths[index - 1] && windowsRoot(p, device))
  )
    return "rm-root";
}
function scanWindows(text, device, depth, budget) {
  let words = [];
  const parts =
    /\$\w+(?==)|=|[;|&\n(){}]|(?:[^\s;|&(){}"']+|"[^"]*(?:(?<=\\)"[^"]*\\"[^"]*)*"|'[^']*')+/g;
  for (const match of text.matchAll(parts)) {
    const raw = match[0];
    if (/^[;|&\n(){}]$/.test(raw)) {
      const body = text.slice(0, match.index);
      const rule = windowsCommand(words, body, device, depth, budget);
      if (rule) return rule;
      words = [];
    } else {
      const value = /["']/.test(raw)
        ? raw.replace(/"([^"]*)"|'([^']*)'/g, "$1$2")
        : raw;
      words.push({ value, end: match.index + raw.length });
    }
  }
  return windowsCommand(words, text, device, depth, budget);
}
function rawNameOf(text, token, budget) {
  const limit = budget
    ? Math.max(token.start, token.end - budget.remaining)
    : token.start;
  let i = token.end;
  while (i > limit) {
    const c = text[i - 1];
    if (c === "/" || c === "\\") break;
    i--;
  }
  if (!spend(budget, token.end - i)) return null;
  if (i > token.start && text[i - 1] !== "/" && text[i - 1] !== "\\") {
    budget.exceeded = true;
    return null;
  }
  return text
    .slice(i, token.end)
    .replaceAll(/["']/g, "")
    .toLowerCase()
    .replace(/\.exe$/, "");
}
function parseCli(args, valueFlags) {
  const words = [],
    flags = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") break;
    if (arg.startsWith("-")) {
      flags.push(arg);
      if (valueFlags.test(arg)) i++;
    } else words.push(arg);
  }
  return { sub: words.join(" "), flags };
}
function flagOn(flags, flag) {
  return flags.some(
    (arg) =>
      arg === flag ||
      (arg.startsWith(`${flag}=`) &&
        !/=(?:false|0|f)$/i.test(arg.slice(flag.length))),
  );
}
function providerSecretRead(cmd, args) {
  if (cmd !== "op" && cmd !== "deadbolt") return false;
  const valueFlags =
    cmd === "op"
      ? /^--(?:account|config|encoding|format|session|vault|env-file|environment)$/
      : /^(?:-v|--vault)$/;
  const { sub, flags } = parseCli(args, valueFlags);
  if (flags.includes("--help") || flags.includes("-h")) return false;
  if (cmd === "op") {
    return (
      /^(?:read|inject|item get|document get|environment (?:read|secret get))( |$)/.test(
        sub,
      ) ||
      (/^(?:item (?:create|edit|move)|environment secret (?:create|edit|list))( |$)/.test(
        sub,
      ) &&
        flagOn(flags, "--reveal")) ||
      (/^run( |$)/.test(sub) && flagOn(flags, "--no-masking"))
    );
  }
  return (
    /^(?:read|inject|get|code|show|receive|send open|export|totp)( |$)/.test(
      sub,
    ) ||
    (/^run( |$)/.test(sub) && flagOn(flags, "--no-mask"))
  );
}
function check(tokens, depth, text, device, budget, heredocRule) {
  const raw = tokens.map((token) => token.text);
  const inputs = raw.flatMap((word, index) =>
    word === "<" && raw[index + 1] !== undefined ? [raw[index + 1]] : [],
  );
  tokens = tokens.filter(
    (token, index) =>
      !["<", ">"].includes(token.text) && !["<", ">"].includes(raw[index - 1]),
  );
  const words = tokens.map((token) => token.text);
  let i = 0;
  const flags = (takesValue = []) => {
    while (words[i]?.startsWith("-")) {
      const flag = words[i++];
      if (flag === "--") break;
      if (takesValue.includes(flag)) i++;
    }
  };
  while (i < words.length) {
    const cmd = name(words[i]);
    if (
      assignment(words[i]) ||
      /^(?:!|\{|\}|if|then|else|elif|do|while|until)$/.test(cmd)
    ) {
      i++;
      continue;
    }
    if (cmd === "xargs") {
      i++;
      flags([
        ...["-a", "-d", "-E", "-I", "-J", "-L", "-n", "-P", "-R", "-S", "-s"],
        ...["--arg-file", "--delimiter", "--max-args", "--max-chars"],
        ...["--max-procs", "--process-slot-var"],
      ]);
      continue;
    }
    if (cmd === "env") {
      i++;
      flags(["-u", "--unset"]);
      while (assignment(words[i])) i++;
      if (i === words.length) return "env-dump";
      continue;
    }
    if (cmd === "command" && /^-[^-]*[vV]/.test(words[i + 1] ?? "")) return;
    if (/^(sudo|doas|command|builtin|exec|nohup|time|npx|bunx)$/.test(cmd)) {
      i++;
      flags(["-u", "-g", "--user", "--group"]);
      continue;
    }
    if (
      /^(pnpm|npm|yarn)$/.test(cmd) &&
      /^(dlx|exec)$/.test(words[i + 1] ?? "")
    ) {
      i += 2;
      flags();
      continue;
    }
    break;
  }
  const cmd = name(words[i++]),
    args = words.slice(i);
  const token = tokens[i - 1];
  if (!token) return;
  if (token.start === undefined) {
    const rule = heredocRule();
    if (rule) return rule;
  } else {
    const shell = windowsShell.test(cmd) ? cmd : rawNameOf(text, token, budget);
    if (shell === null) return "unreadable";
    if (windowsShell.test(shell)) {
      const rest = text.slice(token.end, tokens.at(-1).end);
      return windowsRule(rest, device, depth, budget, shell);
    }
  }
  if (/^(sh|bash|zsh|dash)$/.test(cmd) && depth < 3) {
    const option = args.findIndex((arg) => /^-[^-]*c/.test(arg));
    if (option >= 0 && args[option + 1] !== undefined) {
      if (!spend(budget, args[option + 1].length)) return "unreadable";
      return inspect(args[option + 1], device, depth + 1, budget);
    }
  }
  const operands = args.filter((arg) => !arg.startsWith("-"));
  if (
    (cmd === "printenv" && operands.length === 0) ||
    (cmd === "set" && !args.length) ||
    (cmd === "export" && args.every((arg) => arg === "-p")) ||
    (/^(declare|typeset)$/.test(cmd) &&
      args.every((arg) => /^-[px]+$/.test(arg)))
  )
    return "env-dump";
  if (
    ((cmd === "printenv" ||
      (cmd === "declare" && args.some((arg) => /^-[^-]*p/.test(arg)))) &&
      operands.some(secret)) ||
    (/^(echo|printf)$/.test(cmd) &&
      tokens.slice(i).some((token) => secretExpansion(token.expanded)))
  )
    return "secret-variable";
  if (
    /^(cat|bat|tac|nl|less|more|head|tail|strings|xxd|od|hexdump|base64|grep|egrep|fgrep|rg|awk|sed|cut|sort|jq)$/.test(
      cmd,
    ) &&
    readerFiles(cmd, args, inputs).some((path) =>
      secretPath(path, device.platform),
    )
  )
    return "secret-file";
  const provider = operands.join(" ");
  if (
    (cmd === "convex" && /^env (list|get)( |$)/.test(provider)) ||
    (cmd === "heroku" && /^config(?::get)?( |$)/.test(provider)) ||
    (cmd === "netlify" && /^env:(list|get)( |$)/.test(provider)) ||
    (cmd === "railway" && /^variables( |$)/.test(provider)) ||
    (cmd === "doppler" && /^secrets( |$)/.test(provider)) ||
    providerSecretRead(cmd, args)
  )
    return "provider-env";
  if (cmd === "rm") {
    const end = args.indexOf("--"),
      options = end < 0 ? args : args.slice(0, end);
    const targets =
      end < 0
        ? operands
        : [
            ...options.filter((arg) => !arg.startsWith("-")),
            ...args.slice(end + 1),
          ];
    if (
      options.includes("--no-preserve-root") ||
      (options.some(
        (arg) => arg === "--recursive" || /^-[^-]*[rR]/.test(arg),
      ) &&
        targets.some((path) =>
          rootOrHome(normalized(path, device.platform), device),
        ))
    )
      return "rm-root";
  }
}
function inspect(text, device, depth = 0, budget = createBudget(text.length)) {
  let checkedHeredoc = false;
  const heredocRule = () => {
    if (checkedHeredoc) return;
    checkedHeredoc = true;
    const shell = rawNameOf(text, { start: 0, end: text.length }, budget);
    if (shell === null) return "unreadable";
    if (windowsShell.test(shell))
      return windowsRule(text, device, depth, budget, shell);
  };
  for (const words of readSegments(text, false, 0, budget)) {
    const rule = check(words, depth, text, device, budget, heredocRule);
    if (rule) return rule;
  }
  if (budget.exceeded) return "unreadable";
}

export function commandRule(command, location) {
  const platform = location ? location.platform : process.platform;
  const homes = location
    ? [location.homeDir]
    : [process.env.HOME, process.env.USERPROFILE];
  const device = {
    platform,
    homes: homes.filter(Boolean).map((home) => normalized(home, platform)),
  };
  const budget = createBudget(command.length);
  return (
    inspect(command, device, 0, budget) ??
    (location?.platform === "win32"
      ? windowsRule(command, device, 0, budget)
      : undefined)
  );
}

export function pathRule(path, location) {
  const platform = location ? location.platform : process.platform;
  return secretPath(path, platform) ? "secret-file" : undefined;
}
