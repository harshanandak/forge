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

const sourceFile = /(?:\.d)?\.(?:[cm][jt]s|[jt]sx?)$/;
const fsModule = /^(?:node:)?fs(?:\/promises)?$/;
const fsProbe =
  /^(?:(?:access|exists|l?stat|opendir|readdir)(?:Sync)?|openSync|readSync)$/;
const moduleLoad =
  /^(?:require(?:\.resolve)?|module\.require|import\.meta\.resolve)$/;
const runtimeLoader = /^(?:createRequire|dlopen|eval|registerHooks|chdir)$/;
const fileReader = /^(?:readFile(?:Sync)?|createReadStream|readJson(?:Sync)?)$/;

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
  if (source === stem) extensions.push(".json");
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

function closestConfig(
  file: string,
  name: string,
  configs: ReadonlyMap<string, Record<string, unknown>>,
): [string, Record<string, unknown>] {
  let directory = posix.dirname(file);
  while (true) {
    const config = configs.get(posix.join(directory, name));
    if (config) return [directory, config];
    if (directory === ".") return [directory, {}];
    directory = posix.dirname(directory);
  }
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
  paths: ReadonlySet<string>,
): (string | undefined)[] {
  const resolvePath = (path: string): (string | undefined)[] =>
    paths.has(posix.join(path, "package.json"))
      ? [undefined]
      : candidates(path).filter((entry) => paths.has(entry));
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

  const [configDir, configuration] = closestConfig(
    importer,
    "tsconfig.json",
    configs,
  );
  const options = object(configuration["compilerOptions"]);
  const tsconfig = posix.join(configDir, "tsconfig.json");
  const baseUrl = options["baseUrl"];
  if (typeof baseUrl === "string" && /^\/|[:\\]/.test(baseUrl))
    return [tsconfig, undefined];
  const aliasRoot =
    typeof baseUrl === "string" ? posix.join(configDir, baseUrl) : configDir;
  const aliases = object(options["paths"]);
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
      return resolvePath(posix.join(aliasRoot, path));
    });
    return [tsconfig, ...resolved(targets)];
  }
  if (typeof baseUrl === "string") {
    const local = resolvePath(posix.join(aliasRoot, specifier));
    if (local.length > 0) return [tsconfig, ...local];
  }

  const [packageDir, pkg] = closestConfig(importer, "package.json", configs);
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
  return node &&
    (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
    ? node.text
    : undefined;
}

function expressionName(node: ts.Node | undefined): string {
  if (!node) return "";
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

function assetPath(
  importer: string,
  node: ts.Node | undefined,
): string | undefined {
  const direct = literal(node);
  if (direct !== undefined) return posix.normalize(direct);
  if (!node) return undefined;
  const directory = posix.dirname(importer);
  if (ts.isNewExpression(node) && expressionName(node.expression) === "URL") {
    const [value, base] = node.arguments ?? [];
    const relative = literal(value);
    if (
      relative &&
      expressionName(base) === "import.meta.url" &&
      !/[:\\?#]/.test(relative) &&
      !relative.startsWith("/")
    ) {
      try {
        return posix.join(directory, decodeURIComponent(relative));
      } catch {
        return undefined;
      }
    }
  }
  if (!ts.isCallExpression(node)) return undefined;
  const name = expressionName(node.expression).split(".").at(-1);
  const [base, ...parts] = node.arguments;
  if (name === "fileURLToPath") return assetPath(importer, base);
  if (name !== "join" && name !== "resolve") return undefined;
  const root = expressionName(base);
  const fromModule = root === "__dirname" || root === "import.meta.dirname";
  const fromCwd =
    base &&
    ts.isCallExpression(base) &&
    expressionName(base.expression) === "process.cwd";
  const segments = parts.map(literal);
  if (
    (!fromModule && !fromCwd) ||
    segments.some((s) => s === undefined || posix.isAbsolute(s))
  )
    return undefined;
  return posix.join(fromModule ? directory : ".", ...(segments as string[]));
}

function scanDependencies(
  source: ts.SourceFile,
  importer: string,
  moduleDependency: (node: ts.Node | undefined) => void,
  assetDependency: (path: string | undefined) => void,
  unsupported: () => void,
): void {
  const readers = new Set<string>();
  const readsFile = (name: string) =>
    readers.has(name) || fileReader.test(name);
  const loaders = new Set<string>();
  const namespaces = new Map<string, boolean>(
    ["Bun", "require", "process"].map((name) => [name, false]),
  );
  for (const part of source.statements) {
    if (!ts.isImportDeclaration(part)) continue;
    const specifier = literal(part.moduleSpecifier)?.replace(/^node:/, "");
    const fileSystem = fsModule.test(specifier ?? "");
    if (!fileSystem && specifier !== "module" && specifier !== "process")
      continue;
    const clause = part.importClause;
    if (clause?.phaseModifier === ts.SyntaxKind.TypeKeyword) continue;
    const bindings = clause?.namedBindings;
    if (clause?.name) namespaces.set(clause.name.text, fileSystem);
    if (bindings && ts.isNamespaceImport(bindings))
      namespaces.set(bindings.name.text, fileSystem);
    if (bindings && ts.isNamedImports(bindings)) {
      for (const item of bindings.elements) {
        if (item.isTypeOnly) continue;
        const imported = (item.propertyName ?? item.name).text;
        if (
          runtimeLoader.test(imported) ||
          (fileSystem && (imported === "open" || fsProbe.test(imported)))
        )
          loaders.add(item.name.text);
        else if (fileSystem && fileReader.test(imported))
          readers.add(item.name.text);
        else if (fileSystem && /^(default|promises)$/.test(imported))
          namespaces.set(item.name.text, true);
      }
    }
  }
  const isLoader = (name: string, member: string) =>
    loaders.has(member) ||
    runtimeLoader.test(member) ||
    fsProbe.test(member) ||
    (member === "open" && namespaces.get(name.split(".")[0] ?? "") === true);
  function loaderReference(node: ts.Node | undefined, prefix = ""): boolean {
    const name = prefix + expressionName(node);
    const member = name.split(".").at(-1) ?? "";
    return (
      readsFile(member) ||
      isLoader(name, member) ||
      moduleLoad.test(name) ||
      name === "Bun.file"
    );
  }

  function visit(node: ts.Node): ts.Node {
    if (ts.isImportDeclaration(node)) moduleDependency(node.moduleSpecifier);
    if (ts.isExternalModuleReference(node)) moduleDependency(node.expression);
    if (ts.isExportDeclaration(node)) {
      const { moduleSpecifier, exportClause: clause } = node;
      if (moduleSpecifier) moduleDependency(moduleSpecifier);
      const fromFs = fsModule.test(literal(moduleSpecifier) ?? "");
      if (!node.isTypeOnly && (fromFs || !moduleSpecifier)) {
        const escapes =
          clause && ts.isNamedExports(clause)
            ? clause.elements.some((item) => {
                if (item.isTypeOnly) return false;
                const name = (item.propertyName ?? item.name).text;
                return fromFs
                  ? readsFile(name) ||
                      isLoader(name, name) ||
                      /^(default|open|promises)$/.test(name)
                  : readers.has(name) ||
                      loaders.has(name) ||
                      namespaces.get(name) === true;
              })
            : fromFs;
        if (escapes) unsupported();
      }
    }
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument))
      moduleDependency(node.argument.literal);
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const name = expressionName(node.expression);
      const member = name.split(".").at(-1) ?? "";
      const input = node.arguments?.[0];
      if (
        node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        moduleLoad.test(name)
      )
        moduleDependency(input);
      if (readsFile(member) || name === "Bun.file" || member === "Worker")
        assetDependency(assetPath(importer, input));
      if (
        isLoader(name, member) ||
        (ts.isElementAccessExpression(node.expression) &&
          literal(node.expression.argumentExpression) === undefined &&
          namespaces.has(expressionName(node.expression.expression))) ||
        (ts.isCallExpression(node) &&
          node.arguments.some((argument) => loaderReference(argument)))
      )
        unsupported();
      if (
        ts.isNewExpression(node) &&
        name === "URL" &&
        expressionName(node.arguments?.[1]) === "import.meta.url"
      )
        assetDependency(assetPath(importer, node));
    }
    if (
      ts.isVariableDeclaration(node) &&
      (loaderReference(node.initializer) ||
        (ts.isObjectBindingPattern(node.name) &&
          node.name.elements.some((element) =>
            loaderReference(
              element.propertyName ?? element.name,
              expressionName(node.initializer) + ".",
            ),
          )))
    )
      unsupported();
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      loaderReference(node.right)
    )
      unsupported();
    ts.visitEachChild(node, visit);
    return node;
  }
  visit(source);
}

async function scanTree(
  tree: DependencyTree,
  label: DependencyUncertainty["tree"],
  reverse: Map<string, Set<string>>,
  uncertainties: DependencyUncertainty[],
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
  const mount = resolve("/.affected-dependencies", label).replaceAll("\\", "/");
  const projectPath = mount + "/tsconfig.json";
  const files = new Map<string, string>();
  const originalPaths = new Map<string, string>();
  for (const path of paths) {
    if (/(^|\/)(package|tsconfig)\.json$/.test(path)) {
      try {
        const value: unknown = JSON.parse(tree.readFile(path) ?? "");
        const config = object(value);
        const options = object(config["compilerOptions"]);
        if (
          config !== value ||
          config["extends"] !== undefined ||
          ["rootDirs", "moduleSuffixes", "typeRoots"].some(
            (key) => options[key] !== undefined,
          )
        )
          report(path, "unsupported-config");
        configs.set(path, config);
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
      scanDependencies(
        source,
        importer,
        (node) => {
          const specifier = literal(node);
          if (specifier === undefined)
            return report(importer, "nonliteral-module");
          const targets = moduleTargets(importer, specifier, configs, paths);
          for (const target of targets) {
            if (target === undefined) report(importer, "unresolved-module");
            else {
              edge(target, importer);
              if (!sourceFile.test(target) && !target.endsWith(".json"))
                report(importer, "unsupported-module-format");
            }
          }
        },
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
  tested: DependencyTree,
): Promise<DependencyInventory> {
  const reverse = new Map<string, Set<string>>();
  const uncertainties: DependencyUncertainty[] = [];
  for (const [label, tree] of [
    ["base", base],
    ["tested", tested],
  ] as const) {
    try {
      await scanTree(tree, label, reverse, uncertainties);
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
    [...base.paths, ...tested.paths].filter(repositoryPath),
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
