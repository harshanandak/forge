export function segments(text, body = false, budget, own = false) {
  if (budget && (budget.chars -= text.length) < 0)
    throw new Error("too many command characters");
  const inBody = body;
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
    if (started)
      words.push(
        own && inBody
          ? { text: word, expanded }
          : { text: word, expanded, start, end: i },
      );
    word = expanded = "";
    started = false;
  };
  const flush = () => {
    flushWord();
    if (words.length) {
      if (budget && --budget.left < 0)
        throw new Error("too many command segments");
      result.push(words);
    }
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
          let line,
            lines = [];
          do {
            const end = text.indexOf("\n", i + 1);
            line = text
              .slice(i + 1, end < 0 ? text.length : end)
              .replace(/\r$/, "");
            i = end < 0 ? text.length : end;
            if (tabs) line = line.replace(/^\t+/, "");
            if (line !== delimiter) lines.push(line);
          } while (line !== delimiter && i < text.length);
          if (!quoted)
            result.push(...segments(lines.join("\n"), true, budget, own));
        }
        heredocs.length = 0;
      }
      continue;
    }
    if (!quote && c === "<" && next === "<") {
      const doc = /^<<(-?)[ \t]*(?:'([^']*)'|"([^"]*)"|([^\s;&|<>()]+))/.exec(
        text.slice(i),
      );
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
function secretPath(word) {
  const path = word.replaceAll("\\", "/"),
    base = basename(path);
  return (
    (/^\.env(?:\.|$)/i.test(base) &&
      !/\.(example|sample|template|dist)$/i.test(base)) ||
    /^(id_rsa|id_ed25519|id_ecdsa|id_dsa|credentials|credentials\.json|\.credentials\.json|\.git-credentials|\.netrc)$/i.test(
      base,
    ) ||
    /\.(pem|p12|pfx|key)$/i.test(base) ||
    /(?:^|\/)\.codex\/auth\.json$/i.test(path) ||
    /\/proc\/[^/]+\/environ$/i.test(path)
  );
}
function normalized(path, platform) {
  path = path.replaceAll("\\", "/").replace(/^\/([a-z])(?=\/|$)/i, "$1:");
  while (/\/(?:\*|\.)?$/.test(path)) path = path.replace(/\/(?:\*|\.)?$/, "");
  return platform === "win32" ? path.toLowerCase() : path;
}
function rootOrHome(path, device) {
  const value = normalized(path, device.platform);
  return (
    value === "" ||
    /^[a-z]:$/i.test(value) ||
    /^~[^/]*$/.test(value) ||
    /^\$(?:HOME|\{HOME\})$/i.test(value) ||
    device.homes.some(
      (home) => home && value === normalized(home, device.platform),
    )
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
function nestedWindows(cmd, text, device, depth, visit, budget) {
  if (visit && budget && (budget.chars -= text.length) < 0)
    throw new Error("too many command characters");
  const args = text.trim();
  const prefix =
    cmd === "cmd"
      ? /^(?:\/\S+\s+)*?\/[ck]\s+/i
      : /^(?:-(?!(?:c|command)\s)(?:(?:ep|ex(?:e(?:c(?:u(?:t(?:i(?:o(?:n(?:p(?:o(?:l(?:i(?:c(?:y)?)?)?)?)?)?)?)?)?)?)?)?)?|windowstyle|w|version|v|inputformat|if|outputformat|of|workingdirectory|wd|configurationname|settingsfile)\s+(?:"[^"]*"|'[^']*'|\S+)|\S+)\s+)*(?:-(?:c|command)\s+)?/i;
  const match = prefix.exec(args);
  if (!match) return;
  const rest = args.slice(match[0].length);
  if (!visit) {
    if (depth >= 3) return "unreadable";
    if (
      /^"[\s\S]*"$/.test(rest) &&
      !(cmd === "cmd" && /^"[^"]+(?<!\\)"\s+/.test(rest))
    )
      return windowsRule(
        rest.slice(1, -1).replaceAll('\\"', '"'),
        device,
        depth + 1,
      );
    const quoted = /^'[^']*'$/.test(rest);
    return windowsRule(quoted ? rest.slice(1, -1) : rest, device, depth + 1);
  }
  if (depth >= 3) return;
  const inner =
    /^"[\s\S]*"$/.test(rest) && !/^"[^"]*(?<!\\)"\s+/.test(rest)
      ? rest.slice(1, -1).replaceAll('\\"', '"')
      : /^'[^']*'$/.test(rest)
        ? rest.slice(1, -1)
        : rest;
  return inspect(inner, device, depth + 1, visit, budget);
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
  const value = path.replaceAll("\\", "/").replace(/\/\*\.\*$/, "/*");
  return (
    rootOrHome(value, device) ||
    /^(?:%(?:userprofile|homepath)%|\$env:(?:userprofile|home)|[a-z]:\/users\/[^/]+)$/i.test(
      normalized(value, device.platform),
    )
  );
}
function windowsCommand(words, text, device, depth) {
  let i = 0;
  if (/^\$\w+$/.test(words[0]?.value) && words[1]?.value === "=") i = 2;
  while (/^(if|else|not|exist)$/i.test(words[i]?.value))
    i += /^exist$/i.test(words[i].value) ? 2 : 1;
  const token = words[i];
  if (!token) return;
  const cmd = name(token.value);
  if (windowsShell.test(cmd))
    return nestedWindows(cmd, text.slice(token.end), device, depth);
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
    paths.some(secretPath)
  )
    return "secret-file";
  if (
    /^(remove-item|ri|rm|rmdir|rd|del|erase)$/.test(cmd) &&
    args.some(
      (a) =>
        (cmd === "rm" && /^-f*rf*$/i.test(a)) ||
        /^(?:-r(?:e(?:c(?:u(?:r(?:s(?:e)?)?)?)?)?)?(?::\$true)?|(?:\/[a-z])*\/s(?:\/[a-z])*)$/i.test(
          a,
        ),
    ) &&
    paths.some((p) => windowsRoot(p, device))
  )
    return "rm-root";
}
function windowsRule(text, device, depth = 0) {
  let words = [];
  const parts =
    /\$\w+(?==)|=|[;|&\n(){}]|(?:[^\s;|&(){}"']+|"[^"]*(?:(?<=\\)"[^"]*\\"[^"]*)*"|'[^']*')+/g;
  for (const match of text.matchAll(parts)) {
    const raw = match[0];
    if (/^[;|&\n(){}]$/.test(raw)) {
      const body = text.slice(0, match.index);
      const rule = windowsCommand(words, body, device, depth);
      if (rule) return rule;
      words = [];
    } else {
      const value = raw.replace(/"([^"]*)"|'([^']*)'/g, "$1$2");
      words.push({ value, end: match.index + raw.length });
    }
  }
  return windowsCommand(words, text, device, depth);
}
function check(tokens, depth, text, device, visit, budget) {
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
      if (i === words.length) return visit ? undefined : "env-dump";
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
  const rawName =
    token.start !== undefined && token.end !== undefined
      ? name(text.slice(token.start, token.end).replaceAll(/["']/g, ""))
      : "";
  const shell = windowsShell.test(cmd) ? cmd : rawName;
  const last = tokens.at(-1);
  if (
    windowsShell.test(shell) &&
    token.end !== undefined &&
    last?.end !== undefined
  ) {
    const rest = text.slice(token.end, last.end);
    return nestedWindows(shell, rest, device, depth, visit, budget);
  }
  if (/^(sh|bash|zsh|dash)$/.test(cmd) && depth < 3) {
    const option = args.findIndex((arg) => /^-[^-]*c/.test(arg));
    if (option >= 0 && args[option + 1] !== undefined)
      return inspect(args[option + 1], device, depth + 1, visit, budget);
  }
  if (visit) return;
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
    readerFiles(cmd, args, inputs).some(secretPath)
  )
    return "secret-file";
  const provider = operands.join(" ");
  if (
    (cmd === "convex" && /^env (list|get)( |$)/.test(provider)) ||
    (cmd === "heroku" && /^config(?::get)?( |$)/.test(provider)) ||
    (cmd === "netlify" && /^env:(list|get)( |$)/.test(provider)) ||
    (cmd === "railway" && /^variables( |$)/.test(provider)) ||
    (cmd === "doppler" && /^secrets( |$)/.test(provider))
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
        targets.some((path) => rootOrHome(path, device)))
    )
      return "rm-root";
  }
}
function inspect(text, device, depth = 0, visit, budget) {
  const list = segments(
    text,
    false,
    budget && budget.left !== undefined ? budget : undefined,
    Boolean(visit),
  );
  if (budget && budget.left === undefined) {
    budget.left = 10000;
    budget.chars = text.length * 6 + 10000;
  }
  for (const words of list) {
    if (visit) visit(words);
    const rule = check(words, depth, text, device, visit, budget);
    if (rule) return rule;
  }
}

export function commandSegments(text) {
  const out = [];
  inspect(
    text,
    { platform: "", homes: [] },
    0,
    (tokens) => out.push(tokens),
    {},
  );
  return out;
}

export function commandRule(command, location) {
  const device = location
    ? { platform: location.platform, homes: [location.homeDir] }
    : {
        platform: process.platform,
        homes: [process.env.HOME, process.env.USERPROFILE],
      };
  return (
    inspect(command, device) ??
    (location?.platform === "win32" ? windowsRule(command, device) : undefined)
  );
}

export function pathRule(path) {
  return secretPath(path) ? "secret-file" : undefined;
}
