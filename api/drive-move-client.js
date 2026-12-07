import {
  authorizeDocumentAction,
  enforceSameOrigin,
  isValidFirestoreId,
  sendJson,
} from './_lib/auth.js';
import { moveClientFolderInDrive, sanitizeDriveName } from './_lib/drive.js';

const MAX_JSON_BYTES = 64 * 1024;

async function readJsonBody(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    return req.body;
  }
  if (typeof req.body === 'string') {
    return JSON.parse(req.body);
  }

  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_JSON_BYTES) {
      const err = new Error('PAYLOAD_TOO_LARGE');
      err.code = 'PAYLOAD_TOO_LARGE';
      throw err;
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks, totalBytes).toString('utf8').trim();
  return text ? JSON.parse(text) : {};
}

export default async function handler(req, res) {
  if (!enforceSameOrigin(req, res)) return;

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }

  // Same permission requirement as document upload ("documents" "add")
  const auth = await authorizeDocumentAction(req, res, 'add');
  if (!auth) return;

  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    if (err?.code === 'PAYLOAD_TOO_LARGE') {
      sendJson(res, 413, { error: 'Request body too large.' });
      return;
    }
    sendJson(res, 400, { error: 'Invalid JSON request body.' });
    return;
  }

  const clientId = typeof body?.clientId === 'string' ? body.clientId.trim() : '';
  const rawClientName =
    typeof body?.clientName === 'string' ? body.clientName.trim() : '';
  const sanitizedClientName = sanitizeDriveName(rawClientName);

  if (!isValidFirestoreId(clientId) || !sanitizedClientName) {
    sendJson(res, 400, { error: 'Invalid client identifier or name.' });
    return;
  }

  const familyId = typeof body?.familyId === 'string' ? body.familyId.trim() : '';
  const rawFamilyName =
    typeof body?.familyName === 'string' ? body.familyName.trim() : '';
  const sanitizedFamilyName = sanitizeDriveName(rawFamilyName);

  if (familyId) {
    if (!isValidFirestoreId(familyId) || !sanitizedFamilyName) {
      sendJson(res, 400, { error: 'Invalid family identifier or name.' });
      return;
    }
  }

  try {
    const result = await moveClientFolderInDrive({
      clientId,
      clientName: sanitizedClientName,
      familyId,
      familyName: sanitizedFamilyName,
    });

    sendJson(res, 200, result);
  } catch {
    console.error('Failed to move client Drive folder.');
    sendJson(res, 502, { error: 'Failed to move client Drive folder.' });
  }
}
