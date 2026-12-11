import { Readable } from 'stream';
import {
  authorizeBranchAccess,
  authorizeDocumentAction,
  enforceSameOrigin,
  isValidFirestoreId,
  sendJson,
} from './_lib/auth.js';
import {
  clearDriveFolderCache,
  getCategoryFolderId,
  getDriveClient,
  resolveUniqueCategoryFileName,
  runWithFolderLock,
  sanitizeDriveName,
} from './_lib/drive.js';

export const config = {
  api: {
    bodyParser: false,
  },
};

const MAX_UPLOAD_BYTES = 4 * 1024 * 1024; // 4 MB
const ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'application/pdf',
]);

function decodeHeaderValue(rawHeader) {
  if (!rawHeader || Array.isArray(rawHeader)) {
    return { valid: false, value: '' };
  }
  try {
    const decoded = decodeURIComponent(String(rawHeader)).trim();
    return { valid: decoded.length > 0, value: decoded };
  } catch {
    return { valid: false, value: '' };
  }
}

function matchesMimeSignature(buffer, mimeType) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return false;
  if (mimeType === 'image/jpeg') {
    return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (mimeType === 'image/png') {
    return (
      buffer.length >= 8 &&
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47 &&
      buffer[4] === 0x0d &&
      buffer[5] === 0x0a &&
      buffer[6] === 0x1a &&
      buffer[7] === 0x0a
    );
  }
  if (mimeType === 'application/pdf') {
    return (
      buffer[0] === 0x25 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x44 &&
      buffer[3] === 0x46 &&
      buffer[4] === 0x2d
    );
  }
  return false;
}

async function readRawBodyBuffer(req, maxBytes) {
  if (Buffer.isBuffer(req.body)) {
    if (req.body.length > maxBytes) {
      const err = new Error('PAYLOAD_TOO_LARGE');
      err.code = 'PAYLOAD_TOO_LARGE';
      throw err;
    }
    return req.body;
  }

  const chunks = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      const err = new Error('PAYLOAD_TOO_LARGE');
      err.code = 'PAYLOAD_TOO_LARGE';
      throw err;
    }
    chunks.push(buf);
  }

  return Buffer.concat(chunks, totalBytes);
}

export default async function handler(req, res) {
  if (!enforceSameOrigin(req, res)) return;

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }

  const auth = await authorizeDocumentAction(req, res, 'add');
  if (!auth) return;

  const rawFileType = String(req.headers['x-file-type'] || '')
    .trim()
    .toLowerCase();
  const normalizedType = rawFileType === 'image/jpg' ? 'image/jpeg' : rawFileType;
  if (!ALLOWED_MIME_TYPES.has(normalizedType)) {
    sendJson(res, 400, {
      error: 'Unsupported file type. Only JPEG, PNG, and PDF files are allowed.',
    });
    return;
  }

  const clientId = String(req.headers['x-client-id'] || '').trim();
  if (!isValidFirestoreId(clientId)) {
    sendJson(res, 400, { error: 'Invalid client identifier.' });
    return;
  }

  const clientNameHeader = decodeHeaderValue(req.headers['x-client-name']);
  const sanitizedClientName = sanitizeDriveName(clientNameHeader.value);
  if (!clientNameHeader.valid || !sanitizedClientName) {
    sendJson(res, 400, { error: 'Invalid or missing client name.' });
    return;
  }

  const categoryHeader = decodeHeaderValue(req.headers['x-category']);
  const sanitizedCategory = sanitizeDriveName(categoryHeader.value);
  if (!categoryHeader.valid || !sanitizedCategory) {
    sendJson(res, 400, { error: 'Invalid or missing document category.' });
    return;
  }

  // Required branch ID header resolved server-side from profiles/{email} and branches/{branchId}
  const branchId = String(req.headers['x-branch-id'] || '').trim();
  const branchAccess = await authorizeBranchAccess({
    auth,
    branchId,
    requireSuperAdmin: false,
    res,
  });
  if (!branchAccess) return;

  const sanitizedBranchFolderName = sanitizeDriveName(
    branchAccess.rawDriveFolderName
  );
  if (!sanitizedBranchFolderName) {
    sendJson(res, 400, {
      error: 'Selected branch has no valid Google Drive folder name.',
    });
    return;
  }

  // Optional family group headers
  const rawFamilyId = req.headers['x-family-id'];
  const familyId =
    rawFamilyId && !Array.isArray(rawFamilyId) ? String(rawFamilyId).trim() : '';
  let sanitizedFamilyName = '';

  if (familyId) {
    if (!isValidFirestoreId(familyId)) {
      sendJson(res, 400, { error: 'Invalid family identifier.' });
      return;
    }
    const familyNameHeader = decodeHeaderValue(req.headers['x-family-name']);
    sanitizedFamilyName = sanitizeDriveName(familyNameHeader.value);
    if (!familyNameHeader.valid || !sanitizedFamilyName) {
      sendJson(res, 400, { error: 'Invalid or missing family name.' });
      return;
    }
  }

  const declaredLength = Number(req.headers['content-length']);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_UPLOAD_BYTES) {
    sendJson(res, 413, { error: 'File exceeds the 4 MB upload limit.' });
    return;
  }

  let fileBuffer;
  try {
    fileBuffer = await readRawBodyBuffer(req, MAX_UPLOAD_BYTES);
  } catch (err) {
    if (err?.code === 'PAYLOAD_TOO_LARGE') {
      sendJson(res, 413, { error: 'File exceeds the 4 MB upload limit.' });
      return;
    }
    sendJson(res, 400, { error: 'Failed to read uploaded file.' });
    return;
  }

  if (!fileBuffer || fileBuffer.length === 0) {
    sendJson(res, 400, { error: 'Uploaded file is empty.' });
    return;
  }

  if (!matchesMimeSignature(fileBuffer, normalizedType)) {
    sendJson(res, 400, {
      error: 'File contents do not match the declared file type.',
    });
    return;
  }

  try {
    const drive = getDriveClient();

    const uploadWithStructure = async () => {
      const folderId = await getCategoryFolderId(
        clientId,
        sanitizedClientName,
        sanitizedCategory,
        familyId,
        sanitizedFamilyName,
        sanitizedBranchFolderName
      );

      return runWithFolderLock(folderId, async () => {
        const savedName = await resolveUniqueCategoryFileName(
          folderId,
          sanitizedCategory,
          normalizedType
        );

        const uploadRes = await drive.files.create({
          requestBody: {
            name: savedName,
            parents: [folderId],
          },
          media: {
            mimeType: normalizedType,
            body: Readable.from(fileBuffer),
          },
          fields: 'id, size, name',
          supportsAllDrives: true,
        });

        return { uploadRes, savedName };
      });
    };

    let result;
    try {
      result = await uploadWithStructure();
    } catch (err) {
      // Retry once if a cached folder ID was deleted externally in Drive
      if (err?.code === 404 || err?.status === 404 || err?.cause?.code === 404 || err?.cause?.status === 404) {
        clearDriveFolderCache();
        result = await uploadWithStructure();
      } else {
        throw err;
      }
    }

    const driveFileId = result.uploadRes.data?.id;
    if (!driveFileId) {
      sendJson(res, 502, { error: 'Failed to store file in Google Drive.' });
      return;
    }

    const reportedSize = Number(result.uploadRes.data?.size);
    sendJson(res, 200, {
      driveFileId,
      size:
        Number.isFinite(reportedSize) && reportedSize > 0
          ? reportedSize
          : fileBuffer.length,
      savedName: result.uploadRes.data?.name || result.savedName,
    });
  } catch (err) {
    const step = typeof err?.step === 'string' && err.step ? err.step : 'upload';
    const message =
      typeof err?.message === 'string' && err.message.trim()
        ? err.message.trim()
        : 'Failed to upload file to storage.';
    console.error(`[drive-upload] step=${step} clientId=${clientId} error=${message}`);
    sendJson(res, 502, { error: message, step });
  }
}
