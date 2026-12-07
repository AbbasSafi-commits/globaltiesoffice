import { pipeline } from 'stream/promises';
import {
  authorizeDocumentAction,
  decodeFirestoreFields,
  enforceSameOrigin,
  getFirestoreDocumentsBaseUrl,
  isValidFirestoreId,
  sendJson,
} from './_lib/auth.js';
import { getDriveClient } from './_lib/drive.js';

const SAFE_DOWNLOAD_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'application/pdf',
]);
const VALID_DRIVE_FILE_ID_REGEX = /^[A-Za-z0-9_-]{5,200}$/;

function sanitizeContentDispositionNames(rawName, mimeType) {
  const fallbackExt =
    mimeType === 'image/jpeg'
      ? '.jpg'
      : mimeType === 'image/png'
        ? '.png'
        : mimeType === 'application/pdf'
          ? '.pdf'
          : '';

  const base = String(rawName || '')
    .split(/[\\/]/)
    .pop() || '';
  const cleaned =
    base
      .replace(/[\r\n\x00-\x1F\x7F"]/g, '_')
      .trim() || `document${fallbackExt}`;

  const asciiSafe =
    cleaned.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_') ||
    `document${fallbackExt}`;

  return {
    asciiSafe,
    utf8Encoded: encodeURIComponent(cleaned),
  };
}

export default async function handler(req, res) {
  if (!enforceSameOrigin(req, res)) return;

  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }

  const auth = await authorizeDocumentAction(req, res, 'view');
  if (!auth) return;

  let searchParams;
  try {
    const parsedUrl = new URL(req.url || '/', 'http://localhost');
    searchParams = parsedUrl.searchParams;
  } catch {
    sendJson(res, 400, { error: 'Invalid request URL.' });
    return;
  }

  const docId = (searchParams.get('docId') || '').trim();
  const isDownload = searchParams.get('download') === '1';

  if (!isValidFirestoreId(docId)) {
    sendJson(res, 400, { error: 'Invalid document identifier.' });
    return;
  }

  const docUrl = `${getFirestoreDocumentsBaseUrl(
    auth.projectId,
    auth.databaseId
  )}/documents/${encodeURIComponent(docId)}`;

  let docRes;
  try {
    docRes = await fetch(docUrl, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${auth.token}`,
      },
    });
  } catch {
    sendJson(res, 502, { error: 'Unable to load document metadata.' });
    return;
  }

  if (docRes.status === 401) {
    sendJson(res, 401, { error: 'Authentication expired.' });
    return;
  }
  if (docRes.status === 403) {
    sendJson(res, 403, { error: 'Permission denied.' });
    return;
  }
  if (docRes.status === 404) {
    sendJson(res, 404, { error: 'Document not found.' });
    return;
  }
  if (!docRes.ok) {
    sendJson(res, 502, { error: 'Unable to load document metadata.' });
    return;
  }

  let docPayload;
  try {
    docPayload = await docRes.json();
  } catch {
    sendJson(res, 502, { error: 'Unable to parse document metadata.' });
    return;
  }

  const docData = decodeFirestoreFields(docPayload?.fields);
  const driveFileId =
    typeof docData.driveFileId === 'string' ? docData.driveFileId.trim() : '';

  if (!VALID_DRIVE_FILE_ID_REGEX.test(driveFileId)) {
    sendJson(res, 404, { error: 'Stored file reference not found.' });
    return;
  }

  const rawType = String(docData.fileType || '')
    .trim()
    .toLowerCase();
  const normalizedType = rawType === 'image/jpg' ? 'image/jpeg' : rawType;
  const safeContentType = SAFE_DOWNLOAD_MIME_TYPES.has(normalizedType)
    ? normalizedType
    : 'application/octet-stream';

  const { asciiSafe, utf8Encoded } = sanitizeContentDispositionNames(
    docData.fileName,
    safeContentType
  );
  const dispositionType = isDownload ? 'attachment' : 'inline';

  let driveStreamRes;
  try {
    const drive = getDriveClient();
    driveStreamRes = await drive.files.get(
      { fileId: driveFileId, alt: 'media' },
      { responseType: 'stream' }
    );
  } catch (err) {
    if (err?.code === 404 || err?.status === 404) {
      sendJson(res, 404, { error: 'Stored file not found.' });
      return;
    }
    console.error('Drive download lookup failed.');
    sendJson(res, 502, { error: 'Unable to retrieve file from storage.' });
    return;
  }

  res.statusCode = 200;
  res.setHeader('Content-Type', safeContentType);
  res.setHeader(
    'Content-Disposition',
    `${dispositionType}; filename="${asciiSafe}"; filename*=UTF-8''${utf8Encoded}`
  );
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  try {
    await pipeline(driveStreamRes.data, res);
  } catch {
    if (!res.headersSent) {
      sendJson(res, 502, { error: 'File stream interrupted.' });
    } else if (!res.writableEnded) {
      res.destroy();
    }
  }
}
