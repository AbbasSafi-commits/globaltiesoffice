import { addDoc, collection, serverTimestamp } from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../../lib/firebase';

interface LogPermissionEventParams {
  userEmail: string;
  action:
    | 'invited_user'
    | 'updated_permissions'
    | 'disabled_user'
    | 'enabled_user'
    | 'deleted_user'
    | 'assigned_user_branches'
    | 'assigned_branch_data';
  targetEmail?: string;
  targetId?: string;
  details: string;
  branchId?: string;
}

/**
 * Appends an immutable audit log entry to the Firestore activityLog collection.
 */
export async function logPermissionActivity({
  userEmail,
  action,
  targetEmail,
  targetId,
  details,
  branchId,
}: LogPermissionEventParams): Promise<void> {
  try {
    await addDoc(collection(db, 'activityLog'), {
      userEmail: userEmail.toLowerCase(),
      action,
      module: 'permissions',
      ...(targetEmail ? { targetEmail: targetEmail.toLowerCase() } : {}),
      ...(targetId ? { targetId } : {}),
      details,
      ...(branchId ? { branchId } : {}),
      createdAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, 'activityLog');
  }
}
