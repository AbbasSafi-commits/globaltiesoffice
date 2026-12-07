import { Readable } from 'stream';
import {
  authorizeDocumentAction,
  enforceSameOrigin,
  isValidFirestoreId,
  sendJson,
} from './_lib/auth.js';
import {
  clearDriveFolderCache,
  getClientFolderId,
  getDriveClient,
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

const EXTENSION_FOR_MIME = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'application/pdf': '.pdf',
};

function sanitizeFileName(rawName, mimeType) {
  let decoded = '';
  try {
    decoded = decodeURIComponent(String(rawName || '')).trim();
  } catch {
    return null;
  }

  // Strip directory components, null bytes, control chars, and path characters
  const baseName = decoded.split(/[\\/]/).pop() || '';
  let cleaned = baseName
    .replace(/[\x00-\x1F\x7F<>:"/\\|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^\.+/, '')
    .trim();

  if (!cleaned) {
    cleaned = `document${EXTENSION_FOR_MIME[mimeType] || ''}`;
  }

  if (cleaned.length > 180) {
    const ext = EXTENSION_FOR_MIME[mimeType] || '';
    const stemMax = Math.max(1, 180 - ext.length);
    cleaned = `${cleaned.slice(0, stemMax)}${ext}`;
  }

  return cleaned;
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

  const rawFileNameHeader = req.headers['x-file-name'];
  if (!rawFileNameHeader || Array.isArray(rawFileNameHeader)) {
    sendJson(res, 400, { error: 'Missing file name header.' });
    return;
  }

  const fileName = sanitizeFileName(rawFileNameHeader, normalizedType);
  if (!fileName) {
    sendJson(res, 400, { error: 'Invalid file name encoding.' });
    return;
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

    const uploadToClientFolder = async () => {
      const folderId = await getClientFolderId(clientId);
      return drive.files.create({
        requestBody: {
          name: fileName,
          parents: [folderId],
        },
        media: {
          mimeType: normalizedType,
          body: Readable.from(fileBuffer),
        },
        fields: 'id, size',
      });
    };

    let uploadRes;
    try {
      uploadRes = await uploadToClientFolder();
    } catch (err) {
      // Retry once if a cached folder ID was removed externally in Drive
      if (err?.code === 404 || err?.status === 404) {
        clearDriveFolderCache();
        uploadRes = await uploadToClientFolder();
      } else {
        throw err;
      }
    }

    const driveFileId = uploadRes.data?.id;
    if (!driveFileId) {
      sendJson(res, 502, { error: 'Failed to store file in Google Drive.' });
      return;
    }

    const reportedSize = Number(uploadRes.data?.size);
    sendJson(res, 200, {
      driveFileId,
      size:
        Number.isFinite(reportedSize) && reportedSize > 0
          ? reportedSize
          : fileBuffer.length,
    });
  } catch {
    console.error('Drive upload failed for client document.');
    sendJson(res, 502, { error: 'Failed to upload file to storage.' });
  }
}
