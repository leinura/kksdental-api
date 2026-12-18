const crypto = require("crypto");
const { createClient } = require("@supabase/supabase-js");

// Scanner Data (optional file attached to an order): STL files or compressed
// archives from the clinic's intraoral/desktop scanner. These can be tens of
// MB, so they never pass through this API or the database - the app uploads
// straight to a PRIVATE Supabase Storage bucket using a short-lived signed
// link from here, and the order only stores the file's path/name/size.
//
// Setup (once): create a private bucket named "scanner-data" in Supabase and
// set SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY in the API's environment.

const BUCKET = process.env.SCANNER_BUCKET || "scanner-data";

// Keep this in step with the bucket's own file size limit in Supabase.
// Free plan maximum is 50 MB - raise BOTH together after upgrading.
const MAX_SCANNER_BYTES = Number(process.env.SCANNER_MAX_BYTES) || 50 * 1024 * 1024;

const ALLOWED_EXTENSIONS = [".stl", ".zip", ".tar", ".gz", ".tgz", ".rar", ".7z", ".bz2", ".xz"];

const DOWNLOAD_LINK_SECONDS = 600; // 10 minutes

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

// Created on first use, not at startup - so a missing env var gives a clear
// error on the scanner endpoints only, instead of stopping the whole API.
let client = null;
function getClient() {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    throw httpError(503, "Scanner file storage is not set up on the server yet");
  }
  if (!client) {
    client = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }
  return client;
}

function extensionOf(name) {
  const lower = String(name || "").toLowerCase();
  const dot = lower.lastIndexOf(".");
  return dot === -1 ? "" : lower.slice(dot);
}

function isAllowedScannerName(name) {
  return ALLOWED_EXTENSIONS.includes(extensionOf(name));
}

function safeFileName(name) {
  return String(name).replace(/[^A-Za-z0-9._-]+/g, "_").slice(-120);
}

function maxMegabytes() {
  return Math.floor(MAX_SCANNER_BYTES / (1024 * 1024));
}

// Step 1 of an upload: the app tells us the file name/size, we check them and
// hand back a one-time signed upload link. Files are stored under the
// clinic's own folder so one clinic's path can never point at another's.
async function createScannerUploadUrl({ clinicId, fileName, fileSize }) {
  if (!clinicId) throw httpError(403, "Only clinic accounts can upload scanner data");
  if (!fileName || !isAllowedScannerName(fileName)) {
    throw httpError(400, `Unsupported file type. Allowed: ${ALLOWED_EXTENSIONS.join(", ")}`);
  }
  const size = Number(fileSize);
  if (!Number.isFinite(size) || size <= 0) {
    throw httpError(400, "Could not read the file size");
  }
  if (size > MAX_SCANNER_BYTES) {
    throw httpError(400, `File is too large. The maximum is ${maxMegabytes()} MB - please compress it and try again.`);
  }

  const path = `${clinicId}/${crypto.randomUUID()}-${safeFileName(fileName)}`;
  const { data, error } = await getClient().storage.from(BUCKET).createSignedUploadUrl(path);
  if (error || !data?.signedUrl) {
    console.error("Scanner upload URL error:", error);
    throw httpError(502, "Could not start the upload. Please try again.");
  }

  return { path, signedUrl: data.signedUrl, maxBytes: MAX_SCANNER_BYTES };
}

// Step 2: when the order is saved, the app sends back { path, name, size }.
// Returns the three columns to store on the Case (all null when no file was
// attached - the field is optional).
function parseScannerFile(scannerFile, clinicId) {
  if (!scannerFile) {
    return { scannerFilePath: null, scannerFileName: null, scannerFileSize: null };
  }

  const { path, name, size } = scannerFile;
  if (typeof path !== "string" || typeof name !== "string") {
    throw httpError(400, "Invalid scanner file details");
  }
  if (!clinicId || !path.startsWith(`${clinicId}/`) || path.includes("..")) {
    throw httpError(400, "Invalid scanner file details");
  }
  if (!isAllowedScannerName(name)) {
    throw httpError(400, "Unsupported scanner file type");
  }

  const sizeNumber = Number(size);
  return {
    scannerFilePath: path,
    scannerFileName: name.slice(0, 200),
    scannerFileSize: Number.isFinite(sizeNumber) && sizeNumber > 0 ? Math.round(sizeNumber) : null,
  };
}

// Short-lived download link for the lab (or the clinic that owns the order).
// The "download" option makes the browser save it under the original name.
async function createScannerDownloadUrl(path, fileName) {
  const { data, error } = await getClient()
    .storage.from(BUCKET)
    .createSignedUrl(path, DOWNLOAD_LINK_SECONDS, { download: fileName || true });
  if (error || !data?.signedUrl) {
    console.error("Scanner download URL error:", error);
    throw httpError(404, "Scanner file not found");
  }
  return data.signedUrl;
}

module.exports = {
  ALLOWED_EXTENSIONS,
  MAX_SCANNER_BYTES,
  createScannerUploadUrl,
  parseScannerFile,
  createScannerDownloadUrl,
};