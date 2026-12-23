const SUPPORTED = /\.(jpe?g|png|webp|avif)$/i;

/**
 * Splits chosen, dropped or pasted files into images the app can use and a
 * message about the ones it can't (empty when every file is fine).
 */
export function pickImages(fileList) {
  const files = Array.from(fileList);
  const images = files.filter((f) => SUPPORTED.test(f.name));
  const skipped = files.filter((f) => !SUPPORTED.test(f.name));

  if (skipped.length === 0) return { images, message: "" };

  const shown = skipped.slice(0, 3).map((f) => f.name || "Unnamed file").join(", ");
  const more = skipped.length > 3 ? ` and ${skipped.length - 3} more` : "";
  const heic = skipped.some((f) => /\.(heic|heif)$/i.test(f.name))
    ? " For iPhone HEIC photos, export them as JPG first."
    : "";

  return {
    images,
    message: `Not added: ${shown}${more}. Only JPG, PNG, WEBP and AVIF images work here.${heic}`,
  };
}
