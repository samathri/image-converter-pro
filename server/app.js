// The Express app. Used by server/index.js locally and by api/index.js
// as a Vercel Function.
import "./env.js";
import express from "express";
import multer from "multer";
import AdmZip from "adm-zip";
import path from "path";
import { compressToTarget, downloadImage, prepareImage } from "./converter.js";
import { identify, getAccount, reserveUse, PRO_MAX_IMAGES } from "./quota.js";
import { clerkAuth, loadUser } from "./auth.js";
import { aiEnabled, aiRouter, imageFree, imageMode } from "./ai.js";
import { billingRouter, adminRouter } from "./billing.js";
import { payhereRouter, payhereNotifyRouter } from "./payhere.js";
import { paypalRouter } from "./paypal.js";
import { promoAdminRouter, promoRouter } from "./promotions.js";
import {
  cleanupTemporaryFiles,
  cronRouter,
  filesRouter,
  IMAGE_MAX_BYTES,
  receiptPrefix,
  uploadPrefix,
  uploadsRouter,
} from "./uploads.js";
import { deleteFiles, downloadUrl, isSafePathname, readFile, usingBlob, writeFile } from "./storage.js";

const ALLOWED_FORMATS = ["avif", "webp", "jpeg", "jpg", "png"];

const MIME_TYPES = {
  avif: "image/avif",
  webp: "image/webp",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  png: "image/png",
};

// Stop converting before Vercel ends the request (300 seconds), so the images
// that are done can still be saved and downloaded.
const CONVERT_TIME_MS = 230_000;

// Joining the parts of a big batch happens in memory, so it has a ceiling.
const BUNDLE_MAX_BYTES = 400 * 1024 * 1024;

const ALT_TEXT_FILE = "alt-text.csv";

/** A name that's safe on every system but keeps letters from any language. */
function cleanFilename(name) {
  // The two joiners (U+200C, U+200D) are part of normal spelling in Sinhala, Persian and others.
  return path.parse(name).name.normalize("NFC").replace(/[^\p{L}\p{M}\p{N}_.\u200c\u200d-]+/gu, "_") || "image";
}

/** Adds _1, _2… when a name is taken. Ignores case, as Windows and macOS do. */
function uniqueName(used, base, extension) {
  let name = `${base}.${extension}`;

  for (let n = 1; used.has(name.toLowerCase()); n++) name = `${base}_${n}.${extension}`;

  used.add(name.toLowerCase());
  return name;
}

/** Zips [{ name, buffer, alt }]. Alt text goes in a CSV, and in each file's zip comment for bundling. */
function zipOutputs(outputs) {
  const zip = new AdmZip();

  for (const output of outputs) zip.addFile(output.name, output.buffer, output.alt || "");

  const withAlt = outputs.filter((o) => o.alt);

  if (withAlt.length > 0) {
    const cell = (v) => `"${String(v).replace(/"/g, '""')}"`;
    const csv = ["file,alt text", ...withAlt.map((o) => `${cell(o.name)},${cell(o.alt)}`)].join("\r\n");

    // The BOM makes Excel read the file as UTF-8.
    zip.addFile(ALT_TEXT_FILE, Buffer.from("\ufeff" + csv, "utf8"));
  }

  return zip.toBuffer();
}

const resultPrefix = (req) => `results/${req.visitorId}/`;

const app = express();

// Behind Vercel's (or another) proxy, so req.ip is the visitor's address.
if (process.env.VERCEL) {
  app.set("trust proxy", true);
} else if (process.env.TRUST_PROXY) {
  app.set("trust proxy", Number(process.env.TRUST_PROXY) || process.env.TRUST_PROXY);
}

app.disable("x-powered-by");

// PayHere calls this from its own servers (form-encoded, no session),
// so it is mounted before the browser-only middleware below.
app.use("/api/payhere", payhereNotifyRouter);
app.use("/api/cron", cronRouter);

// Reject state-changing requests sent from other websites.
app.use("/api", (req, res, next) => {
  const origin = req.headers.origin;

  if (!["GET", "HEAD", "OPTIONS"].includes(req.method) && origin && new URL(origin).host !== req.headers.host) {
    return res.status(403).json({ message: "Cross-site request blocked." });
  }

  next();
});

app.use("/api", clerkAuth, identify, loadUser);

// Image previews for the AI need a bigger body limit than the rest of the API.
app.use("/api/ai", aiRouter);

app.use("/api", express.json({ limit: "64kb" }));

app.get("/api/me", async (req, res, next) => {
  try {
    res.json({
      ...(await getAccount(req)),
      storage: usingBlob ? "blob" : "local",
      ai: aiEnabled(),
      imageMode: imageMode(),
      imageFree: imageFree(),
      uploadPrefix: uploadPrefix(req),
      receiptPrefix: receiptPrefix(req),
    });
  } catch (error) {
    next(error);
  }
});

app.use("/api/uploads", uploadsRouter);
app.use("/api/files", filesRouter);
app.use("/api/billing/payhere", payhereRouter);
app.use("/api/billing/paypal", paypalRouter);
app.use("/api/billing", billingRouter);
app.use("/api/promo", promoRouter);
app.use("/api/admin/promotions", promoAdminRouter);
app.use("/api/admin", adminRouter);

// Converts images the browser already uploaded (see uploads.js) and/or
// downloads from URLs. Returns a temporary link to the result.
app.post("/api/convert", async (req, res, next) => {
  let reservation = null;
  const startedAt = Date.now();

  // Too many images is an error (see reserveUse), never a silent cut.
  const uploads = (Array.isArray(req.body.uploads) ? req.body.uploads : [])
    .map((u) => ({
      pathname: String(u?.pathname || ""),
      name: String(u?.name || "image"),
      // Alt text written by the Pro AI feature; saved next to the images in the zip.
      alt: u?.alt ? String(u.alt).slice(0, 250) : "",
    }));

  // Only this visitor's own uploads can be converted.
  const prefix = uploadPrefix(req);
  const validUploads = uploads.filter((u) => isSafePathname(u.pathname) && u.pathname.startsWith(prefix));

  try {
    const formats = [].concat(req.body.formats || [])
      .map((f) => String(f).toLowerCase())
      .filter((f) => ALLOWED_FORMATS.includes(f));

    const imageUrls = [].concat(req.body.imageUrls || [])
      .map((u) => String(u).trim())
      .filter(Boolean);

    // One part of a bigger batch: always a zip, joined later by /api/convert/bundle.
    const isPart = req.body.part === true;

    const targetSize = Number(req.body.targetSize);
    const targetBytes = req.body.sizeUnit === "MB" ? targetSize * 1024 * 1024 : targetSize * 1024;

    if (validUploads.length !== uploads.length) {
      return res.status(400).json({ message: "Some uploaded files are not valid. Please add them again." });
    }

    if (formats.length === 0) {
      return res.status(400).json({ message: "Select at least one output format" });
    }

    if (!(targetSize > 0)) {
      return res.status(400).json({ message: "Target size must be greater than 0" });
    }

    reservation = await reserveUse(req, validUploads.length + imageUrls.length);

    if (!reservation.ok) {
      return res.status(reservation.status).json({
        code: reservation.code,
        message: reservation.message,
        account: await getAccount(req),
      });
    }

    const allFiles = [];

    for (const upload of validUploads) {
      const buffer = await readFile(upload.pathname);

      if (!buffer) throw Object.assign(new Error("An uploaded image has expired. Please add it again."), { status: 400 });
      allFiles.push({ buffer, name: upload.name, alt: upload.alt });
    }

    const failedUrls = [];

    for (const url of imageUrls) {
      try {
        allFiles.push(await downloadImage(url, IMAGE_MAX_BYTES));
      } catch (error) {
        console.error("Failed URL:", url, error.message);
        failedUrls.push(url);
      }
    }

    if (allFiles.length === 0) {
      await reservation.release();

      return res.status(400).json({
        message: failedUrls.length > 0 ? "None of the URLs could be downloaded" : "No files or URLs provided",
        failedUrls,
      });
    }

    const outputs = [];
    const usedNames = new Set();
    // One bad image doesn't stop the others; these are listed in the reply.
    const failedFiles = [];

    for (const file of allFiles) {
      const filename = cleanFilename(file.name);

      if (Date.now() - startedAt > CONVERT_TIME_MS) {
        failedFiles.push({ name: file.name, reason: "ran out of time, try fewer images at once" });
        continue;
      }

      const converted = [];

      try {
        const image = await prepareImage(file.buffer);

        for (const format of formats) {
          converted.push({ format, buffer: await compressToTarget(image, format, targetBytes) });
        }
      } catch (error) {
        console.error("Failed image:", error.message);
        failedFiles.push({ name: file.name, reason: "damaged or not a real image" });
        continue;
      } finally {
        file.buffer = null; // free the memory before the next image
      }

      for (const { format, buffer } of converted) {
        outputs.push({ name: uniqueName(usedNames, filename, format), buffer, format, alt: file.alt });
      }
    }

    if (outputs.length === 0) {
      await reservation.release();

      return res.status(400).json({
        message:
          failedFiles.length === 1
            ? `${failedFiles[0].name} couldn't be converted: ${failedFiles[0].reason}.`
            : "None of these images could be converted. They may be damaged.",
        failedUrls,
        failedFiles,
      });
    }

    // One result is stored as-is, several are bundled in a zip.
    let result;

    if (outputs.length === 1 && !isPart) {
      const [only] = outputs;
      result = { name: only.name, buffer: only.buffer, type: MIME_TYPES[only.format] };
    } else {
      result = { name: "converted-images.zip", buffer: zipOutputs(outputs), type: "application/zip" };
    }

    // Storage paths are plain ASCII; the visitor still gets the real file name.
    const storageName = result.name.replace(/[^\w.-]+/g, "_").slice(-80);
    const stored = await writeFile(resultPrefix(req) + storageName, result.buffer, result.type);

    res.json({
      // Parts wait for the rest of the batch, so their links last longer.
      downloadUrl: await downloadUrl(stored, isPart ? 60 : 15),
      ...(isPart && { part: stored }),
      filename: result.name,
      size: result.buffer.length,
      failedUrls,
      failedFiles,
    });
  } catch (error) {
    await reservation?.release?.().catch(() => {});
    next(error);
  } finally {
    // The originals are no longer needed.
    deleteFiles(validUploads.map((u) => u.pathname)).catch(() => {});

    if (!usingBlob) cleanupTemporaryFiles().catch(() => {});
  }
});

// Joins the parts of a big batch (made by /api/convert with part: true) into one zip.
app.post("/api/convert/bundle", async (req, res, next) => {
  try {
    const parts = (Array.isArray(req.body.parts) ? req.body.parts : []).map(String);
    const valid = parts.every((p) => isSafePathname(p) && p.startsWith(resultPrefix(req)) && p.endsWith(".zip"));

    if (parts.length === 0 || parts.length > PRO_MAX_IMAGES || !valid) {
      return res.status(400).json({ message: "These results are not valid." });
    }

    const outputs = [];
    const usedNames = new Set();
    let total = 0;

    for (const part of parts) {
      const buffer = await readFile(part);

      if (!buffer) return res.status(400).json({ message: "Some results have expired. Please convert again." });

      total += buffer.length;

      if (total > BUNDLE_MAX_BYTES) {
        return res.status(413).json({ message: "The results are too big for one zip." });
      }

      for (const entry of new AdmZip(buffer).getEntries()) {
        if (entry.entryName === ALT_TEXT_FILE) continue; // rebuilt below with the final names

        const { name, ext } = path.parse(entry.entryName);

        outputs.push({
          name: uniqueName(usedNames, name, ext.slice(1)),
          buffer: entry.getData(),
          alt: entry.comment,
        });
      }
    }

    const zip = zipOutputs(outputs);
    const stored = await writeFile(`${resultPrefix(req)}converted-images.zip`, zip, "application/zip");

    res.json({ downloadUrl: await downloadUrl(stored), filename: "converted-images.zip", size: zip.length });

    deleteFiles(parts).catch(() => {});
  } catch (error) {
    next(error);
  }
});

app.use("/api", (req, res) => {
  res.status(404).json({ message: "Not found." });
});

app.use((error, req, res, next) => {
  // Multer errors (file too large, too many files)
  if (error instanceof multer.MulterError) {
    return res.status(400).json({ message: error.message });
  }

  if (error.status && error.status < 500) {
    return res.status(error.status).json({ message: error.message });
  }

  console.error(error);
  res.status(500).json({ message: "Something went wrong." });
});

export default app;
