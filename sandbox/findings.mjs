export function recordFinding(findings, kind, path, count = 1) {
  if (count === 0) return;
  const existing = findings.find(
    (item) => item.kind === kind && item.path === path,
  );
  if (existing) existing.count += count;
  else findings.push({ kind, path, count });
}
