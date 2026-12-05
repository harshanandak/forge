import { isBuiltin } from "node:module";
import { posix, resolve } from "node:path";
import * as ts from "typescript/unstable/ast";
import { API } from "typescript/unstable/async";
import { createVirtualFileSystem } from "typescript/unstable/fs";

export type DependencyTree = {
  paths: readonly string[];
  readFile(path: string): string | undefined;
  runtimeLoads?: readonly { consumer: string; dependency: string }[];
};

export type DependencyUncertainty = {
  tree: "base" | "tested";
  file: string;
  reason: string;
};

export type DependencyInventory = {
  reverseConsumers: ReadonlyMap<string, readonly string[]>;
  uncertainties: readonly DependencyUncertainty[];
  consumersOf(paths: readonly string[]): {
    consumers: string[];
    unknownPaths: string[];
  };
};

const compilerConfig = /(?:^|\/)tsconfig[^/]*\.json$/;
const sourceFile = /(?:\.d)?\.(?:[cm][jt]s|[jt]sx?)$/;
const fsModule = /^(?:node:)?fs(?:\/promises)?$/;
const fsProbe =
  /^(?:(?:access|exists|l?stat|opendir|readdir)(?:Sync)?|openSync|readSync)$/;
const moduleLoad = new Set([
  "require",
  "require.resolve",
  "module.require",
  "import.meta.resolve",
]);
const moduleLoaderPrefixes = [...moduleLoad].map((name) => name + ".");
const runtimeLoader = new Set([
  "createRequire",
  "dlopen",
  "eval",
  "registerHooks",
  "chdir",
]);
const fileReader = /^(?:readFile(?:Sync)?|createReadStream|readJson(?:Sync)?)$/;
const nonReadingFsMember = /^(?:constants|close(?:Sync)?)$/;
const subprocessModule = /^(?:node:)?child_process$/;
const subprocessMethods = new Set([
  "spawn",
  "spawnSync",
  "execFile",
  "execFileSync",
  "fork",
]);
const subprocessOptions = new Set([
  "encoding",
  "stdio",
  "timeout",
  "killSignal",
  "maxBuffer",
  "windowsHide",
  "detached",
  "signal",
  "serialization",
  "silent",
]);
const nonRelativePath = /^\/|[:\\]/;

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function repositoryPath(path: string): boolean {
  return (
    path.length > 0 &&
    !path.startsWith("/") &&
    !path.startsWith("../") &&
    path !== "." &&
    path !== ".." &&
    !/[:\\\0]/.test(path) &&
    posix.normalize(path) === path
  );
}

function candidates(path: string): string[] {
  const built = path.replace(/(^|\/)dist\//, "$1");
  const source =
    built === path ? built : built.replace(/\.d\.([cm]?ts)$/, ".$1");
  const stem = source.replace(/\.[cm]?jsx?$/, "");
  const files = [path, built, source];
  if (source === stem && posix.extname(source))
    return files.filter(repositoryPath);
  const extensions = source.endsWith(".mjs")
    ? [".mts", ".d.mts"]
    : source.endsWith(".cjs")
      ? [".cts", ".d.cts"]
      : [".ts", ".tsx", ".d.ts", ".js", ".jsx"];
  if (source === stem) extensions.push(".mts", ".mjs", ".cts", ".cjs", ".json");
  const roots = source === stem ? [stem, posix.join(stem, "index")] : [stem];
  return files
    .concat(roots.flatMap((root) => extensions.map((ext) => root + ext)))
    .filter(repositoryPath);
}

function conditionalTargets(value: unknown): (string | undefined)[] {
  if (typeof value === "string") return [value];
  const children = Array.isArray(value) ? value : Object.values(object(value));
  return children.length ? children.flatMap(conditionalTargets) : [undefined];
}

function closestConfig<T>(
  file: string,
  name: string,
  configs: ReadonlyMap<string, T>,
): [string, T | undefined] {
  let directory = posix.dirname(file);
  while (true) {
    const config = configs.get(posix.join(directory, name));
    if (config) return [directory, config];
    if (directory === ".") return [directory, undefined];
    directory = posix.dirname(directory);
  }
}

type CompilerConfig = {
  options: Record<string, unknown>;
  inputs: readonly string[];
  baseUrl: string | undefined;
  pathsDirectory: string;
};

const buildOnlyCompilerOptions = new Set([
  "declaration",
  "declarationMap",
  "isolatedDeclarations",
  "noEmit",
  "noEmitOnError",
  "outDir",
  "rootDir",
  "sourceMap",
  "types",
]);

function resolveCompilerConfigs(
  raw: ReadonlyMap<string, Record<string, unknown>>,
  report: (path: string, reason: string) => void,
): ReadonlyMap<string, CompilerConfig> {
  const resolved = new Map<string, CompilerConfig>();
  const resolving = new Set<string>();

  function effective(path: string): CompilerConfig | undefined {
    const previous = resolved.get(path);
    if (previous) return previous;
    const config = raw.get(path);
    if (!config || resolving.has(path)) return undefined;

    const own = object(config["compilerOptions"]);
    if (
      (config["compilerOptions"] !== undefined &&
        own !== config["compilerOptions"]) ||
      config["references"] !== undefined ||
      ["rootDirs", "moduleSuffixes", "typeRoots"].some((key) => key in own)
    )
      return undefined;

    const directory = posix.dirname(path);
    const base = config["extends"];
    let inherited: CompilerConfig | undefined;
    if (base !== undefined) {
      if (
        typeof base !== "string" ||
        !/^\.{1,2}\//.test(base) ||
        nonRelativePath.test(base)
      )
        return undefined;
      const parent = posix.join(directory, base);
      if (!repositoryPath(parent)) return undefined;
      resolving.add(path);
      inherited = effective(parent);
      resolving.delete(path);
      if (!inherited) return undefined;
    }

    const baseUrl = own["baseUrl"];
    if (
      baseUrl !== undefined &&
      (typeof baseUrl !== "string" || nonRelativePath.test(baseUrl))
    )
      return undefined;
    const configBaseUrl =
      typeof baseUrl === "string"
        ? posix.join(directory, baseUrl)
        : inherited?.baseUrl;
    if (
      configBaseUrl !== undefined &&
      configBaseUrl !== "." &&
      !repositoryPath(configBaseUrl)
    )
      return undefined;

    const result = {
      options: { ...inherited?.options, ...own },
      inputs: [path, ...(inherited?.inputs ?? [])],
      baseUrl: configBaseUrl,
      pathsDirectory:
        own["paths"] === undefined
          ? (inherited?.pathsDirectory ?? directory)
          : directory,
    };
    resolved.set(path, result);
    return result;
  }

  for (const path of raw.keys())
    if (!effective(path)) report(path, "unsupported-config");

  for (const [path, alternate] of resolved) {
    const [directory, primary] = closestConfig(path, "tsconfig.json", resolved);
    if (path === posix.join(directory, "tsconfig.json")) continue;
    const aliases = alternate.options["paths"];
    if (
      alternate.baseUrl !== primary?.baseUrl ||
      (Object.keys(object(aliases)).length > 0 &&
        alternate.pathsDirectory !== primary?.pathsDirectory) ||
      Object.entries(alternate.options).some(
        ([key, value]) =>
          !buildOnlyCompilerOptions.has(key) &&
          !(
            key === "paths" &&
            object(value) === value &&
            Object.keys(object(value)).length === 0
          ) &&
          JSON.stringify(value) !== JSON.stringify(primary?.options[key]),
      )
    )
      report(path, "unsupported-config");
  }
  return resolved;
}

function matchesAlias(pattern: string, name: string): string | undefined {
  const [prefix = "", suffix, extra] = pattern.split("*");
  if (extra !== undefined) return undefined;
  if (suffix === undefined) return name === prefix ? "" : undefined;
  if (!name.startsWith(prefix) || !name.endsWith(suffix)) return undefined;
  if (name.length < prefix.length + suffix.length) return undefined;
  return name.slice(prefix.length, name.length - suffix.length);
}

function moduleTargets(
  importer: string,
  specifier: string,
  configs: ReadonlyMap<string, Record<string, unknown>>,
  configuration: CompilerConfig | undefined,
  paths: ReadonlySet<string>,
  emitConfig?: CompilerConfig,
): (string | undefined)[] {
  const resolvePath = (path: string): (string | undefined)[] =>
    paths.has(posix.join(path, "package.json"))
      ? [undefined]
      : emittedCandidates(path).filter((entry) => paths.has(entry));
  function emittedCandidates(path: string) {
    const { outDir, rootDir } = emitConfig?.options ?? {};
    const directory = emitConfig?.inputs[0];
    if (typeof outDir !== "string" || typeof rootDir !== "string" || !directory)
      return candidates(path);
    const base = posix.dirname(directory);
    const output = posix.join(base, outDir) + "/";
    return path.startsWith(output)
      ? candidates(path).concat(
          candidates(posix.join(base, rootDir, path.slice(output.length))),
        )
      : candidates(path);
  }
  const resolved = (targets: (string | undefined)[]) =>
    targets.length ? targets : [undefined];
  if (/^\.{1,2}(\/|$)/.test(specifier))
    return /[%?#]/.test(specifier)
      ? [undefined]
      : resolved(resolvePath(posix.join(posix.dirname(importer), specifier)));
  if (
    isBuiltin(specifier) ||
    /^bun:(test|sqlite|ffi|jsc|wrap|internal-for-testing)$/.test(specifier)
  )
    return [];

  const baseUrl = configuration?.baseUrl;
  const aliasRoot = baseUrl ?? configuration?.pathsDirectory ?? ".";
  const aliases = object(configuration?.options["paths"]);
  const configInputs = configuration?.inputs ?? [];
  for (const pattern of Object.keys(aliases).sort((a, b) => {
    if (a === specifier) return -1;
    if (b === specifier) return 1;
    return b.indexOf("*") - a.indexOf("*");
  })) {
    const capture = matchesAlias(pattern, specifier);
    if (capture === undefined) continue;
    const values = aliases[pattern];
    if (
      !Array.isArray(values) ||
      values.some((value) => typeof value !== "string")
    )
      return [undefined];
    const targets = values.flatMap((value: string) => {
      const path = value.replaceAll("*", () => capture);
      return nonRelativePath.test(path)
        ? [undefined]
        : resolvePath(posix.join(aliasRoot, path));
    });
    return [...configInputs, ...resolved(targets)];
  }
  if (baseUrl !== undefined) {
    const local = resolvePath(posix.join(aliasRoot, specifier));
    if (local.length > 0) return [...configInputs, ...local];
  }

  const [packageDir, packageConfig] = closestConfig(
    importer,
    "package.json",
    configs,
  );
  const pkg = packageConfig ?? {};
  const packageName = specifier.match(/^(?:@[\w.-]+\/)?[\w.-]+(?=\/|$)/)?.[0];
  if (
    specifier.startsWith("#") ||
    (packageName && packageName === pkg["name"])
  ) {
    const key = specifier.startsWith("#")
      ? specifier
      : "." + specifier.slice(packageName?.length);
    const packageAliases = specifier.startsWith("#")
      ? pkg["imports"]
      : pkg["exports"];
    const target =
      key === "." &&
      !Object.keys(object(packageAliases)).some((entry) =>
        entry.startsWith("."),
      )
        ? packageAliases
        : object(packageAliases)[key];
    const branches = conditionalTargets(target).map((value) =>
      value?.startsWith("./") ? resolvePath(posix.join(packageDir, value)) : [],
    );
    const manifest = posix.join(packageDir, "package.json");
    return [
      ...(configs.has(manifest) ? [manifest] : []),
      ...branches.flatMap(resolved),
    ];
  }
  if (!packageName) return [undefined];
  const local = /^(?:[.\\/]|[a-z]:|file:|link:|portal:|workspace:)/i;
  let external = false;
  for (const manifest of [pkg, configs.get("package.json") ?? {}]) {
    for (const [field, dependencies] of Object.entries(manifest)) {
      if (!/^(?:dependencies|(?:dev|peer|optional)Dependencies)$/.test(field))
        continue;
      const version = object(dependencies)[packageName];
      if (version === undefined) continue;
      if (typeof version !== "string" || local.test(version.trim()))
        return [undefined];
      external = true;
    }
  }
  return external ? [] : [undefined];
}

function literal(node: ts.Node | undefined): string | undefined {
  if (node) node = ts.skipOuterExpressions(node);
  return node &&
    (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
    ? node.text
    : undefined;
}

function expressionName(node: ts.Node | undefined): string {
  if (!node) return "";
  node = ts.skipOuterExpressions(node);
  if (ts.isIdentifier(node)) return node.text;
  if (
    ts.isMetaProperty(node) &&
    node.keywordToken === ts.SyntaxKind.ImportKeyword
  )
    return "import.meta";
  if (ts.isPropertyAccessExpression(node))
    return expressionName(node.expression) + "." + node.name.text;
  if (ts.isElementAccessExpression(node))
    return (
      expressionName(node.expression) +
      "." +
      (literal(node.argumentExpression) ?? "")
    );
  return "";
}

function isTypeOnly(node: ts.Node): boolean {
  return (
    (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) ||
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    (ts.isHeritageClause(node) &&
      node.token === ts.SyntaxKind.ImplementsKeyword)
  );
}

function mightShadow(
  node: ts.Node,
  binding: string,
  ignored?: ts.Node,
): boolean {
  if (node === ignored) return false;
  if (
    (ts.isImportClause(node) &&
      node.phaseModifier === ts.SyntaxKind.TypeKeyword) ||
    (ts.isImportSpecifier(node) && node.isTypeOnly) ||
    isTypeOnly(node)
  )
    return false;
  if (
    ts.isVariableDeclaration(node) ||
    ts.isParameterDeclaration(node) ||
    ts.isBindingElement(node) ||
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isClassDeclaration(node) ||
    ts.isClassExpression(node) ||
    ts.isEnumDeclaration(node) ||
    ts.isModuleDeclaration(node) ||
    ts.isImportClause(node) ||
    ts.isImportEqualsDeclaration(node) ||
    ts.isNamespaceImport(node) ||
    ts.isImportSpecifier(node)
  ) {
    const name = node.name;
    if (name && ts.isIdentifier(name) && name.text === binding) return true;
  }
  if (ts.isWithStatement(node)) return true;
  let found = false;
  ts.visitEachChild(node, (child) => {
    found ||= mightShadow(child, binding, ignored);
    return child;
  });
  return found;
}

function assetPath(
  importer: string,
  node: ts.Node | undefined,
  globalUrl: boolean,
): string | undefined {
  const direct = literal(node);
  if (direct !== undefined) return posix.normalize(direct);
  if (!node || !globalUrl) return undefined;
  node = ts.skipOuterExpressions(node);
  if (!ts.isNewExpression(node)) return undefined;
  const [value, base] = node.arguments ?? [];
  const relative = literal(value);
  if (
    expressionName(node.expression) !== "URL" ||
    !relative ||
    expressionName(base) !== "import.meta.url" ||
    /[:\\?#]/.test(relative) ||
    relative.startsWith("/")
  )
    return undefined;
  try {
    return posix.join(posix.dirname(importer), decodeURIComponent(relative));
  } catch {
    return undefined;
  }
}

function subprocessUsesRepositoryRoot(options: ts.Node | undefined): boolean {
  if (!options) return true;
  options = ts.skipOuterExpressions(options);
  if (!ts.isObjectLiteralExpression(options)) return false;
  for (const property of options.properties) {
    if (!ts.isPropertyAssignment(property)) return false;
    const key = expressionName(property.name) || literal(property.name);
    if (key === "cwd") {
      const value = literal(property.initializer);
      if (value !== "." && value !== "./") return false;
    } else if (
      (key === "shell" || key === "windowsVerbatimArguments") &&
      property.initializer.kind === ts.SyntaxKind.FalseKeyword
    ) {
      continue;
    } else if (!key || !subprocessOptions.has(key)) {
      return false;
    }
  }
  return true;
}

function subprocessTarget(
  method: string,
  args: readonly ts.Expression[],
  importer: string,
  globalUrl: boolean,
  globalProcess: boolean,
): string | undefined {
  if (method === "unsupported") return undefined;
  const [command, input, options] = args;
  const executable = literal(command);
  const fork = method === "fork";
  const node =
    (executable !== undefined &&
      /^(?:node|nodejs)(?:\.exe)?$/i.test(executable)) ||
    (globalProcess && expressionName(command) === "process.execPath");
  if (!fork && !node) return undefined;

  const argv = input && ts.skipOuterExpressions(input);
  const array =
    argv && ts.isArrayLiteralExpression(argv) ? argv.elements : undefined;
  const settings = array ? options : argv;
  const callback =
    method === "execFile" &&
    settings &&
    (ts.isArrowFunction(settings) || ts.isFunctionExpression(settings));
  if (!subprocessUsesRepositoryRoot(callback ? undefined : settings))
    return undefined;

  const target = fork ? command : array?.[0];
  const path = literal(target);
  if (path === undefined)
    return fork ? assetPath(importer, target, globalUrl) : undefined;
  if (!path || path.startsWith("-") || nonRelativePath.test(path))
    return undefined;
  return posix.normalize(path);
}

function isReferenceUse(node: ts.Node, parent: ts.Node | undefined): boolean {
  if (!parent) return false;
  if (ts.isCallOrNewExpression(parent) && parent.expression === node)
    return false;
  if (ts.isAccessExpression(parent) && parent.expression === node) return false;
  if (ts.isBindingElement(parent) && parent.propertyName === node) return false;
  return (
    !("name" in parent && parent.name === node) ||
    ts.isShorthandPropertyAssignment(parent)
  );
}

function scanDependencies(
  source: ts.SourceFile,
  importer: string,
  moduleDependency: (node: ts.Node | undefined) => void,
  assetDependency: (path: string | undefined) => void,
  unsupported: () => void,
): void {
  const globalUrl = !mightShadow(source, "URL");
  const subprocesses = new Map<string, string>();
  const subprocessMethod = (name: string) => {
    const [root = "", member, extra] = name.split(".");
    const imported = subprocesses.get(root);
    if (imported === undefined) return undefined;
    if (imported === "namespace")
      return member && extra === undefined && subprocessMethods.has(member)
        ? member
        : "unsupported";
    return member === undefined ? imported : "unsupported";
  };
  const readers = new Set<string>();
  const readsFile = (name: string, member: string) =>
    readers.has(name) || fileReader.test(member) || name === "Bun.file";
  const loaders = new Set<string>();
  const namespaces = new Map<string, boolean>([
    ["Bun", true],
    ["require", false],
    ["process", false],
  ]);
  for (const part of source.statements) {
    if (!ts.isImportDeclaration(part)) continue;
    const specifier = literal(part.moduleSpecifier)?.replace(/^node:/, "");
    const fileSystem = fsModule.test(specifier ?? "");
    const subprocess = subprocessModule.test(specifier ?? "");
    if (
      !fileSystem &&
      !subprocess &&
      specifier !== "module" &&
      specifier !== "process"
    )
      continue;
    const clause = part.importClause;
    if (clause?.phaseModifier === ts.SyntaxKind.TypeKeyword) continue;
    const bindings = clause?.namedBindings;
    const namespace = (name: string) => {
      if (subprocess) subprocesses.set(name, "namespace");
      else namespaces.set(name, fileSystem);
    };
    if (clause?.name) namespace(clause.name.text);
    if (bindings && ts.isNamespaceImport(bindings))
      namespace(bindings.name.text);
    if (bindings && ts.isNamedImports(bindings)) {
      for (const item of bindings.elements) {
        if (item.isTypeOnly) continue;
        const imported = (item.propertyName ?? item.name).text;
        if (subprocess) {
          if (imported === "default") namespace(item.name.text);
          else
            subprocesses.set(
              item.name.text,
              subprocessMethods.has(imported) ? imported : "unsupported",
            );
        } else if (fileSystem && fileReader.test(imported))
          readers.add(item.name.text);
        else if (fileSystem && /^(default|promises)$/.test(imported))
          namespaces.set(item.name.text, true);
        else if (
          (fileSystem && !nonReadingFsMember.test(imported)) ||
          runtimeLoader.has(imported)
        )
          loaders.add(item.name.text);
      }
    }
  }
  const globalProcess =
    subprocesses.size > 0 && !mightShadow(source, "process");
  const isLoader = (name: string, member: string) => {
    const root = name.split(".")[0] ?? "";
    return (
      loaders.has(root) ||
      runtimeLoader.has(member) ||
      fsProbe.test(member) ||
      (root !== name && readers.has(root)) ||
      (!moduleLoad.has(name) &&
        moduleLoaderPrefixes.some((prefix) => name.startsWith(prefix))) ||
      (!readsFile(name, member) &&
        !nonReadingFsMember.test(member) &&
        namespaces.get(root) === true)
    );
  };
  function loaderReference(node: ts.Node | undefined, prefix = ""): boolean {
    const name = prefix + expressionName(node);
    const member = name.split(".").at(-1) ?? "";
    return (
      readsFile(name, member) ||
      isLoader(name, member) ||
      moduleLoad.has(name) ||
      subprocessMethod(name) !== undefined
    );
  }

  function visit(
    node: ts.Node,
    parent?: ts.Node,
    typeOnly = false,
    reference = node,
  ): void {
    if (ts.isImportDeclaration(node)) {
      moduleDependency(node.moduleSpecifier);
      return;
    }
    if (ts.isExternalModuleReference(node)) {
      moduleDependency(node.expression);
      const specifier = literal(node.expression) ?? "";
      if (fsModule.test(specifier) || subprocessModule.test(specifier))
        unsupported();
    }
    if (ts.isExportDeclaration(node)) {
      const { moduleSpecifier, exportClause: clause } = node;
      if (moduleSpecifier) moduleDependency(moduleSpecifier);
      const specifier = literal(moduleSpecifier) ?? "";
      const fromFs = fsModule.test(specifier);
      if (!node.isTypeOnly && subprocessModule.test(specifier)) unsupported();
      if (!node.isTypeOnly && (fromFs || !moduleSpecifier)) {
        const escapes =
          clause && ts.isNamedExports(clause)
            ? clause.elements.some((item) => {
                if (item.isTypeOnly) return false;
                const name = (item.propertyName ?? item.name).text;
                return fromFs
                  ? !nonReadingFsMember.test(name)
                  : readers.has(name) ||
                      loaders.has(name) ||
                      moduleLoad.has(name) ||
                      subprocesses.has(name) ||
                      namespaces.get(name) === true;
              })
            : fromFs;
        if (escapes) unsupported();
      }
      return;
    }
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument))
      moduleDependency(node.argument.literal);
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const callee = ts.skipOuterExpressions(node.expression);
      const name = expressionName(callee);
      const member = name.split(".").at(-1) ?? "";
      const input = node.arguments?.[0];
      if (name === "require.resolve" && (node.arguments?.length ?? 0) > 1)
        unsupported();
      else if (
        callee.kind === ts.SyntaxKind.ImportKeyword ||
        moduleLoad.has(name)
      ) {
        moduleDependency(input);
        const specifier = literal(input) ?? "";
        if (fsModule.test(specifier) || subprocessModule.test(specifier))
          unsupported();
      }
      const subprocess = subprocessMethod(name);
      if (subprocess !== undefined) {
        const path = subprocessTarget(
          subprocess,
          node.arguments ?? [],
          importer,
          globalUrl,
          globalProcess,
        );
        if (path === undefined) unsupported();
        else assetDependency(path);
      }
      if (readsFile(name, member) || member === "Worker")
        assetDependency(assetPath(importer, input, globalUrl));
      if (
        isLoader(name, member) ||
        (ts.isElementAccessExpression(callee) &&
          literal(callee.argumentExpression) === undefined &&
          namespaces.has(expressionName(callee.expression)))
      )
        unsupported();
      if (
        ts.isNewExpression(node) &&
        name === "URL" &&
        expressionName(node.arguments?.[1]) === "import.meta.url"
      )
        assetDependency(assetPath(importer, node, globalUrl));
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      !loaderReference(node.initializer) &&
      node.name.elements.some((element) =>
        loaderReference(
          element.propertyName ?? element.name,
          expressionName(node.initializer) + ".",
        ),
      )
    )
      unsupported();
    if (
      !typeOnly &&
      (ts.isIdentifier(node) || ts.isAccessExpression(node)) &&
      isReferenceUse(reference, parent) &&
      loaderReference(node)
    )
      unsupported();
    const inType = typeOnly || isTypeOnly(node);
    ts.visitEachChild(node, (child) => {
      if (ts.isOuterExpression(node) && node.expression === child)
        visit(child, parent, typeOnly, reference);
      else visit(child, node, inType);
      return child;
    });
  }
  visit(source);
}

function scanImports(
  source: ts.SourceFile,
  moduleDependency: (specifier: string | undefined) => void,
  assetDependency: (path: ts.NewExpression) => void,
): void {
  const constants = new Map<
    string,
    { item: ts.VariableDeclaration; scope: ts.Node }
  >();
  function collect(node: ts.Node, scope: ts.Node): void {
    if (ts.isBlock(node)) scope = node;
    if (ts.isVariableDeclarationList(node) && node.flags & ts.NodeFlags.Const)
      for (const item of node.declarations)
        if (
          ts.isIdentifier(item.name) &&
          literal(item.initializer) !== undefined
        )
          constants.set(item.name.text, { item, scope });
    ts.visitEachChild(node, (child) => {
      collect(child, scope);
      return child;
    });
  }
  collect(source, source);
  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node))
      moduleDependency(literal(node.moduleSpecifier));
    if (ts.isExportDeclaration(node) && node.moduleSpecifier)
      moduleDependency(literal(node.moduleSpecifier));
    if (ts.isExternalModuleReference(node))
      moduleDependency(literal(node.expression));
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument))
      moduleDependency(literal(node.argument.literal));
    if (ts.isNewExpression(node)) assetDependency(node);
    if (ts.isCallExpression(node)) {
      const callee = ts.skipOuterExpressions(node.expression);
      if (
        callee.kind === ts.SyntaxKind.ImportKeyword ||
        moduleLoad.has(expressionName(callee))
      ) {
        const input = node.arguments?.[0];
        const binding =
          input && ts.isIdentifier(input)
            ? constants.get(input.text)
            : undefined;
        const resolved =
          input &&
          ts.isIdentifier(input) &&
          binding &&
          input.pos >= binding.scope.pos &&
          input.end <= binding.scope.end &&
          !mightShadow(source, input.text, binding.item)
            ? literal(binding.item.initializer)
            : undefined;
        moduleDependency(literal(input) ?? resolved);
      }
    }
    ts.visitEachChild(node, (child) => {
      visit(child);
      return child;
    });
  }
  visit(source);
}

async function scanTree(
  tree: DependencyTree,
  label: DependencyUncertainty["tree"],
  reverse: Map<string, Set<string>>,
  uncertainties: DependencyUncertainty[],
  importsOnly: boolean,
): Promise<void> {
  const report = (file: string, reason: string) => {
    uncertainties.push({ tree: label, file, reason });
  };
  const edge = (path: string, consumer: string) => {
    const consumers = reverse.get(path) ?? new Set<string>();
    consumers.add(consumer);
    reverse.set(path, consumers);
  };
  const paths = new Set(tree.paths.filter(repositoryPath));
  if (paths.size !== new Set(tree.paths).size) report(".", "invalid-tree-path");
  for (const { dependency, consumer } of tree.runtimeLoads ?? []) {
    if (paths.has(dependency) && paths.has(consumer))
      edge(dependency, consumer);
    else
      report(
        repositoryPath(consumer) ? consumer : ".",
        "missing-runtime-input",
      );
  }
  if (paths.size === 0) {
    report(".", "empty-tree");
    return;
  }

  const configs = new Map<string, Record<string, unknown>>();
  const compiler = new Map<string, Record<string, unknown>>();
  const mount = resolve("/.affected-dependencies", label).replaceAll("\\", "/");
  const projectPath = mount + "/tsconfig.json";
  const files = new Map<string, string>();
  const originalPaths = new Map<string, string>();
  for (const path of paths) {
    const typescript = compilerConfig.test(path);
    if (typescript || /(?:^|\/)package\.json$/.test(path)) {
      try {
        const value: unknown = JSON.parse(tree.readFile(path) ?? "");
        const config = object(value);
        if (config !== value) report(path, "unsupported-config");
        else (typescript ? compiler : configs).set(path, config);
      } catch {
        report(path, "invalid-config");
      }
    }
    const suffix = sourceFile.exec(path)?.[0];
    if (!suffix) continue;
    const contents = tree.readFile(path);
    const virtual = mount + "/" + files.size + suffix;
    if (contents === undefined) report(path, "missing-source");
    else {
      files.set(virtual, contents);
      originalPaths.set(virtual, path);
    }
  }
  const compilerConfigs = resolveCompilerConfigs(compiler, report);
  if (files.size === 0) return;
  files.set(
    projectPath,
    JSON.stringify({
      compilerOptions: {
        allowJs: true,
        noLib: true,
        noResolve: true,
        types: [],
      },
      files: [...originalPaths.keys()],
    }),
  );

  const api = new API({
    fs: createVirtualFileSystem(Object.fromEntries(files)),
  });
  try {
    const snapshot = await api.updateSnapshot({ openProjects: [projectPath] });
    const program = snapshot.getProject(projectPath)?.program;
    if (!program) {
      report(".", "unavailable-parser-project");
      return;
    }
    for (const { fileName } of await program.getSyntacticDiagnostics())
      report(originalPaths.get(fileName ?? "") ?? ".", "invalid-source");
    for (const [absolute, importer] of originalPaths) {
      const source = await program.getSourceFile(absolute);
      if (!source) {
        report(importer, "missing-parser-source");
        continue;
      }
      for (const reference of source.referencedFiles) {
        const path = posix.join(posix.dirname(importer), reference.fileName);
        if (paths.has(path)) edge(path, importer);
        else report(importer, "unresolved-module");
      }
      const [, nearest] = closestConfig(
        importer,
        "tsconfig.json",
        compilerConfigs,
      );
      const configurations = [
        ...new Set([nearest, ...compilerConfigs.values()]),
      ];
      const resolveModule = (
        specifier: string,
        configuration: CompilerConfig | undefined,
      ) =>
        moduleTargets(
          importer,
          specifier,
          configs,
          configuration,
          paths,
          importsOnly ? nearest : undefined,
        );
      const moduleDependency = (specifier: string | undefined) => {
        if (specifier === undefined)
          return report(importer, "nonliteral-module");
        for (const target of new Set(
          configurations.flatMap((config) => resolveModule(specifier, config)),
        )) {
          if (target === undefined) report(importer, "unresolved-module");
          else {
            edge(target, importer);
            if (!sourceFile.test(target) && !target.endsWith(".json"))
              report(importer, "unsupported-module-format");
          }
        }
      };
      if (importsOnly)
        scanImports(source, moduleDependency, (node) => {
          const path = assetPath(importer, node, true);
          if (path && paths.has(path)) edge(path, importer);
        });
      else
        scanDependencies(
          source,
          importer,
          (node) => moduleDependency(literal(node)),
          (path) => {
            if (path === undefined) report(importer, "nonliteral-asset");
            else if (paths.has(path)) edge(path, importer);
            else report(importer, "unresolved-asset");
          },
          () => report(importer, "unsupported-loader"),
        );
    }
  } finally {
    await api.close();
  }
}

export async function inventoryDependencies(
  base: DependencyTree,
  tested: DependencyTree | null,
): Promise<DependencyInventory> {
  const reverse = new Map<string, Set<string>>();
  const uncertainties: DependencyUncertainty[] = [];
  for (const [label, tree] of [
    ["base", base],
    ["tested", tested],
  ] as const) {
    if (!tree) continue;
    try {
      await scanTree(tree, label, reverse, uncertainties, tested === null);
    } catch {
      uncertainties.push({
        tree: label,
        file: ".",
        reason: "unavailable-tree",
      });
    }
  }
  uncertainties.sort(
    (a, b) =>
      a.tree.localeCompare(b.tree) ||
      a.file.localeCompare(b.file) ||
      a.reason.localeCompare(b.reason),
  );
  const known = new Set(
    [...base.paths, ...(tested?.paths ?? [])].filter(repositoryPath),
  );
  return {
    reverseConsumers: new Map(
      [...reverse].map(([path, consumers]) => [path, [...consumers].sort()]),
    ),
    uncertainties,
    consumersOf(paths) {
      const pending = [...new Set(paths)];
      const visited = new Set(pending);
      const consumers: string[] = [];
      for (const path of pending) {
        for (const consumer of reverse.get(path) ?? []) {
          if (visited.has(consumer)) continue;
          visited.add(consumer);
          pending.push(consumer);
          consumers.push(consumer);
        }
      }
      return {
        consumers: consumers.sort(),
        unknownPaths: [
          ...new Set(paths.filter((path) => !known.has(path))),
        ].sort(),
      };
    },
  };
}
