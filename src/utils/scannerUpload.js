import * as FileSystem from "expo-file-system/legacy";
import apiClient from "../api/client";

// Scanner Data (optional file on an order): STL or a compressed archive from
// the clinic's scanner. The file goes straight from the phone to private
// storage using a short-lived link from our API - it never passes through
// the API itself - and the order only keeps { path, name, size }.

// Keep these in step with the API (src/utils/scannerStorage.js) and the
// Supabase bucket's own size limit. Free plan maximum is 50 MB.
export const MAX_SCANNER_BYTES = 50 * 1024 * 1024;
export const SCANNER_EXTENSIONS = [".stl", ".zip", ".tar", ".gz", ".tgz", ".rar", ".7z", ".bz2", ".xz"];

export function isAllowedScannerName(name) {
  const lower = String(name || "").toLowerCase();
  return SCANNER_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export function formatFileSize(bytes) {
  if (typeof bytes !== "number" || bytes <= 0) return "";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// Some file providers don't report a size - fall back to reading it from disk.
export async function resolveFileSize(asset) {
  if (typeof asset.size === "number" && asset.size > 0) return asset.size;
  try {
    const info = await FileSystem.getInfoAsync(asset.uri);
    return info.exists && typeof info.size === "number" ? info.size : null;
  } catch (err) {
    return null;
  }
}

// Every failure here carries a plain-language message in err.userMessage,
// which the screens show in their alert.
function scannerError(message) {
  const err = new Error(message);
  err.userMessage = message;
  return err;
}

// file: { uri, name, size }  ->  resolves to { path, name, size }, the small
// receipt that is sent along with the order. onProgress gets 0..1.
export async function uploadScannerFile(file, onProgress) {
  let target;
  try {
    const res = await apiClient.post("/cases/scanner-upload-url", {
      fileName: file.name,
      fileSize: file.size,
    });
    target = res.data;
  } catch (err) {
    throw scannerError(
      err.response?.data?.error ||
        "Could not start the scanner file upload. Please check your connection and try again."
    );
  }

  let result;
  try {
    const task = FileSystem.createUploadTask(
      target.signedUrl,
      file.uri,
      {
        httpMethod: "PUT",
        uploadType: FileSystem.FileSystemUploadType.BINARY_CONTENT,
        headers: {
          "Content-Type": "application/octet-stream",
          "x-upsert": "false",
        },
      },
      (progress) => {
        if (onProgress && progress.totalBytesExpectedToSend > 0) {
          onProgress(progress.totalBytesSent / progress.totalBytesExpectedToSend);
        }
      }
    );
    result = await task.uploadAsync();
  } catch (err) {
    throw scannerError("The scanner file upload was interrupted. Please check your connection and try again.");
  }

  if (!result || result.status < 200 || result.status >= 300) {
    throw scannerError("The scanner file could not be uploaded. Please try again.");
  }

  return { path: target.path, name: file.name, size: file.size };
}