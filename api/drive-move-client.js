import {
  authorizeBranchAccess,
  authorizeDocumentAction,
  enforceSameOrigin,
  isValidFirestoreId,
  sendJson,
} from './_lib/auth.js';
import {
  moveClientFolderInDrive,
  moveFamilyFolderInDrive,
  sanitizeDriveName,
} from './_lib/drive.js';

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

  // Same base permission requirement as document upload ("documents" "add");
  // branch transfers additionally require super_admin or OWNER_EMAIL below.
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

  const toBranchId =
    typeof body?.toBranchId === 'string' ? body.toBranchId.trim() : '';
  const currentBranchId =
    typeof body?.branchId === 'string' ? body.branchId.trim() : '';
  const moveFamilyFolder = body?.moveFamilyFolder === true;

  const clientId = typeof body?.clientId === 'string' ? body.clientId.trim() : '';
  const rawClientName =
    typeof body?.clientName === 'string' ? body.clientName.trim() : '';
  const sanitizedClientName = sanitizeDriveName(rawClientName);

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

  // Moving a whole family folder requires a valid familyId + familyName;
  // moving a client folder requires clientId + clientName.
  if (!moveFamilyFolder) {
    if (!isValidFirestoreId(clientId) || !sanitizedClientName) {
      sendJson(res, 400, { error: 'Invalid client identifier or name.' });
      return;
    }
  } else if (!familyId || !sanitizedFamilyName) {
    sendJson(res, 400, { error: 'Invalid family identifier or name.' });
    return;
  } else if (clientId && (!isValidFirestoreId(clientId) || !sanitizedClientName)) {
    sendJson(res, 400, { error: 'Invalid client identifier or name.' });
    return;
  }

  // Resolve destination branch Drive folder name server-side via Firestore REST API.
  // Moving across branches (toBranchId) is strictly limited to OWNER_EMAIL or super_admin.
  let targetBranchFolderName = '';
  if (toBranchId) {
    const branchAccess = await authorizeBranchAccess({
      auth,
      branchId: toBranchId,
      requireSuperAdmin: true,
      res,
    });
    if (!branchAccess) {
      console.error(
        `[drive-move-client] step=find_branch clientId=${clientId || 'none'} toBranchId=${toBranchId} error=Branch authorization or lookup failed`
      );
      return;
    }
    targetBranchFolderName = sanitizeDriveName(branchAccess.rawDriveFolderName);
  } else if (currentBranchId) {
    const branchAccess = await authorizeBranchAccess({
      auth,
      branchId: currentBranchId,
      requireSuperAdmin: false,
      res,
    });
    if (!branchAccess) {
      console.error(
        `[drive-move-client] step=find_branch clientId=${clientId || 'none'} branchId=${currentBranchId} error=Branch authorization or lookup failed`
      );
      return;
    }
    targetBranchFolderName = sanitizeDriveName(branchAccess.rawDriveFolderName);
  } else {
    const rawBranchFolderName =
      typeof body?.branchFolderName === 'string'
        ? body.branchFolderName.trim()
        : '';
    targetBranchFolderName = sanitizeDriveName(rawBranchFolderName);
    if (!targetBranchFolderName) {
      console.error(
        `[drive-move-client] step=find_branch clientId=${clientId || 'none'} error=Missing destination branch`
      );
      sendJson(res, 400, {
        error: 'Destination branch (toBranchId) is required.',
        step: 'find_branch',
      });
      return;
    }
  }

  try {
    let familyMoveResult = null;
    if (moveFamilyFolder && familyId && sanitizedFamilyName) {
      familyMoveResult = await moveFamilyFolderInDrive({
        familyId,
        familyName: sanitizedFamilyName,
        branchFolderName: targetBranchFolderName,
      });
    }

    let clientMoveResult = null;
    if (clientId && sanitizedClientName) {
      clientMoveResult = await moveClientFolderInDrive({
        clientId,
        clientName: sanitizedClientName,
        familyId,
        familyName: sanitizedFamilyName,
        branchFolderName: targetBranchFolderName,
      });
    }

    const combinedMoved = Boolean(
      clientMoveResult?.moved || familyMoveResult?.moved
    );
    const reason =
      clientMoveResult?.reason || familyMoveResult?.reason || undefined;

    sendJson(res, 200, {
      moved: combinedMoved,
      ...(reason ? { reason } : {}),
      ...(clientMoveResult?.folderId
        ? { folderId: clientMoveResult.folderId }
        : familyMoveResult?.folderId
          ? { folderId: familyMoveResult.folderId }
          : {}),
      ...(clientMoveResult?.targetParentId
        ? { targetParentId: clientMoveResult.targetParentId }
        : familyMoveResult?.targetParentId
          ? { targetParentId: familyMoveResult.targetParentId }
          : {}),
      ...(familyMoveResult ? { familyFolderMoved: familyMoveResult.moved } : {}),
    });
  } catch (err) {
    const step =
      typeof err?.step === 'string' && err.step ? err.step : 'move';
    const message =
      typeof err?.message === 'string' && err.message.trim()
        ? err.message.trim()
        : 'Failed to move client Drive folder.';
    console.error(
      `[drive-move-client] step=${step} clientId=${clientId || 'none'} toBranchId=${
        toBranchId || currentBranchId || 'none'
      } error=${message}`
    );
    sendJson(res, 502, { error: message, step });
  }
}
