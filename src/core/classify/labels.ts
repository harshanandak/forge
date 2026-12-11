export type ClassificationLabel =
  "public" | "team" | "internal" | "secret-denied";

export type EgressCeiling = "public" | "team" | "internal";

export const CLASSIFICATION_LABELS: readonly ClassificationLabel[] = [
  "public",
  "team",
  "internal",
  "secret-denied",
];

export const EGRESS_CEILINGS: readonly EgressCeiling[] = [
  "public",
  "team",
  "internal",
];

export const DEFAULT_CLASSIFICATION_LABEL: ClassificationLabel = "internal";

export const TLP_LABELS: Readonly<Record<ClassificationLabel, string>> = {
  public: "TLP:CLEAR",
  team: "TLP:GREEN",
  internal: "TLP:AMBER",
  "secret-denied": "beyond TLP:RED",
};

export function classificationRank(label: ClassificationLabel): number {
  switch (label) {
    case "public":
      return 0;
    case "team":
      return 1;
    case "internal":
      return 2;
    case "secret-denied":
      return 3;
  }
}

export function joinClassifications(
  left: ClassificationLabel,
  right: ClassificationLabel,
): ClassificationLabel {
  return classificationRank(left) >= classificationRank(right) ? left : right;
}

export function maxClassification(
  labels: readonly ClassificationLabel[],
): ClassificationLabel {
  let result: ClassificationLabel = "public";
  for (const label of labels) result = joinClassifications(result, label);
  return labels.length === 0 ? DEFAULT_CLASSIFICATION_LABEL : result;
}

export function atOrBelowClassification(
  label: ClassificationLabel,
  ceiling: ClassificationLabel,
): boolean {
  return classificationRank(label) <= classificationRank(ceiling);
}
