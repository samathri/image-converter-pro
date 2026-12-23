import sharp from "sharp";
import axios from "axios";
import dns from "dns/promises";
import net from "net";

// Highest quality worth using per format; above this files grow with no visible gain.
const MAX_QUALITY = { jpeg: 90, webp: 90, avif: 75 };
const MIN_QUALITY = 10;

const normalFormat = (format) => (format === "jpg" ? "jpeg" : format);

/**
 * Decodes an image once, so every format and quality step can reuse it.
 * Applies the camera's rotation (phones store it as a note in the file,
 * which is lost when converting). Throws if the file isn't a readable image.
 */
export async function prepareImage(buffer) {
  const { format, orientation } = await sharp(buffer).metadata();
  const { data, info } = await sharp(buffer)
    .autoOrient()
    .toColourspace("srgb")
    .raw()
    .toBuffer({ resolveWithObject: true });

  return {
    source: buffer,
    // sharp calls AVIF files "heif".
    format: format === "heif" ? "avif" : format,
    rotated: (orientation || 1) > 1,
    data,
    raw: { width: info.width, height: info.height, channels: info.channels },
  };
}

function encode(image, format, setting, scale) {
  let output = sharp(image.data, { raw: image.raw });

  if (scale < 1) {
    output = output.resize({ width: Math.max(1, Math.round(image.raw.width * scale)) });
  }

  switch (format) {
    case "jpeg":
      // JPG has no transparency: use white instead of black behind it.
      return output.flatten({ background: "#ffffff" }).jpeg({ quality: setting, mozjpeg: true }).toBuffer();

    case "webp":
      return output.webp({ quality: setting }).toBuffer();

    case "avif":
      // A low effort is many times faster for a slightly larger file.
      return output.avif({ quality: setting, effort: 2 }).toBuffer();

    case "png":
      return output.png({ compressionLevel: 9, palette: true, colors: setting, effort: 4 }).toBuffer();

    default:
      throw new Error(`Unsupported format: ${format}`);
  }
}

// PNG: fewer colours until it fits.
async function searchPng(image, targetBytes, scale) {
  let output;

  for (const colors of [256, 128, 64, 32, 16]) {
    output = await encode(image, "png", colors, scale);
    if (output.length <= targetBytes) return { fits: output };
  }

  return { smallest: output };
}

// JPEG, WEBP, AVIF: the best quality that fits. Each result says how far off
// the size is, so this needs a few tries instead of a full binary search.
async function searchQuality(image, format, targetBytes, scale) {
  let low = MIN_QUALITY - 1; // highest quality known to fit
  let high = MAX_QUALITY[format] + 1; // lowest quality known to be too big
  let quality = MAX_QUALITY[format];
  let previous = null;
  let best = null;
  let smallest = null;

  for (let attempt = 0; attempt < 6 && low + 1 < high; attempt++) {
    const output = await encode(image, format, quality, scale);
    const distance = Math.log((targetBytes * 0.95) / output.length);

    if (output.length <= targetBytes) {
      best = output;
      low = quality;
      if (quality === MAX_QUALITY[format] || output.length >= targetBytes * 0.85) break;
    } else {
      smallest = output;
      high = quality;
      // Far too big even at the lowest quality: it has to be scaled down.
      if (quality === MIN_QUALITY) break;
    }

    // File size grows roughly exponentially with quality.
    let perStep = 25;

    if (previous && previous.quality !== quality) {
      const slope = (quality - previous.quality) / (Math.log(output.length) - Math.log(previous.size));

      if (slope > 5 && slope < 100) perStep = slope;
    }

    previous = { quality, size: output.length };
    quality = Math.min(high - 1, Math.max(low + 1, Math.round(quality + distance * perStep)));
  }

  return best ? { fits: best } : { smallest };
}

/**
 * Compresses a prepared image to at most targetBytes: first by quality (or
 * colours for PNG), then, if that isn't enough, by making it smaller.
 */
export async function compressToTarget(image, wantedFormat, targetBytes) {
  const format = normalFormat(wantedFormat);
  const sameFormat = image.format === format;
  // Never make a file bigger by saving it in the format it already has.
  const limit = sameFormat ? Math.min(targetBytes, image.source.length) : targetBytes;
  let scale = 1;
  let smallest = null;

  for (let attempt = 0; attempt < 6; attempt++) {
    const result =
      format === "png"
        ? await searchPng(image, limit, scale)
        : await searchQuality(image, format, limit, scale);

    if (result.fits) return result.fits;

    // An already well-compressed file that fits is better left alone.
    if (sameFormat && !image.rotated && image.source.length <= targetBytes) return image.source;

    smallest = result.smallest || smallest;
    scale *= Math.min(0.8, Math.sqrt(limit / smallest.length) * 0.95);
    if (image.raw.width * scale < 16 || image.raw.height * scale < 16) break;
  }

  return smallest;
}

function isPrivateAddress(address) {
  if (net.isIPv4(address)) {
    const [a, b] = address.split(".").map(Number);

    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    );
  }

  const lower = address.toLowerCase();

  if (lower.startsWith("::ffff:")) {
    return isPrivateAddress(lower.slice(7));
  }

  return (
    lower === "::" ||
    lower === "::1" ||
    lower.startsWith("fc") ||
    lower.startsWith("fd") ||
    lower.startsWith("fe80")
  );
}

// On a public server, fetching arbitrary URLs could be used to
// reach internal services, so only public hosts are allowed.
async function assertPublicUrl(url) {
  let parsed;

  try {
    parsed = new URL(url);
  } catch {
    throw new Error("Invalid URL");
  }

  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new Error("Only http and https URLs are allowed");
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  const addresses = net.isIP(host)
    ? [{ address: host }]
    : await dns.lookup(host, { all: true });

  if (addresses.some((a) => isPrivateAddress(a.address))) {
    throw new Error("URL points to a private network address");
  }
}

export async function downloadImage(url, maxBytes) {
  let currentUrl = url;
  let response;

  // Follow redirects by hand so every hop is checked.
  for (let hop = 0; hop <= 5; hop++) {
    await assertPublicUrl(currentUrl);

    response = await axios.get(currentUrl, {
      responseType: "arraybuffer",
      timeout: 30000,
      maxRedirects: 0,
      maxContentLength: maxBytes,
      validateStatus: (s) => s < 400,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
      },
    });

    if (response.status < 300 || response.status >= 400) {
      break;
    }

    const location = response.headers.location;

    if (!location || hop === 5) {
      throw new Error("Too many redirects");
    }

    currentUrl = new URL(location, currentUrl).toString();
  }

  const contentType =
    response.headers["content-type"];

  if (
    !contentType ||
    !contentType.startsWith("image/")
  ) {
    throw new Error(
      `URL is not an image. Content-Type: ${contentType}`
    );
  }

  const buffer = Buffer.from(response.data);

  // verify image
  await sharp(buffer).metadata();

  const urlName = decodeURIComponent(
    new URL(url).pathname.split("/").pop() || ""
  );

  return {
    buffer,
    name: urlName || `download_${Date.now()}`,
  };
}
