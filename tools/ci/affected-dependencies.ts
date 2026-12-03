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

const sourceFile = /\.(?:[cm][jt]s|[jt]sx?)$/;
const moduleLoads = new Set([
  "require",
  "require.resolve",
  "module.require",
  "import.meta.resolve",
]);
const runtimeLoaders = new Set([
  "createRequire",
  "dlopen",
  "eval",
  "registerHooks",
  "openSync",
  "readSync",
  "readdir",
  "readdirSync",
  "chdir",
]);
const fileReaders = new Set([
  "readFile",
  "readFileSync",
  "createReadStream",
  "readJson",
  "readJsonSync",
]);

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
  const source = path.replace(/(^|\/)dist\//, "$1");
  const stem = source.replace(/\.[cm]?jsx?$/, "");
  if (source === stem && posix.extname(source))
    return [path, source].filter(repositoryPath);
  const extensions = source.endsWith(".mjs")
    ? [".mts", ".d.mts"]
    : source.endsWith(".cjs")
      ? [".cts", ".d.cts"]
      : [".ts", ".tsx", ".d.ts", ".js", ".jsx", ".json"];
  return [
    path,
    source,
    ...extensions.map((ext) => stem + ext),
    ...extensions.map((ext) => posix.join(source, "index" + ext)),
  ].filter(repositoryPath);
}

function conditionalTargets(value: unknown): (string | undefined)[] {
  if (typeof value === "string") return [value];
  const children = Array.isArray(value) ? value : Object.values(object(value));
  return children.length > 0
    ? children.flatMap(conditionalTargets)
    : [undefined];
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
): string[] | undefined {
  const resolvePath = (path: string) =>
    candidates(path).filter((entry) => paths.has(entry));
  if (/^\.{1,2}(\/|$)/.test(specifier))
    return resolvePath(posix.join(posix.dirname(importer), specifier));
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
  const baseUrl = options["baseUrl"];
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
      return undefined;
    const targets = values.flatMap((value: string) =>
      resolvePath(posix.join(aliasRoot, value.replaceAll("*", capture))),
    );
    return targets.length > 0 ? targets : undefined;
  }
  if (typeof baseUrl === "string") {
    const local = resolvePath(posix.join(aliasRoot, specifier));
    if (local.length > 0) return local;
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
    return branches.every((branch) => branch.length > 0)
      ? branches.flat()
      : undefined;
  }
  const root = configs.get("package.json") ?? {};
  const external =
    packageName &&
    [pkg, root].some((manifest) =>
      [
        "dependencies",
        "devDependencies",
        "peerDependencies",
        "optionalDependencies",
      ].some((field) => Object.hasOwn(object(manifest[field]), packageName)),
    );
  return external ? [] : undefined;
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
  const readers = new Set(fileReaders);
  const loaders = new Set(runtimeLoaders);
  const namespaces = new Set(["Bun", "require", "process"]);
  for (const part of source.statements) {
    if (!ts.isImportDeclaration(part)) continue;
    const specifier = literal(part.moduleSpecifier)?.replace(/^node:/, "");
    const fileSystem = specifier === "fs" || specifier === "fs/promises";
    if (!fileSystem && specifier !== "module" && specifier !== "process")
      continue;
    const clause = part.importClause;
    const bindings = clause?.namedBindings;
    if (clause?.name) namespaces.add(clause.name.text);
    if (bindings && ts.isNamespaceImport(bindings))
      namespaces.add(bindings.name.text);
    if (bindings && ts.isNamedImports(bindings)) {
      for (const item of bindings.elements) {
        const imported = (item.propertyName ?? item.name).text;
        if (runtimeLoaders.has(imported)) loaders.add(item.name.text);
        else if (fileSystem && fileReaders.has(imported))
          readers.add(item.name.text);
      }
    }
  }
  function loaderReference(node: ts.Node | undefined): boolean {
    const name = expressionName(node);
    const member = name.split(".").at(-1) ?? "";
    return (
      readers.has(member) ||
      loaders.has(member) ||
      moduleLoads.has(name) ||
      name === "Bun.file"
    );
  }

  function visit(node: ts.Node): ts.Node {
    if (ts.isImportDeclaration(node)) moduleDependency(node.moduleSpecifier);
    if (ts.isExternalModuleReference(node)) moduleDependency(node.expression);
    if (ts.isExportDeclaration(node) && node.moduleSpecifier)
      moduleDependency(node.moduleSpecifier);
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument))
      moduleDependency(node.argument.literal);
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const name = expressionName(node.expression);
      const member = name.split(".").at(-1) ?? "";
      const input = node.arguments?.[0];
      if (
        node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        moduleLoads.has(name)
      )
        moduleDependency(input);
      if (readers.has(member) || name === "Bun.file" || member === "Worker")
        assetDependency(assetPath(importer, input));
      if (
        loaders.has(member) ||
        (ts.isElementAccessExpression(node.expression) &&
          literal(node.expression.argumentExpression) === undefined &&
          namespaces.has(expressionName(node.expression.expression)))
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
            loaderReference(element.propertyName ?? element.name),
          )))
    )
      unsupported();
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      loaderReference(node.right)
    )
      unsupported();
    if (ts.isCallExpression(node) && node.arguments.some(loaderReference))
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
  const report = (file: string, reason: string) =>
    uncertainties.push({ tree: label, file, reason });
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
  const mount = resolve(".affected-dependencies", label).replaceAll("\\", "/");
  const projectPath = mount + "/tsconfig.json";
  const files = new Map<string, string>();
  for (const path of paths) {
    if (/(^|\/)(package|tsconfig)\.json$/.test(path)) {
      try {
        const value: unknown = JSON.parse(tree.readFile(path) ?? "");
        const config = object(value);
        const options = object(config["compilerOptions"]);
        if (
          config !== value ||
          config["extends"] !== undefined ||
          options["rootDirs"] !== undefined ||
          options["moduleSuffixes"] !== undefined
        )
          report(path, "unsupported-config");
        configs.set(path, config);
      } catch {
        report(path, "invalid-config");
      }
    }
    if (!sourceFile.test(path)) continue;
    const contents = tree.readFile(path);
    if (contents === undefined) report(path, "missing-source");
    else files.set(mount + "/" + path, contents);
  }
  if (files.size === 0) return;
  const sourcePaths = [...files.keys()];
  files.set(
    projectPath,
    JSON.stringify({
      compilerOptions: {
        allowJs: true,
        noLib: true,
        noResolve: true,
        types: [],
      },
      files: sourcePaths,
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
      report(
        fileName?.startsWith(mount + "/")
          ? fileName.slice(mount.length + 1)
          : ".",
        "invalid-source",
      );
    for (const absolute of sourcePaths) {
      const importer = absolute.slice(mount.length + 1);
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
          if (specifier === undefined) {
            report(importer, "nonliteral-module");
            return;
          }
          const targets = moduleTargets(importer, specifier, configs, paths);
          if (
            !targets ||
            (targets.length === 0 && /^\.{1,2}(\/|$)/.test(specifier))
          )
            report(importer, "unresolved-module");
          for (const target of targets ?? []) {
            edge(target, importer);
            if (!sourceFile.test(target) && !target.endsWith(".json"))
              report(importer, "unsupported-module-format");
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
