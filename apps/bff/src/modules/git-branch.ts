/** Git branch-name validation shared by repository backends and EinNote. */
export function validBranchCharacters(value: string): boolean {
  for (const ch of value) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp <= 32 || cp === 127 || "~^?*[]:\\".includes(ch)) return false;
  }
  return true;
}

export function validBranchName(value: string): boolean {
  if (!validBranchCharacters(value)) return false;
  if (
    value.includes("..") ||
    value.includes("@{") ||
    value.startsWith("/") ||
    value.endsWith("/") ||
    value.endsWith(".") ||
    value.endsWith(".lock") ||
    value.includes("//") ||
    value === "@"
  )
    return false;
  return value.split("/").every((part) => part !== "" && !part.startsWith("."));
}
