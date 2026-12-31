import { lstatSync, type BigIntStats, type Stats } from "node:fs";
import type { PrivateFiles } from "../../ports/private-files.ts";

/** The Administrators group owns what an elevated user creates; it is the one other owner accepted. */
const ADMINISTRATORS = "S-1-5-32-544";
const SYSTEM = "S-1-5-18";
const TRUSTED_INSTALLER =
  "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
const AUTHENTICATED_USERS = "S-1-5-11";
const CREATOR_OWNER = "S-1-3-0";
const OWNER_RIGHTS = "S-1-3-4";
const DIRECTORY_READ_EXECUTE = 0xa01200a9;
const ADD_SUBDIRECTORY = 0x4;

export function privateEntry(path: string, directory: boolean): boolean {
  let info: Stats;
  try {
    info = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  const plain = directory
    ? info.isDirectory()
    : info.isFile() && info.nlink === 1;
  if (!plain || info.isSymbolicLink())
    throw new Error("Private entry is not a plain guarded path");
  if (process.platform === "win32") return true;
  const uid = process.getuid?.();
  if (uid !== undefined && info.uid !== uid)
    throw new Error("Private entry is not owned by this user");
  if ((info.mode & 0o077) !== 0)
    throw new Error("Private entry is not private");
  return true;
}

export class NonPrivateDeviceFolder extends Error {}

export const accessReasons = {
  owner: "The folder has an untrusted owner",
  unknown: "Forge cannot verify the folder permissions",
  modify: "Other accounts can modify the folder",
  delete: "Other accounts can delete the folder",
  children: "Other accounts can delete child entries",
  create: "Other accounts can create subfolders",
  permissions: "Other accounts can change permissions",
  ownership: "Other accounts can take ownership",
  attributes: "Other accounts can change folder attributes",
  write: "Other accounts can write to the folder",
};
type Report = (reason: keyof typeof accessReasons) => void;

function deniedRight(rights: string): keyof typeof accessReasons {
  const mask = Number(rights);
  if (rights === "FA" || rights === "GA" || (mask & 0x301bf) === 0x301bf)
    return "modify";
  if (rights === "WD" || mask & 0x40000) return "permissions";
  if (rights === "WO" || mask & 0x80000) return "ownership";
  if (rights === "DT" || mask & 0x40) return "children";
  if (rights === "SD" || mask & 0x10000) return "delete";
  if (
    rights === "FW" ||
    rights === "GW" ||
    rights === "DC" ||
    mask & 0x40000002
  )
    return "write";
  if (rights === "LC" || mask & 4) return "create";
  if (rights === "CR" || rights === "SW" || mask & 0x110) return "attributes";
  return "unknown";
}

export interface DeviceDirectory {
  readonly owned?: boolean;
  readonly dev?: bigint;
  readonly ino?: bigint;
  readonly realPath: string;
  safe(volumeRoot: boolean, childExists: boolean, report?: Report): boolean;
  close(): void;
}

export interface PrivateFileGuard {
  inspectDeviceDirectory?(path: string, junction?: boolean): DeviceDirectory;
  directory(path: string, created?: boolean): void;
  file(path: string): void;
  holdDirectory?(path: string): () => void;
}

function accessEntries(descriptor: string): string[][] | undefined {
  const body = /^D:[A-Z]*((?:\([^()]*\))*)$/.exec(descriptor)?.[1];
  if (body === undefined) return;
  return [...body.matchAll(/\(([^()]*)\)/g)].map((match) =>
    match[1]!.split(";"),
  );
}

function canRepairFile(
  descriptor: string,
  trustees: readonly string[],
): boolean {
  const entries = accessEntries(descriptor);
  if (!entries) return false;
  if (
    entries.some(
      (ace) =>
        ace.length !== 6 || ace[0] !== "A" || ace[3] !== "" || ace[4] !== "",
    )
  )
    return false;
  const own = (ace: readonly string[]): boolean => trustees.includes(ace[5]!);
  return entries.some(
    (ace) => own(ace) && ace[2] === "FA" && !ace[1]!.includes("IO"),
  );
}

function safeDirectoryRights(rights: string, allowAddSubdirectory: boolean) {
  if (/^0x[0-9a-f]{1,8}$/i.test(rights)) {
    const allowed = allowAddSubdirectory
      ? DIRECTORY_READ_EXECUTE | ADD_SUBDIRECTORY
      : DIRECTORY_READ_EXECUTE;
    return (Number(rights) & ~allowed) === 0;
  }
  return (
    allowAddSubdirectory
      ? /^(?:GR|GX|FR|FX|RC|CC|SW|WP|LO|LC)+$/
      : /^(?:GR|GX|FR|FX|RC|CC|SW|WP|LO)+$/
  ).test(rights);
}

function safeDeviceAncestor(
  native: PrivateFiles,
  path: string,
  volumeRoot: boolean,
  childExists: boolean,
  report?: Report,
): boolean {
  const owner = native.owner(path);
  if (
    owner !== native.sid &&
    owner !== SYSTEM &&
    owner !== ADMINISTRATORS &&
    !(volumeRoot && owner === TRUSTED_INSTALLER)
  ) {
    report?.("owner");
    return false;
  }
  const entries = accessEntries(native.read(path));
  return (
    entries?.every((ace) => {
      const [type, flags, rights, object, inheritedObject, trustee] = ace;
      if (
        ace.length !== 6 ||
        flags === undefined ||
        !rights ||
        object !== "" ||
        inheritedObject !== "" ||
        !trustee
      )
        return false;
      if (type === "D") return true;
      if (type !== "A") return false;
      if (
        trustee === native.sid ||
        native.aliases?.includes(trustee) ||
        trustee === "SY" ||
        trustee === SYSTEM ||
        trustee === "BA" ||
        trustee === ADMINISTRATORS
      )
        return true;
      const inheritance: readonly string[] = flags.match(/../g) ?? [];
      const inheritOnly = inheritance.includes("IO");
      if (inheritOnly && (childExists || !inheritance.includes("CI")))
        return true;
      if (inheritOnly && (trustee === "CO" || trustee === CREATOR_OWNER))
        return true;
      if (!inheritOnly && (trustee === "OW" || trustee === OWNER_RIGHTS))
        return true;
      const allowVolumeRootSubdirectoryCreation =
        volumeRoot &&
        childExists &&
        (trustee === "AU" || trustee === AUTHENTICATED_USERS);
      const allowed = safeDirectoryRights(
        rights,
        allowVolumeRootSubdirectoryCreation,
      );
      if (!allowed) report?.(deniedRight(rights));
      return allowed;
    }) ?? false
  );
}

function powershellLiteral(value: string): string {
  return `'${value.replace(/['\u2018-\u201b]/g, "$&$&")}'`;
}

interface DeviceFolderGuard extends PrivateFileGuard {
  parent(path: string, childExists: boolean): string | undefined;
}

export class PrivateAccessFailure extends Error {
  kind: "owner" | "link" | "shared" | "disk" = "shared";
}

function refusePrivateAcl(
  path: string,
  kind: PrivateAccessFailure["kind"] = "shared",
  cause?: unknown,
): never {
  const failure = new PrivateAccessFailure(
    `Private ACL refused: ${path}; remove unexpected ACL entries and grant only the current user full control before retrying`,
    { cause },
  );
  failure.kind = kind;
  throw failure;
}

export function protectPrivateFile(native: PrivateFiles, path: string): void {
  let descriptor: string;
  try {
    native.protect(path, `D:P(A;;FA;;;${native.sid})`);
    descriptor = native.read(path);
  } catch (cause) {
    refusePrivateAcl(path, "disk", cause);
  }
  if (
    ![native.sid, ...(native.aliases ?? [])].some(
      (sid) =>
        descriptor === `D:P(A;;FA;;;${sid})` ||
        descriptor === `D:PAI(A;;FA;;;${sid})`,
    )
  )
    refusePrivateAcl(path);
}

export function requirePrivateEntry(
  native: PrivateFiles,
  path: string,
  directory: boolean,
  requireOwner: boolean | "device" = false,
): BigIntStats {
  const info = lstatSync(path, { bigint: true });
  if (
    info.isSymbolicLink() ||
    (directory ? !info.isDirectory() : !info.isFile()) ||
    (!directory && info.nlink !== 1n)
  )
    refusePrivateAcl(path, "link");
  if (requireOwner) {
    let owner: string | undefined;
    try {
      owner = native.owner(path);
    } catch (cause) {
      refusePrivateAcl(path, "disk", cause);
    }
    const group =
      requireOwner === "device" ? native.defaultOwnerGroup : ADMINISTRATORS;
    if (owner === undefined || (owner !== native.sid && owner !== group))
      refusePrivateAcl(path, owner === undefined ? "disk" : "owner");
  }
  return info;
}

/** Windows can change a DACL without changing stat times; always read it natively. */
export function privateFileGuard(
  native: PrivateFiles,
  options: {
    readonly protectDirectories?: boolean;
    readonly requireOwner?: boolean | "device";
    readonly verifyOnly?: boolean;
  } = {},
): DeviceFolderGuard {
  const fail = refusePrivateAcl;
  function verify(path: string, directory: boolean, created = false): void {
    const info = requirePrivateEntry(
      native,
      path,
      directory,
      options.requireOwner ?? false,
    );
    const entry = `(A;OICI;FA;;;${native.sid})`;
    const ownTrustees = [native.sid, ...(native.aliases ?? [])];
    const trustees = ownTrustees.join("|");
    const borrowedDirectory = directory && options.protectDirectories === false;
    const privateAcl = (sddl: string): boolean =>
      new RegExp(
        `^D:${directory && !borrowedDirectory ? "P(?:AI)?" : "(?:P)?(?:AI)?"}\\(A;${directory ? (borrowedDirectory ? "OICI(?:ID)?" : "OICI") : "(?:ID)?"};FA;;;(?:${trustees})\\)$`,
      ).test(sddl);
    try {
      if (!privateAcl(native.read(path))) {
        if (
          directory &&
          options.verifyOnly &&
          options.requireOwner === "device"
        )
          throw new NonPrivateDeviceFolder(
            "The device folder does not have a private access list.",
          );
        if (
          options.verifyOnly ||
          !directory ||
          (options.protectDirectories === false && !created)
        )
          fail(path);
        const before = lstatSync(path, { bigint: true });
        if (before.dev !== info.dev || before.ino !== info.ino) fail(path);
        native.protect(path, `D:P${entry}`);
        if (!privateAcl(native.read(path))) fail(path);
      }
      const after = lstatSync(path, { bigint: true });
      if (after.dev !== info.dev || after.ino !== info.ino) fail(path);
    } catch (error) {
      if (error instanceof NonPrivateDeviceFolder) throw error;
      const prefix = `Private ACL verification failed for ${path}.`;
      if (directory)
        throw new Error(
          options.protectDirectories === false
            ? `${prefix} Move the store into a folder only you can access.`
            : `${prefix} The Forge folder could not be made private.`,
          { cause: error },
        );
      let owner: string | undefined;
      let descriptor: string | undefined;
      try {
        owner = native.owner(path);
        descriptor = native.read(path);
      } catch {
        owner = undefined;
        descriptor = undefined;
      }
      if (owner !== native.sid)
        throw new Error(
          `${prefix} Owner: ${owner ?? "unknown"}. Ask that owner or an administrator to review its permissions.`,
          { cause: error },
        );
      if (descriptor === undefined || !canRepairFile(descriptor, ownTrustees))
        throw new Error(
          `${prefix} Its access restrictions require review by the owner or an administrator before repair.`,
          { cause: error },
        );
      const literal = powershellLiteral(path);
      const replacement = `D:P(A;;FA;;;${native.sid})`;
      const repair = `$acl = New-Object System.Security.AccessControl.FileSecurity; $acl.SetSecurityDescriptorSddlForm(${powershellLiteral(replacement)}, [System.Security.AccessControl.AccessControlSections]::Access); $item = Get-Item -LiteralPath ${literal}; if ($PSVersionTable.PSEdition -eq ${powershellLiteral("Core")}) { [System.IO.FileSystemAclExtensions]::SetAccessControl($item, $acl) } else { $item.SetAccessControl($acl) }`;
      throw new Error(
        `${prefix} Stop Forge connections, then repair and retry. Repair in PowerShell:\n${repair}`,
        { cause: error },
      );
    }
  }
  return {
    ...(native.inspectDirectory && {
      inspectDeviceDirectory(path: string, junction?: boolean) {
        const folder = native.inspectDirectory!(path, junction);
        return {
          owned: folder.owner === native.sid,
          dev: folder.dev,
          ino: folder.ino,
          realPath: folder.realPath,
          safe: (volumeRoot: boolean, childExists: boolean, report?: Report) =>
            safeDeviceAncestor(
              {
                ...native,
                owner: () => folder.owner,
                read: () => folder.descriptor,
              },
              path,
              volumeRoot,
              childExists,
              report,
            ),
          close: () => folder.close(),
        };
      },
    }),
    parent(path, childExists) {
      const before = lstatSync(path, { bigint: true });
      let reason: keyof typeof accessReasons = "unknown";
      const safe = safeDeviceAncestor(
        native,
        path,
        false,
        childExists,
        (found) => {
          reason = found;
        },
      );
      const after = lstatSync(path, { bigint: true });
      const same = after.dev === before.dev && after.ino === before.ino;
      return safe && same ? undefined : accessReasons[reason];
    },
    directory: (path, created) => verify(path, true, created),
    file: (path) => verify(path, false),
    ...(native.holdDirectory && {
      holdDirectory: native.holdDirectory.bind(native),
    }),
  };
}
