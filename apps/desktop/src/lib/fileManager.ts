export type FileManagerTranslationKey = "revealInFinder" | "revealInExplorer" | "revealInFolder";

export function fileManagerLabelKey(userAgent = navigator.userAgent): FileManagerTranslationKey {
  if (/Mac/.test(userAgent)) return "revealInFinder";
  if (/Windows/.test(userAgent)) return "revealInExplorer";
  return "revealInFolder";
}
