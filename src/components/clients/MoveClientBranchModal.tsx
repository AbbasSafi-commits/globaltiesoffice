import { useState } from 'react';
import { AlertTriangle, ArrowRightLeft, Loader2, X } from 'lucide-react';
import {
  collection,
  doc,
  getDoc,
  getDocs,
  query,
  serverTimestamp,
  where,
  writeBatch,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../../lib/firebase';
import { BranchRecord } from '../branches/branchTypes';
import { ClientRecord, logClientActivity } from './clientTypes';
import { moveClientDriveFolderApi, syncFamilyMemberCount } from './familyUtils';

const MAX_BATCH_OPERATIONS = 380;

export interface MoveBranchToastResult {
  type: 'success' | 'error';
  message: string;
}

interface MoveClientBranchModalProps {
  client: ClientRecord;
  currentBranch: BranchRecord;
  targetBranches: BranchRecord[];
  currentUserEmail: string;
  canMoveDriveFolder: boolean;
  onClose: () => void;
  onMoved: (targetBranch: BranchRecord, toastResult: MoveBranchToastResult) => void;
  onError: (msg: string) => void;
}

/**
 * Super-admin modal for transferring a client and all of their branch-scoped
 * records (businessDetails, cases, ledger, documents, portalLogins, and Drive folder)
 * from the active branch to another active branch.
 */
export function MoveClientBranchModal({
  client,
  currentBranch,
  targetBranches,
  currentUserEmail,
  canMoveDriveFolder,
  onClose,
  onMoved,
  onError,
}: MoveClientBranchModalProps) {
  const [selectedBranchId, setSelectedBranchId] = useState(
    targetBranches[0]?.id || ''
  );
  const [moving, setMoving] = useState(false);

  const selectedTarget =
    targetBranches.find((b) => b.id === selectedBranchId) || null;

  const handleConfirmMove = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedTarget || moving) return;

    setMoving(true);
    const emailLower = currentUserEmail.toLowerCase();
    const oldFamilyId = (client.familyId || '').trim();

    try {
      // Query all branch-scoped collections with single-field where('branchId', '==', ...)
      const [casesSnap, ledgerSnap, docsSnap, loginsSnap, businessSnap] =
        await Promise.all([
          getDocs(
            query(
              collection(db, 'cases'),
              where('branchId', '==', currentBranch.id)
            )
          ),
          getDocs(
            query(
              collection(db, 'ledger'),
              where('branchId', '==', currentBranch.id)
            )
          ),
          getDocs(
            query(
              collection(db, 'documents'),
              where('branchId', '==', currentBranch.id)
            )
          ),
          getDocs(
            query(
              collection(db, 'portalLogins'),
              where('branchId', '==', currentBranch.id)
            )
          ),
          getDoc(doc(db, 'businessDetails', client.id)).catch(() => null),
        ]);

      const matchingCases = casesSnap.docs.filter(
        (d) => (d.data() as { clientId?: unknown }).clientId === client.id
      );
      const matchingLedger = ledgerSnap.docs.filter(
        (d) => (d.data() as { clientId?: unknown }).clientId === client.id
      );
      const matchingDocs = docsSnap.docs.filter(
        (d) => (d.data() as { clientId?: unknown }).clientId === client.id
      );
      const matchingLogins = loginsSnap.docs.filter(
        (d) => (d.data() as { clientId?: unknown }).clientId === client.id
      );

      // Prepare batch updates capped at <= 380 operations per batch
      let batch = writeBatch(db);
      let opsInBatch = 0;

      const enqueueUpdate = async (
        ref: ReturnType<typeof doc>,
        data: Record<string, unknown>
      ) => {
        if (opsInBatch >= MAX_BATCH_OPERATIONS) {
          await batch.commit();
          batch = writeBatch(db);
          opsInBatch = 0;
        }
        batch.update(ref, data);
        opsInBatch += 1;
      };

      // 1. Client document (unlink old-branch family assignment if present)
      await enqueueUpdate(doc(db, 'clients', client.id), {
        branchId: selectedTarget.id,
        ...(oldFamilyId ? { familyId: '', familyRole: '' } : {}),
        updatedAt: serverTimestamp(),
        updatedBy: emailLower,
      });

      // 2. Business details (stored keyed by clientId)
      if (businessSnap && businessSnap.exists()) {
        await enqueueUpdate(doc(db, 'businessDetails', client.id), {
          branchId: selectedTarget.id,
          updatedAt: serverTimestamp(),
          updatedBy: emailLower,
        });
      }

      // 3. Cases
      for (const caseDoc of matchingCases) {
        await enqueueUpdate(doc(db, 'cases', caseDoc.id), {
          branchId: selectedTarget.id,
          updatedAt: serverTimestamp(),
          updatedBy: emailLower,
        });
      }

      // 4. Ledger entries
      for (const ledgerDoc of matchingLedger) {
        await enqueueUpdate(doc(db, 'ledger', ledgerDoc.id), {
          branchId: selectedTarget.id,
          updatedAt: serverTimestamp(),
          updatedBy: emailLower,
        });
      }

      // 5. Portal logins
      for (const loginDoc of matchingLogins) {
        await enqueueUpdate(doc(db, 'portalLogins', loginDoc.id), {
          branchId: selectedTarget.id,
          updatedAt: serverTimestamp(),
          updatedBy: emailLower,
        });
      }

      // 6. Document metadata
      for (const documentDoc of matchingDocs) {
        await enqueueUpdate(doc(db, 'documents', documentDoc.id), {
          branchId: selectedTarget.id,
        });
      }

      if (opsInBatch > 0) {
        try {
          await batch.commit();
        } catch (err) {
          handleFirestoreError(err, OperationType.WRITE, `clients/${client.id}`);
        }
      }

      // Recount old-branch family memberCount if the client was in a family
      if (oldFamilyId) {
        await syncFamilyMemberCount(oldFamilyId, emailLower).catch(() => undefined);
      }

      // Move Google Drive folder into target branch via /api/drive-move-client with toBranchId
      let toastResult: MoveBranchToastResult;
      try {
        const driveOutcome = await moveClientDriveFolderApi({
          clientId: client.id,
          clientName: client.name,
          familyId: '',
          familyName: '',
          toBranchId: selectedTarget.id,
        });
        if (driveOutcome.moved) {
          toastResult = {
            type: 'success',
            message: `Moved "${client.name}" and Google Drive folder to ${selectedTarget.name}.`,
          };
        } else if (driveOutcome.reason === 'already_in_target') {
          toastResult = {
            type: 'success',
            message: `Moved "${client.name}" to ${selectedTarget.name}. Google Drive folder is already there.`,
          };
        } else {
          toastResult = {
            type: 'success',
            message: `Moved "${client.name}" to ${selectedTarget.name}. No Drive files to move.`,
          };
        }
      } catch (driveErr) {
        toastResult = {
          type: 'error',
          message:
            driveErr instanceof Error
              ? `Client records moved to ${selectedTarget.name}, but Drive move failed: ${driveErr.message}`
              : `Client records moved to ${selectedTarget.name}, but the Google Drive folder could not be moved.`,
        };
      }

      // Write audit log entry
      const totalRelated =
        (businessSnap && businessSnap.exists() ? 1 : 0) +
        matchingCases.length +
        matchingLedger.length +
        matchingLogins.length +
        matchingDocs.length;

      try {
        await logClientActivity({
          userEmail: emailLower,
          action: 'moved_client_branch',
          module: 'clients',
          targetId: client.id,
          branchId: currentBranch.id,
          details: `Moved "${client.name}" and ${totalRelated} related record${
            totalRelated === 1 ? '' : 's'
          } from "${currentBranch.name}" to "${selectedTarget.name}"${
            oldFamilyId ? ' (unlinked from previous branch family group)' : ''
          }`,
        });
      } catch {
        // Non-blocking audit log error
      }

      onMoved(selectedTarget, toastResult);
    } catch (err) {
      console.error('Failed to move client to another branch:', err);
      onError(
        err instanceof Error
          ? err.message
          : 'Could not move client to the selected branch.'
      );
    } finally {
      setMoving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-[1px] p-4 print:hidden"
      role="dialog"
      aria-modal="true"
      aria-labelledby="move-branch-modal-title"
    >
      <div className="w-full max-w-md bg-white border border-slate-200 rounded-xl shadow-xl overflow-hidden">
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 bg-white">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-blue-50 text-primary">
              <ArrowRightLeft className="h-4 w-4" aria-hidden="true" />
            </div>
            <div>
              <h2
                id="move-branch-modal-title"
                className="text-base font-semibold text-slate-900"
              >
                Move to another branch
              </h2>
              <p className="text-xs text-slate-500">
                Client: {client.name}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={moving}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 disabled:opacity-40 transition-colors cursor-pointer"
            aria-label="Close modal"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <form onSubmit={handleConfirmMove} className="p-6 space-y-4">
          {targetBranches.length === 0 ? (
            <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
              No other active branches are available to move this client to.
            </div>
          ) : (
            <>
              <div className="rounded-lg border border-slate-200 bg-slate-50/70 px-3.5 py-2.5 text-xs text-slate-600 flex items-center justify-between">
                <span>Current branch</span>
                <span className="font-semibold text-slate-900">{currentBranch.name}</span>
              </div>

              <div>
                <label
                  htmlFor="target-branch-select"
                  className="block text-xs font-medium text-slate-700 mb-1.5"
                >
                  Destination branch <span className="text-red-600">*</span>
                </label>
                <select
                  id="target-branch-select"
                  value={selectedBranchId}
                  onChange={(e) => setSelectedBranchId(e.target.value)}
                  disabled={moving}
                  required
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
                >
                  {targetBranches.map((branch) => (
                    <option key={branch.id} value={branch.id}>
                      {branch.name}
                      {branch.city ? ` (${branch.city})` : ''}
                    </option>
                  ))}
                </select>
              </div>

              <div className="rounded-lg border border-slate-200 bg-slate-50 p-3.5 text-xs text-slate-600 leading-relaxed space-y-1.5">
                <p>
                  This transfers the client profile, business details, services, ledger entries, portal logins, documents, and Google Drive folder to the selected branch.
                </p>
                {client.familyId && (
                  <p className="flex items-start gap-1.5 text-amber-800 font-medium pt-1">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5 text-amber-600" aria-hidden="true" />
                    <span>
                      This client will be unlinked from their current family group in {currentBranch.name}.
                    </span>
                  </p>
                )}
              </div>
            </>
          )}

          <div className="pt-2 flex items-center justify-end gap-3">
            <button
              type="button"
              onClick={onClose}
              disabled={moving}
              className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 transition-colors cursor-pointer"
            >
              Cancel
            </button>
            {targetBranches.length > 0 && (
              <button
                type="submit"
                disabled={moving || !selectedTarget}
                className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-white hover:bg-primary-hover disabled:opacity-60 transition-colors shadow-xs cursor-pointer"
              >
                {moving ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                    <span>Moving client...</span>
                  </>
                ) : (
                  <>
                    <ArrowRightLeft className="h-4 w-4" aria-hidden="true" />
                    <span>Confirm Move</span>
                  </>
                )}
              </button>
            )}
          </div>
        </form>
      </div>
    </div>
  );
}
