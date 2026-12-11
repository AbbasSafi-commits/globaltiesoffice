import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  getCountFromServer,
  getDocs,
  query,
  serverTimestamp,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { auth, db, handleFirestoreError, OperationType } from '../../lib/firebase';
import { FamilyGroupRecord, logClientActivity } from './clientTypes';

const MAX_BATCH_OPERATIONS = 380;

export function suggestFamilyName(fatherName?: string, clientName?: string): string {
  const base = (fatherName || '').trim() || (clientName || '').trim();
  if (!base) return '';
  if (/\bfamily$/i.test(base)) {
    return base;
  }
  return `${base} Family`;
}

export interface DriveMoveResult {
  moved: boolean;
  reason?: string;
  familyFolderMoved?: boolean;
}

export class DriveMoveApiError extends Error {
  step?: string;

  constructor(message: string, step?: string) {
    super(message);
    this.name = 'DriveMoveApiError';
    this.step = step;
  }
}

/**
 * Calls POST /api/drive-move-client to move an existing client (or whole family)
 * Drive folder between branch folders and/or family folders under "Global Ties Files".
 */
export async function moveClientDriveFolderApi(params: {
  clientId?: string;
  clientName?: string;
  familyId?: string;
  familyName?: string;
  branchId?: string;
  toBranchId?: string;
  moveFamilyFolder?: boolean;
  branchFolderName?: string;
}): Promise<DriveMoveResult> {
  const currentUser = auth.currentUser;
  if (!currentUser) {
    throw new DriveMoveApiError(
      'You must be signed in to update Drive folders.',
      'auth'
    );
  }

  const token = await currentUser.getIdToken();
  const res = await fetch('/api/drive-move-client', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      clientId: params.clientId || '',
      clientName: params.clientName || '',
      familyId: params.familyId || '',
      familyName: params.familyName || '',
      ...(params.branchId ? { branchId: params.branchId } : {}),
      ...(params.toBranchId ? { toBranchId: params.toBranchId } : {}),
      ...(params.moveFamilyFolder ? { moveFamilyFolder: true } : {}),
      ...(params.branchFolderName
        ? { branchFolderName: params.branchFolderName }
        : {}),
    }),
  });

  if (!res.ok) {
    let rawError = `Could not move Google Drive folder (HTTP ${res.status}).`;
    let step: string | undefined;
    try {
      const data = (await res.json()) as { error?: unknown; step?: unknown };
      if (typeof data?.error === 'string' && data.error.trim()) {
        rawError = data.error.trim();
      }
      if (typeof data?.step === 'string' && data.step.trim()) {
        step = data.step.trim();
      }
    } catch {
      // Ignore non-JSON error body
    }
    const formatted = step ? `[${step}] ${rawError}` : rawError;
    throw new DriveMoveApiError(formatted, step);
  }

  const payload = (await res.json()) as {
    moved?: boolean;
    reason?: string;
    familyFolderMoved?: boolean;
  };
  return {
    moved: Boolean(payload.moved),
    reason: typeof payload.reason === 'string' ? payload.reason : undefined,
    familyFolderMoved:
      typeof payload.familyFolderMoved === 'boolean'
        ? payload.familyFolderMoved
        : undefined,
  };
}

/**
 * Recounts clients referencing `familyId` on the server and updates `familyGroups/{familyId}.memberCount`.
 */
export async function syncFamilyMemberCount(
  familyId: string,
  currentUserEmail: string
): Promise<number> {
  if (!familyId) return 0;

  const countSnap = await getCountFromServer(
    query(collection(db, 'clients'), where('familyId', '==', familyId))
  );
  const count = countSnap.data().count;

  await updateDoc(doc(db, 'familyGroups', familyId), {
    memberCount: count,
    updatedAt: serverTimestamp(),
    updatedBy: currentUserEmail.toLowerCase(),
  });

  return count;
}

/**
 * Creates a new family group in Firestore's "familyGroups" collection and writes an activityLog entry.
 */
export async function createFamilyGroup(params: {
  familyName: string;
  branchId: string;
  currentUserEmail: string;
}): Promise<FamilyGroupRecord> {
  const cleanName = params.familyName.trim().slice(0, 100);
  if (!cleanName) {
    throw new Error('Family name is required.');
  }
  const emailLower = params.currentUserEmail.toLowerCase();

  let createdId = '';
  try {
    const docRef = await addDoc(collection(db, 'familyGroups'), {
      branchId: params.branchId,
      familyName: cleanName,
      memberCount: 0,
      createdAt: serverTimestamp(),
      createdBy: emailLower,
      updatedAt: serverTimestamp(),
      updatedBy: emailLower,
    });
    createdId = docRef.id;
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, 'familyGroups');
  }

  try {
    await logClientActivity({
      userEmail: emailLower,
      action: 'created_family',
      module: 'family_groups',
      targetId: createdId,
      branchId: params.branchId,
      details: `Created family group "${cleanName}"`,
    });
  } catch {
    // Non-blocking audit failure
  }

  return {
    id: createdId,
    branchId: params.branchId,
    familyName: cleanName,
    memberCount: 0,
  };
}

/**
 * Renames an existing family group in Firestore and writes an activityLog entry.
 */
export async function renameFamilyGroup(params: {
  familyId: string;
  oldName: string;
  newName: string;
  branchId?: string;
  currentUserEmail: string;
}): Promise<void> {
  const cleanNewName = params.newName.trim().slice(0, 100);
  if (!cleanNewName) {
    throw new Error('Family name cannot be empty.');
  }
  const emailLower = params.currentUserEmail.toLowerCase();

  try {
    await updateDoc(doc(db, 'familyGroups', params.familyId), {
      familyName: cleanNewName,
      updatedAt: serverTimestamp(),
      updatedBy: emailLower,
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `familyGroups/${params.familyId}`);
  }

  try {
    await logClientActivity({
      userEmail: emailLower,
      action: 'renamed_family',
      module: 'family_groups',
      targetId: params.familyId,
      branchId: params.branchId,
      details: `Renamed family "${params.oldName}" to "${cleanNewName}"`,
    });
  } catch {
    // Non-blocking audit failure
  }
}

/**
 * Deletes a family group document and unlinks all member clients (`familyId` & `familyRole` cleared)
 * without deleting any clients or files. Also moves existing Drive folders back to branch folder if permitted.
 */
export async function deleteFamilyGroup(params: {
  familyId: string;
  familyName: string;
  branchId?: string;
  branchFolderName?: string;
  currentUserEmail: string;
  canMoveDriveFolder: boolean;
}): Promise<{ unlinkedCount: number; driveMovedCount: number; driveMoveErrors: number }> {
  const {
    familyId,
    familyName,
    branchId,
    branchFolderName,
    currentUserEmail,
    canMoveDriveFolder,
  } = params;
  const emailLower = currentUserEmail.toLowerCase();

  const membersSnap = await getDocs(
    branchId
      ? query(collection(db, 'clients'), where('branchId', '==', branchId))
      : query(collection(db, 'clients'), where('familyId', '==', familyId))
  );

  const memberClients: Array<{ id: string; name: string }> = membersSnap.docs
    .filter((docSnap) => {
      if (!branchId) return true;
      return String((docSnap.data() as { familyId?: unknown }).familyId || '') === familyId;
    })
    .map((docSnap) => ({
      id: docSnap.id,
      name: String((docSnap.data() as { name?: unknown }).name || 'Client'),
    }));

  let batch = writeBatch(db);
  let opsInBatch = 0;

  const commitIfFull = async () => {
    if (opsInBatch >= MAX_BATCH_OPERATIONS) {
      await batch.commit();
      batch = writeBatch(db);
      opsInBatch = 0;
    }
  };

  for (const member of memberClients) {
    await commitIfFull();
    batch.update(doc(db, 'clients', member.id), {
      familyId: '',
      familyRole: '',
      updatedAt: serverTimestamp(),
      updatedBy: emailLower,
    });
    opsInBatch += 1;
  }

  await commitIfFull();
  batch.delete(doc(db, 'familyGroups', familyId));
  opsInBatch += 1;

  await batch.commit();

  try {
    await logClientActivity({
      userEmail: emailLower,
      action: 'deleted_family',
      module: 'family_groups',
      targetId: familyId,
      branchId,
      details: `Deleted family group "${familyName}" (unlinked ${memberClients.length} ${
        memberClients.length === 1 ? 'client' : 'clients'
      })`,
    });
  } catch {
    // Non-blocking audit failure
  }

  let driveMovedCount = 0;
  let driveMoveErrors = 0;

  if (canMoveDriveFolder && memberClients.length > 0) {
    for (const member of memberClients) {
      try {
        const res = await moveClientDriveFolderApi({
          clientId: member.id,
          clientName: member.name,
          familyId: '',
          familyName: '',
          branchId,
          branchFolderName,
        });
        if (res.moved) {
          driveMovedCount += 1;
        }
      } catch {
        driveMoveErrors += 1;
      }
    }
  }

  return {
    unlinkedCount: memberClients.length,
    driveMovedCount,
    driveMoveErrors,
  };
}

export interface FamilyChangeOutcome {
  driveStatus: 'not_needed' | 'moved' | 'no_folder' | 'already_in_target' | 'failed';
  driveMessage?: string;
}

/**
 * Applies a client's family assignment change (optional Firestore client update,
 * memberCount recalculation on old & new families, activityLog entry, and Drive folder move).
 */
export async function applyClientFamilyChange(params: {
  clientId: string;
  clientName: string;
  oldFamilyId: string;
  oldFamilyName: string;
  nextFamilyId: string;
  nextFamilyName: string;
  nextFamilyRole: string;
  branchId?: string;
  branchFolderName?: string;
  currentUserEmail: string;
  canMoveDriveFolder: boolean;
  skipClientDocUpdate?: boolean;
}): Promise<FamilyChangeOutcome> {
  const {
    clientId,
    clientName,
    oldFamilyId,
    oldFamilyName,
    nextFamilyId,
    nextFamilyName,
    nextFamilyRole,
    branchId,
    branchFolderName,
    currentUserEmail,
    canMoveDriveFolder,
    skipClientDocUpdate = false,
  } = params;
  const emailLower = currentUserEmail.toLowerCase();

  const resolvedRole = nextFamilyId ? nextFamilyRole.trim() : '';

  if (!skipClientDocUpdate) {
    try {
      await updateDoc(doc(db, 'clients', clientId), {
        familyId: nextFamilyId,
        familyRole: resolvedRole,
        updatedAt: serverTimestamp(),
        updatedBy: emailLower,
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `clients/${clientId}`);
    }
  }

  const familyChanged = oldFamilyId !== nextFamilyId;

  if (familyChanged) {
    // Keep memberCount accurate on both old and new family documents
    await Promise.all([
      oldFamilyId
        ? syncFamilyMemberCount(oldFamilyId, emailLower).catch(() => undefined)
        : Promise.resolve(),
      nextFamilyId
        ? syncFamilyMemberCount(nextFamilyId, emailLower).catch(() => undefined)
        : Promise.resolve(),
    ]);

    try {
      if (nextFamilyId) {
        const roleSuffix = resolvedRole ? ` as ${resolvedRole}` : '';
        await logClientActivity({
          userEmail: emailLower,
          action: 'linked_family',
          module: 'family_groups',
          targetId: clientId,
          branchId,
          details: oldFamilyId
            ? `Moved "${clientName}" from "${oldFamilyName || oldFamilyId}" to "${nextFamilyName}"${roleSuffix}`
            : `Linked "${clientName}" to family "${nextFamilyName}"${roleSuffix}`,
        });
      } else if (oldFamilyId) {
        await logClientActivity({
          userEmail: emailLower,
          action: 'unlinked_family',
          module: 'family_groups',
          targetId: clientId,
          branchId,
          details: `Removed "${clientName}" from family "${oldFamilyName || oldFamilyId}"`,
        });
      }
    } catch {
      // Non-blocking audit failure
    }

    if (canMoveDriveFolder) {
      try {
        const moveResult = await moveClientDriveFolderApi({
          clientId,
          clientName,
          familyId: nextFamilyId,
          familyName: nextFamilyName,
          branchId,
          branchFolderName,
        });
        if (moveResult.moved) {
          return {
            driveStatus: 'moved',
            driveMessage: nextFamilyId
              ? `Moved Drive folder into "${nextFamilyName}".`
              : 'Moved Drive folder back to branch folder.',
          };
        }
        if (moveResult.reason === 'already_in_target') {
          return {
            driveStatus: 'already_in_target',
          };
        }
        return {
          driveStatus: 'no_folder',
        };
      } catch (err) {
        return {
          driveStatus: 'failed',
          driveMessage:
            err instanceof Error
              ? err.message
              : 'Could not move Google Drive folder.',
        };
      }
    }
  }

  return { driveStatus: 'not_needed' };
}
