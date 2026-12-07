import {
  authorizeDocumentAction,
  decodeFirestoreFields,
  enforceSameOrigin,
  getFirestoreDocumentsBaseUrl,
  isValidFirestoreId,
  sendJson,
} from './_lib/auth.js';
import { getDriveClient } from './_lib/drive.js';

const MAX_JSON_BYTES = 64 * 1024;
const VALID_DRIVE_FILE_ID_REGEX = /^[A-Za-z0-9_-]{5,200}$/;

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

async function deleteDocumentChunksIfPresent(baseUrl, docId, token) {
  let pageToken = '';
  const encodedDocId = encodeURIComponent(docId);

  while (true) {
    const listUrl = `${baseUrl}/documents/${encodedDocId}/chunks?pageSize=100${
      pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''
    }`;
    const listRes = await fetch(listUrl, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    });

    if (listRes.status === 404) {
      return { ok: true };
    }
    if (listRes.status === 403 || listRes.status === 401) {
      return { ok: false, status: listRes.status };
    }
    if (!listRes.ok) {
      return { ok: false, status: 502 };
    }

    const listJson = await listRes.json();
    const docs = Array.isArray(listJson?.documents) ? listJson.documents : [];

    for (const chunkDoc of docs) {
      const fullName = typeof chunkDoc?.name === 'string' ? chunkDoc.name : '';
      const chunkId = fullName.split('/').pop() || '';
      if (!chunkId) continue;

      const delChunkRes = await fetch(
        `${baseUrl}/documents/${encodedDocId}/chunks/${encodeURIComponent(chunkId)}`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${token}` },
        }
      );

      if (delChunkRes.status === 403 || delChunkRes.status === 401) {
        return { ok: false, status: delChunkRes.status };
      }
      if (!delChunkRes.ok && delChunkRes.status !== 404) {
        return { ok: false, status: 502 };
      }
    }

    if (!listJson?.nextPageToken) {
      return { ok: true };
    }
    pageToken = listJson.nextPageToken;
  }
}

export default async function handler(req, res) {
  if (!enforceSameOrigin(req, res)) return;

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }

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

  const docId = typeof body?.docId === 'string' ? body.docId.trim() : '';
  const orphanDriveFileId =
    typeof body?.driveFileId === 'string' ? body.driveFileId.trim() : '';

  // Orphan Drive cleanup (when Firestore metadata write failed right after upload)
  if (!docId && orphanDriveFileId) {
    if (!VALID_DRIVE_FILE_ID_REGEX.test(orphanDriveFileId)) {
      sendJson(res, 400, { error: 'Invalid file identifier.' });
      return;
    }

    const auth = await authorizeDocumentAction(req, res, ['delete', 'add']);
    if (!auth) return;

    try {
      const drive = getDriveClient();
      await drive.files.delete({ fileId: orphanDriveFileId });
    } catch (err) {
      if (err?.code !== 404 && err?.status !== 404) {
        console.error('Orphan Drive file cleanup failed.');
        sendJson(res, 502, { error: 'Failed to clean up uploaded file.' });
        return;
      }
    }

    sendJson(res, 200, { deleted: true, driveFileId: orphanDriveFileId });
    return;
  }

  const auth = await authorizeDocumentAction(req, res, 'delete');
  if (!auth) return;

  if (!isValidFirestoreId(docId)) {
    sendJson(res, 400, { error: 'Invalid document identifier.' });
    return;
  }

  const baseUrl = getFirestoreDocumentsBaseUrl(auth.projectId, auth.databaseId);
  const docUrl = `${baseUrl}/documents/${encodeURIComponent(docId)}`;

  let docRes;
  try {
    docRes = await fetch(docUrl, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${auth.token}`,
      },
    });
  } catch {
    sendJson(res, 502, { error: 'Unable to load document record.' });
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
    sendJson(res, 502, { error: 'Unable to load document record.' });
    return;
  }

  let docPayload;
  try {
    docPayload = await docRes.json();
  } catch {
    sendJson(res, 502, { error: 'Unable to parse document record.' });
    return;
  }

  const docData = decodeFirestoreFields(docPayload?.fields);
  const driveFileId =
    typeof docData.driveFileId === 'string' ? docData.driveFileId.trim() : '';

  if (VALID_DRIVE_FILE_ID_REGEX.test(driveFileId)) {
    try {
      const drive = getDriveClient();
      await drive.files.delete({ fileId: driveFileId });
    } catch (err) {
      // Treat already-deleted Drive files as non-blocking so Firestore cleanup succeeds
      if (err?.code !== 404 && err?.status !== 404) {
        console.error('Drive file deletion failed.');
        sendJson(res, 502, { error: 'Failed to delete file from storage.' });
        return;
      }
    }
  }

  try {
    const chunkCleanup = await deleteDocumentChunksIfPresent(
      baseUrl,
      docId,
      auth.token
    );
    if (!chunkCleanup.ok) {
      sendJson(
        res,
        chunkCleanup.status === 403 ? 403 : chunkCleanup.status === 401 ? 401 : 502,
        {
          error:
            chunkCleanup.status === 403
              ? 'Permission denied.'
              : 'Failed to delete document records.',
        }
      );
      return;
    }

    const delDocRes = await fetch(docUrl, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${auth.token}`,
      },
    });

    if (delDocRes.status === 401) {
      sendJson(res, 401, { error: 'Authentication expired.' });
      return;
    }
    if (delDocRes.status === 403) {
      sendJson(res, 403, { error: 'Permission denied.' });
      return;
    }
    if (!delDocRes.ok && delDocRes.status !== 404) {
      sendJson(res, 502, { error: 'Failed to delete document record.' });
      return;
    }

    sendJson(res, 200, { deleted: true, docId });
  } catch {
    console.error('Firestore document cleanup failed.');
    sendJson(res, 502, { error: 'Failed to delete document record.' });
  }
}
