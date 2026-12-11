import {
  addDoc,
  collection,
  doc,
  getDoc,
  getDocs,
  serverTimestamp,
  updateDoc,
  writeBatch,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../../lib/firebase';

export interface BranchRecord {
  id: string;
  name: string;
  city?: string;
  isActive: boolean;
  sortOrder: number;
  driveFolderName: string;
  createdAt?: unknown;
  createdBy?: string;
  updatedAt?: unknown;
  updatedBy?: string;
}

const MAX_DRIVE_NAME_LENGTH = 80;

/**
 * Sanitizes a branch name once at creation time for its immutable Google Drive root subfolder.
 */
export function sanitizeBranchDriveFolderName(rawName: string): string {
  const cleaned = String(rawName || '')
    .replace(/[\/\\:*?"<>|\x00-\x1F\x7F]+/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^\.+/, '')
    .trim();

  if (!cleaned) return 'Branch';
  return cleaned.slice(0, MAX_DRIVE_NAME_LENGTH).trim() || 'Branch';
}

export function sortBranches(list: BranchRecord[]): BranchRecord[] {
  return [...list].sort((a, b) => {
    const orderDiff = (a.sortOrder ?? 999) - (b.sortOrder ?? 999);
    if (orderDiff !== 0) return orderDiff;
    return (a.name || '').localeCompare(b.name || '', undefined, {
      sensitivity: 'base',
    });
  });
}

function mapBranchDoc(id: string, data: Record<string, unknown>): BranchRecord {
  const rawName = String(data.name || '').trim() || 'Unnamed Branch';
  return {
    id,
    name: rawName,
    city: typeof data.city === 'string' && data.city.trim() ? data.city.trim() : undefined,
    isActive: data.isActive !== false,
    sortOrder: typeof data.sortOrder === 'number' && Number.isFinite(data.sortOrder)
      ? data.sortOrder
      : 999,
    driveFolderName:
      typeof data.driveFolderName === 'string' && data.driveFolderName.trim()
        ? data.driveFolderName.trim()
        : sanitizeBranchDriveFolderName(rawName),
    createdAt: data.createdAt,
    createdBy: typeof data.createdBy === 'string' ? data.createdBy : undefined,
    updatedAt: data.updatedAt,
    updatedBy: typeof data.updatedBy === 'string' ? data.updatedBy : undefined,
  };
}

/**
 * Loads branches for the current staff member:
 * - Super admins load the full branches collection.
 * - Normal users ONLY read the individual branch documents listed in `profile.branches`
 *   using `getDoc` (never listing the whole collection).
 */
export async function fetchBranchesForUser(params: {
  isSuperAdmin: boolean;
  branchIds?: string[];
}): Promise<BranchRecord[]> {
  const { isSuperAdmin, branchIds } = params;

  if (isSuperAdmin) {
    try {
      const snap = await getDocs(collection(db, 'branches'));
      const list = snap.docs.map((d) =>
        mapBranchDoc(d.id, d.data() as Record<string, unknown>)
      );
      return sortBranches(list);
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'branches');
    }
  }

  const uniqueIds = Array.from(
    new Set(
      (Array.isArray(branchIds) ? branchIds : [])
        .map((id) => String(id || '').trim())
        .filter(Boolean)
    )
  );

  if (uniqueIds.length === 0) {
    return [];
  }

  const snapshots = await Promise.all(
    uniqueIds.map(async (branchId) => {
      try {
        return await getDoc(doc(db, 'branches', branchId));
      } catch (err) {
        console.warn(`Unable to read assigned branch "${branchId}":`, err);
        return null;
      }
    })
  );

  const loaded: BranchRecord[] = [];
  for (const snap of snapshots) {
    if (snap && snap.exists()) {
      loaded.push(mapBranchDoc(snap.id, snap.data() as Record<string, unknown>));
    }
  }
  return sortBranches(loaded);
}

/**
 * Writes an audit entry to activityLog for branch creation, rename, or status changes.
 */
export async function logBranchActivity(params: {
  userEmail: string;
  action:
    | 'seeded_branches'
    | 'added_branch'
    | 'renamed_branch'
    | 'disabled_branch'
    | 'enabled_branch';
  branchId?: string;
  details: string;
}): Promise<void> {
  try {
    await addDoc(collection(db, 'activityLog'), {
      userEmail: params.userEmail.toLowerCase(),
      action: params.action,
      module: 'branches',
      ...(params.branchId ? { branchId: params.branchId } : {}),
      details: params.details,
      createdAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, 'activityLog');
  }
}

/**
 * One-time setup helper (super admin only) to create Topi Branch and Swabi Branch
 * when no branches exist yet.
 */
export async function createStartingBranches(createdBy: string): Promise<BranchRecord[]> {
  let existingSnap;
  try {
    existingSnap = await getDocs(collection(db, 'branches'));
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'branches');
  }

  if (!existingSnap.empty) {
    return sortBranches(
      existingSnap.docs.map((d) =>
        mapBranchDoc(d.id, d.data() as Record<string, unknown>)
      )
    );
  }

  const batch = writeBatch(db);
  const topRef = doc(collection(db, 'branches'));
  const swabiRef = doc(collection(db, 'branches'));
  const actor = createdBy.trim().toLowerCase();

  const topiData = {
    name: 'Topi Branch',
    city: 'Topi',
    isActive: true,
    sortOrder: 1,
    driveFolderName: 'Topi Branch',
    createdAt: serverTimestamp(),
    createdBy: actor,
    updatedAt: serverTimestamp(),
    updatedBy: actor,
  };

  const swabiData = {
    name: 'Swabi Branch',
    city: 'Swabi',
    isActive: true,
    sortOrder: 2,
    driveFolderName: 'Swabi Branch',
    createdAt: serverTimestamp(),
    createdBy: actor,
    updatedAt: serverTimestamp(),
    updatedBy: actor,
  };

  batch.set(topRef, topiData);
  batch.set(swabiRef, swabiData);

  try {
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, 'branches');
  }

  await logBranchActivity({
    userEmail: actor,
    action: 'seeded_branches',
    details: 'Created starting branches: Topi Branch and Swabi Branch',
  });

  return [
    {
      id: topRef.id,
      name: 'Topi Branch',
      city: 'Topi',
      isActive: true,
      sortOrder: 1,
      driveFolderName: 'Topi Branch',
      createdBy: actor,
    },
    {
      id: swabiRef.id,
      name: 'Swabi Branch',
      city: 'Swabi',
      isActive: true,
      sortOrder: 2,
      driveFolderName: 'Swabi Branch',
      createdBy: actor,
    },
  ];
}

function resolveUniqueDriveFolderName(
  branchName: string,
  existingBranches: BranchRecord[]
): string {
  const base = sanitizeBranchDriveFolderName(branchName);
  const taken = new Set(
    existingBranches.map((b) => (b.driveFolderName || '').toLowerCase())
  );
  if (!taken.has(base.toLowerCase())) {
    return base;
  }

  let counter = 2;
  while (true) {
    const suffix = ` (${counter})`;
    const stem =
      base.slice(0, Math.max(1, MAX_DRIVE_NAME_LENGTH - suffix.length)).trim() ||
      'Branch';
    const candidate = `${stem}${suffix}`;
    if (!taken.has(candidate.toLowerCase())) {
      return candidate;
    }
    counter += 1;
  }
}

export async function createBranch(params: {
  name: string;
  city?: string;
  existingBranches: BranchRecord[];
  createdBy: string;
}): Promise<BranchRecord> {
  const trimmedName = params.name.trim();
  if (!trimmedName) {
    throw new Error('Branch name is required.');
  }

  const duplicate = params.existingBranches.some(
    (b) => b.name.trim().toLowerCase() === trimmedName.toLowerCase()
  );
  if (duplicate) {
    throw new Error(`A branch named "${trimmedName}" already exists.`);
  }

  const trimmedCity = params.city?.trim() || '';
  const maxOrder = params.existingBranches.reduce(
    (max, b) => Math.max(max, Number(b.sortOrder) || 0),
    0
  );
  const sortOrder = maxOrder + 1;
  const driveFolderName = resolveUniqueDriveFolderName(
    trimmedName,
    params.existingBranches
  );
  const actor = params.createdBy.trim().toLowerCase();

  let ref;
  try {
    ref = await addDoc(collection(db, 'branches'), {
      name: trimmedName,
      ...(trimmedCity ? { city: trimmedCity } : {}),
      isActive: true,
      sortOrder,
      driveFolderName,
      createdAt: serverTimestamp(),
      createdBy: actor,
      updatedAt: serverTimestamp(),
      updatedBy: actor,
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, 'branches');
  }

  await logBranchActivity({
    userEmail: actor,
    action: 'added_branch',
    branchId: ref.id,
    details: `Added branch "${trimmedName}"${trimmedCity ? ` (${trimmedCity})` : ''}`,
  });

  return {
    id: ref.id,
    name: trimmedName,
    ...(trimmedCity ? { city: trimmedCity } : {}),
    isActive: true,
    sortOrder,
    driveFolderName,
    createdBy: actor,
  };
}

/**
 * Renames only the display `name` of a branch. `driveFolderName` is immutable and never updated.
 */
export async function renameBranch(params: {
  branchId: string;
  oldName: string;
  newName: string;
  existingBranches: BranchRecord[];
  updatedBy: string;
}): Promise<void> {
  const trimmedName = params.newName.trim();
  if (!trimmedName) {
    throw new Error('Branch name is required.');
  }

  const duplicate = params.existingBranches.some(
    (b) =>
      b.id !== params.branchId &&
      b.name.trim().toLowerCase() === trimmedName.toLowerCase()
  );
  if (duplicate) {
    throw new Error(`A branch named "${trimmedName}" already exists.`);
  }

  const actor = params.updatedBy.trim().toLowerCase();
  try {
    await updateDoc(doc(db, 'branches', params.branchId), {
      name: trimmedName,
      updatedAt: serverTimestamp(),
      updatedBy: actor,
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `branches/${params.branchId}`);
  }

  await logBranchActivity({
    userEmail: actor,
    action: 'renamed_branch',
    branchId: params.branchId,
    details: `Renamed branch "${params.oldName}" to "${trimmedName}"`,
  });
}

export async function toggleBranchActive(params: {
  branchId: string;
  branchName: string;
  nextActive: boolean;
  updatedBy: string;
}): Promise<void> {
  const actor = params.updatedBy.trim().toLowerCase();
  try {
    await updateDoc(doc(db, 'branches', params.branchId), {
      isActive: params.nextActive,
      updatedAt: serverTimestamp(),
      updatedBy: actor,
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `branches/${params.branchId}`);
  }

  await logBranchActivity({
    userEmail: actor,
    action: params.nextActive ? 'enabled_branch' : 'disabled_branch',
    branchId: params.branchId,
    details: `${params.nextActive ? 'Enabled' : 'Disabled'} branch "${params.branchName}"`,
  });
}
