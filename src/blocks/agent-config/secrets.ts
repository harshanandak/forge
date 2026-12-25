import { isCredentialName, secretShape } from "../../contract/secret-shape.ts";

export interface ConfigProblem {
  readonly code: string;
  readonly path: string;
  readonly at: string;
  readonly message: string;
}

export const SECRET_REF: RegExp =
  /^(?:Bearer |-{0,2}[A-Za-z][\w-]*=)?(secret:\/\/([a-z\d][a-z\d-]*)\/[A-Za-z\d][A-Za-z\d_-]*)$/;
const INLINE_SETTING = /^-{0,2}([A-Za-z][\w-]*)=./;
const URI_SCHEME = /^([a-z][a-z\d+.-]*):\/\//i;
const PLAIN_SCHEMES = ["http", "https", "ws", "wss", "ssh", "git+https"];

export function redactPathSecrets(path: string): string {
  return path
    .split("/")
    .map((part) => {
      const label = /^(-{0,2}[A-Za-z][\w-]*)=/.exec(part)?.[1];
      if (label && isCredentialName(label) && secretShape(label) === undefined)
        return `${label}=[redacted]`;
      return secretShape(part) === undefined ? part : "[redacted]";
    })
    .join("/");
}

export function scanText(
  path: string,
  text: string,
  randomness: boolean,
): ConfigProblem[] {
  return text.split("\n").flatMap((line, index) => {
    const found = secretShape(line, randomness);
    if (!found) return [];
    const at = `line ${index + 1}`;
    const message = `This line contains a ${found}.`;
    return [{ code: "SECRET_FOUND", path, at, message }];
  });
}

export function below(at: string, key: string): string {
  const plain = /^[\w.-]{1,64}$/.test(key) && secretShape(key) === undefined;
  return `${at}/${plain ? key : "[redacted]"}`;
}

export function checkReferences(
  path: string,
  root: unknown,
  profile: string,
  refs: Set<string>,
): ConfigProblem[] {
  const problems: ConfigProblem[] = [];
  const refuse = (at: string) => {
    const message = `Use secret://${profile}/<name> here.`;
    problems.push({ code: "SECRET_REFERENCE", path, at, message });
  };
  const visit = (value: unknown, at: string, credential: boolean): void => {
    if (typeof value === "string") {
      const ref = SECRET_REF.exec(value);
      const inline = INLINE_SETTING.exec(value)?.[1] ?? "";
      const scheme = URI_SCHEME.exec(value)?.[1]?.toLowerCase();
      if (ref?.[1] && ref[2] === profile) refs.add(ref[1]);
      else if (
        credential ||
        isCredentialName(inline) ||
        secretShape(value) !== undefined ||
        value.includes("secret://") ||
        (scheme !== undefined && !PLAIN_SCHEMES.includes(scheme))
      )
        refuse(at);
    } else if (typeof value === "number") {
      if (credential) refuse(at);
    } else if (Array.isArray(value)) {
      const items: unknown[] = value;
      for (const [index, child] of items.entries()) {
        const before = items[index - 1];
        const named =
          typeof before === "string" &&
          before.startsWith("-") &&
          isCredentialName(before);
        visit(child, `${at}/${index}`, credential || named);
      }
    } else if (typeof value === "object" && value !== null) {
      for (const [key, child] of Object.entries(value)) {
        if (secretShape(key) !== undefined) refuse(below(at, key));
        visit(child, below(at, key), credential || isCredentialName(key));
      }
    }
  };
  visit(root, "", false);
  return problems;
}
