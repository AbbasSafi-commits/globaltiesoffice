import {
  addDoc,
  collection,
  doc,
  documentId,
  getDocs,
  limit,
  orderBy,
  query,
  serverTimestamp,
  startAfter,
  where,
  writeBatch,
  DocumentData,
  Query,
  QueryDocumentSnapshot,
  QuerySnapshot,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../../lib/firebase';

export const SUGGESTED_PORTAL_NAMES = [
  'FBR',
  'SECP',
  'Excise & Taxation',
  'Sindh Revenue Board',
  'Land Registry',
  'Visa Portal',
] as const;

export const MAX_CLIENT_LOGIN_DEPARTMENTS = 5;

export interface PortalLoginRecord {
  id: string;
  branchId?: string;
  clientId: string;
  departmentName: string;
  websiteUrl: string;
  loginId: string;
  password: string;
  pinCode: string;
  notes: string;
  createdAt?: { toDate?: () => Date } | null;
  createdBy?: string;
  updatedAt?: { toDate?: () => Date } | null;
  updatedBy?: string;
}

/**
 * Ensures external portal links use a safe http/https scheme before rendering.
 */
export function normalizeSafeUrl(rawUrl?: string): string {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    // Reject unsafe schemes such as javascript: or data:
    return '';
  }
  return `https://${trimmed}`;
}

/**
 * Computes denormalized loginCount and up to 5 unique department names for a client document.
 */
export function buildClientLoginSummary(
  items: Array<{ departmentName?: string }>
): { loginCount: number; loginDepartments: string[] } {
  const uniqueDepts: string[] = [];
  for (const item of items) {
    const clean = (item.departmentName || '').trim();
    if (!clean) continue;
    if (!uniqueDepts.includes(clean)) {
      uniqueDepts.push(clean);
    }
    if (uniqueDepts.length >= MAX_CLIENT_LOGIN_DEPARTMENTS) break;
  }

  return {
    loginCount: items.length,
    loginDepartments: uniqueDepts,
  };
}

/**
 * Atomically adds, updates, or deletes a portalLogins document AND updates
 * the parent client's loginCount and loginDepartments in the same writeBatch.
 */
export async function commitPortalLoginMutation(params: {
  mode: 'add' | 'edit' | 'delete';
  clientId: string;
  branchId?: string;
  loginId?: string;
  payload?: Record<string, unknown>;
  departmentName?: string;
  canSyncClientSummary: boolean;
}): Promise<{ docId: string; loginCount: number; loginDepartments: string[] }> {
  const {
    mode,
    clientId,
    branchId,
    loginId,
    payload,
    departmentName,
    canSyncClientSummary,
  } = params;

  // Query by branchId (single field) when provided so no composite index is required
  const existingSnap = await getDocs(
    branchId
      ? query(collection(db, 'portalLogins'), where('branchId', '==', branchId))
      : query(collection(db, 'portalLogins'), where('clientId', '==', clientId))
  );

  const currentItems = existingSnap.docs
    .filter((d) => !branchId || String(d.data()?.clientId || '') === clientId)
    .map((d) => ({
      id: d.id,
      departmentName: String(d.data()?.departmentName || ''),
    }));

  const batch = writeBatch(db);
  let targetDocId = loginId || '';
  let nextItems = currentItems;

  if (mode === 'add') {
    const newRef = doc(collection(db, 'portalLogins'));
    targetDocId = newRef.id;
    batch.set(newRef, {
      ...(payload || {}),
      ...(branchId ? { branchId } : {}),
    });
    nextItems = [
      { id: targetDocId, departmentName: (departmentName || '').trim() },
      ...currentItems,
    ];
  } else if (mode === 'edit') {
    if (!loginId) throw new Error('Missing loginId for edit.');
    batch.update(doc(db, 'portalLogins', loginId), {
      ...(payload || {}),
      ...(branchId ? { branchId } : {}),
    });
    nextItems = currentItems.map((item) =>
      item.id === loginId
        ? { ...item, departmentName: (departmentName || '').trim() }
        : item
    );
  } else if (mode === 'delete') {
    if (!loginId) throw new Error('Missing loginId for delete.');
    batch.delete(doc(db, 'portalLogins', loginId));
    nextItems = currentItems.filter((item) => item.id !== loginId);
  }

  const summary = buildClientLoginSummary(nextItems);

  if (canSyncClientSummary) {
    batch.update(doc(db, 'clients', clientId), {
      loginCount: summary.loginCount,
      loginDepartments: summary.loginDepartments,
    });
  }

  await batch.commit();
  return { docId: targetDocId, ...summary };
}

function areArraysEqual(a: unknown, b: string[]): boolean {
  if (!Array.isArray(a) || a.length !== b.length) return false;
  return a.every((val, idx) => val === b[idx]);
}

/**
 * Super-admin batch utility that recalculates loginCount and loginDepartments
 * on branch client documents cleanly in batches <= 380 ops without composite indexes.
 */
export async function recalculateAllClientLoginCounts(branchId?: string): Promise<{
  totalClients: number;
  updatedClients: number;
}> {
  if (branchId) {
    const [clientSnap, loginsSnap] = await Promise.all([
      getDocs(query(collection(db, 'clients'), where('branchId', '==', branchId))),
      getDocs(query(collection(db, 'portalLogins'), where('branchId', '==', branchId))),
    ]);

    const grouped = new Map<string, Array<{ departmentName?: string }>>();
    for (const loginDoc of loginsSnap.docs) {
      const data = loginDoc.data();
      const cid = String(data?.clientId || '');
      if (!cid) continue;
      const bucket = grouped.get(cid) || [];
      bucket.push({ departmentName: String(data?.departmentName || '') });
      grouped.set(cid, bucket);
    }

    let updatedClients = 0;
    let batch = writeBatch(db);
    let pendingWrites = 0;

    for (const clientDoc of clientSnap.docs) {
      const currentData = clientDoc.data();
      const summary = buildClientLoginSummary(grouped.get(clientDoc.id) || []);
      const needsUpdate =
        currentData?.loginCount !== summary.loginCount ||
        !areArraysEqual(currentData?.loginDepartments, summary.loginDepartments);

      if (needsUpdate) {
        batch.update(clientDoc.ref, {
          loginCount: summary.loginCount,
          loginDepartments: summary.loginDepartments,
        });
        pendingWrites += 1;
        updatedClients += 1;
        if (pendingWrites >= 380) {
          await batch.commit();
          batch = writeBatch(db);
          pendingWrites = 0;
        }
      }
    }

    if (pendingWrites > 0) {
      await batch.commit();
    }

    return { totalClients: clientSnap.docs.length, updatedClients };
  }

  let totalClients = 0;
  let updatedClients = 0;
  let lastDoc: QueryDocumentSnapshot<DocumentData> | null = null;
  const CLIENT_PAGE_SIZE = 100;

  while (true) {
    const clientsQuery: Query<DocumentData> = lastDoc
      ? query(
          collection(db, 'clients'),
          orderBy(documentId()),
          startAfter(lastDoc),
          limit(CLIENT_PAGE_SIZE)
        )
      : query(collection(db, 'clients'), orderBy(documentId()), limit(CLIENT_PAGE_SIZE));

    const clientSnap: QuerySnapshot<DocumentData> = await getDocs(clientsQuery);
    if (clientSnap.empty) break;

    totalClients += clientSnap.docs.length;
    const writeOpsBatch = writeBatch(db);
    let pendingWrites = 0;

    for (let i = 0; i < clientSnap.docs.length; i += 10) {
      const chunkDocs = clientSnap.docs.slice(i, i + 10);
      const chunkIds = chunkDocs.map((d) => d.id);

      const loginsSnap = await getDocs(
        query(collection(db, 'portalLogins'), where('clientId', 'in', chunkIds))
      );

      const grouped = new Map<string, Array<{ departmentName?: string }>>();
      for (const id of chunkIds) {
        grouped.set(id, []);
      }
      for (const loginDoc of loginsSnap.docs) {
        const data = loginDoc.data();
        const cid = String(data?.clientId || '');
        const bucket = grouped.get(cid);
        if (bucket) {
          bucket.push({ departmentName: String(data?.departmentName || '') });
        }
      }

      for (const clientDoc of chunkDocs) {
        const currentData = clientDoc.data();
        const summary = buildClientLoginSummary(grouped.get(clientDoc.id) || []);
        const needsUpdate =
          currentData?.loginCount !== summary.loginCount ||
          !areArraysEqual(currentData?.loginDepartments, summary.loginDepartments);

        if (needsUpdate) {
          writeOpsBatch.update(clientDoc.ref, {
            loginCount: summary.loginCount,
            loginDepartments: summary.loginDepartments,
          });
          pendingWrites += 1;
          updatedClients += 1;
        }
      }
    }

    if (pendingWrites > 0) {
      await writeOpsBatch.commit();
    }

    if (clientSnap.docs.length < CLIENT_PAGE_SIZE) break;
    lastDoc = clientSnap.docs[clientSnap.docs.length - 1];
  }

  return { totalClients, updatedClients };
}

/**
 * Logs portal login actions (add/edit/delete/reveal/copy/open) to Firestore activityLog.
 * Never logs actual password or PIN values.
 */
export async function logPortalLoginActivity(params: {
  userEmail: string;
  action:
    | 'added_portal_login'
    | 'updated_portal_login'
    | 'deleted_portal_login'
    | 'revealed_password'
    | 'copied_password'
    | 'copied_login_id'
    | 'opened_autofill'
    | 'opened_portal_link';
  clientId: string;
  websiteName: string;
  targetId?: string;
  branchId?: string;
  details: string;
}): Promise<void> {
  try {
    await addDoc(collection(db, 'activityLog'), {
      userEmail: params.userEmail.toLowerCase(),
      action: params.action,
      module: 'portal_logins',
      clientId: params.clientId,
      websiteName: params.websiteName,
      ...(params.targetId ? { targetId: params.targetId } : {}),
      ...(params.branchId ? { branchId: params.branchId } : {}),
      details: params.details,
      createdAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, 'activityLog');
  }
}
