import { useCallback, useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { AlertCircle, CheckCircle2, RotateCcw, X } from 'lucide-react';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  onSnapshot,
  query,
  serverTimestamp,
  updateDoc,
  where,
} from 'firebase/firestore';
import { ClientFormModal } from '../components/clients/ClientFormModal';
import { ClientImportModal } from '../components/clients/ClientImportModal';
import {
  ImportExecutionPlan,
  ImportRollbackRecord,
  undoClientImportBatch,
} from '../components/clients/clientImportUtils';
import {
  ClientTable,
  InlineEditableField,
  MissingFilterValue,
} from '../components/clients/ClientTable';
import {
  CLIENT_STATUS_OPTIONS,
  ClientRecord,
  ClientStatus,
  CNIC_REGEX,
  FamilyGroupRecord,
  logClientActivity,
} from '../components/clients/clientTypes';
import { syncFamilyMemberCount } from '../components/clients/familyUtils';
import {
  ClientLoginsPopover,
  PopoverAnchorRect,
} from '../components/logins/ClientLoginsPopover';
import { recalculateAllClientLoginCounts } from '../components/logins/loginTypes';
import { useAuth } from '../context/AuthContext';
import { useBranch } from '../context/BranchContext';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';

const PAGE_SIZE = 25;

interface ToastState {
  id: number;
  type: 'success' | 'error';
  message: string;
  onUndo?: () => Promise<void>;
  durationMs?: number;
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const FIELD_LABELS: Record<InlineEditableField, string> = {
  name: 'Name',
  fatherName: 'Father Name',
  clientType: 'Client Type',
  mobile: 'Mobile',
  email: 'Email',
  cnic: 'CNIC',
  passportNumber: 'Passport No',
  ntn: 'NTN',
  incNo: 'INC No',
  taxYear: 'Tax Year',
  address: 'Address',
  status: 'Status',
};

function getTimestampMillis(ts?: { toDate?: () => Date } | null): number {
  if (!ts || typeof ts.toDate !== 'function') return 0;
  return ts.toDate().getTime();
}

/**
 * Clients module page (/clients) backed by Firestore "clients" collection
 * with permission-aware inline cell editing, field clear + 5s Undo,
 * Logins quick-view popover, Missing: Logins paginated query, search,
 * Type & Status filters, and audit logging.
 */
export function ClientsPage() {
  const { profile, isSuperAdmin, can } = useAuth();
  const { currentBranch } = useBranch();
  const branchId = currentBranch?.id || '';
  const navigate = useNavigate();
  const location = useLocation();
  const currentUserEmail = (profile?.email || '').toLowerCase();

  const canAdd = can('clients', 'add');
  const canEdit = can('clients', 'edit');
  const canDelete = can('clients', 'delete');
  const canViewLogins = can('portal_logins', 'view');
  const canAddLogins = can('portal_logins', 'add');
  const canEditLogins = can('portal_logins', 'edit');
  const canDeleteLogins = can('portal_logins', 'delete');

  const [clients, setClients] = useState<ClientRecord[]>([]);
  const [familyGroups, setFamilyGroups] = useState<FamilyGroupRecord[]>([]);
  const [fetchLimit, setFetchLimit] = useState(PAGE_SIZE);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);

  const [searchQuery, setSearchQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [familyFilter, setFamilyFilter] = useState('all');
  const [missingFilter, setMissingFilter] = useState<MissingFilterValue>('all');

  const [showAddModal, setShowAddModal] = useState(false);
  const [showImportModal, setShowImportModal] = useState(false);
  const [deletingClient, setDeletingClient] = useState<ClientRecord | null>(null);
  const [deleting, setDeleting] = useState(false);

  const [loginsPopover, setLoginsPopover] = useState<{
    client: ClientRecord;
    anchorRect: PopoverAnchorRect;
    openAdd: boolean;
  } | null>(null);
  const [recalculatingLogins, setRecalculatingLogins] = useState(false);

  const [toast, setToast] = useState<ToastState | null>(null);
  const [undoBusy, setUndoBusy] = useState(false);

  const showToast = useCallback(
    (
      type: 'success' | 'error',
      message: string,
      onUndo?: () => Promise<void>,
      durationMs?: number
    ) => {
      setToast({ id: Date.now(), type, message, onUndo, durationMs });
    },
    []
  );

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => {
      setToast(null);
    }, toast.durationMs ?? 5000);
    return () => window.clearTimeout(timer);
  }, [toast]);

  // Display any toast forwarded after transferring a client to another branch
  useEffect(() => {
    const state = location.state as {
      toast?: { type?: 'success' | 'error'; message?: string };
    } | null;
    const incomingToast = state?.toast;
    if (incomingToast?.message) {
      showToast(
        incomingToast.type === 'error' ? 'error' : 'success',
        incomingToast.message
      );
      navigate(location.pathname, { replace: true, state: null });
    }
  }, [location.pathname, location.state, navigate, showToast]);

  useEffect(() => {
    setLoading(true);
    setFetchLimit(PAGE_SIZE);
    setLoginsPopover(null);
  }, [branchId]);

  // Subscribe non-blockingly to branch familyGroups for table column and Family filter dropdown
  useEffect(() => {
    if (!branchId) {
      setFamilyGroups([]);
      return;
    }
    const unsubscribe = onSnapshot(
      query(collection(db, 'familyGroups'), where('branchId', '==', branchId)),
      (snapshot) => {
        const list: FamilyGroupRecord[] = snapshot.docs.map((docSnap) => ({
          id: docSnap.id,
          ...(docSnap.data() as Omit<FamilyGroupRecord, 'id'>),
        }));
        setFamilyGroups(list);
      },
      () => {
        setFamilyGroups([]);
      }
    );
    return () => unsubscribe();
  }, [branchId]);

  // Reset pagination when Missing or specific Family filter toggles
  const handleMissingFilterChange = (val: MissingFilterValue) => {
    setLoading(true);
    setFetchLimit(PAGE_SIZE);
    setMissingFilter(val);
  };

  const handleFamilyFilterChange = (val: string) => {
    if (
      (val !== 'all' && val !== 'none') ||
      (familyFilter !== 'all' && familyFilter !== 'none')
    ) {
      setLoading(true);
      setFetchLimit(PAGE_SIZE);
    }
    setFamilyFilter(val);
  };

  // Subscribe to branch clients using single-field where('branchId', '==', branchId)
  // and apply secondary filter, newest-first sort, and pagination in memory to avoid composite indexes
  useEffect(() => {
    if (!branchId) {
      setClients([]);
      setHasMore(false);
      setLoading(false);
      return;
    }

    const useMissingLoginsFilter = missingFilter === 'logins' && canViewLogins;
    const useSpecificFamilyFilter =
      !useMissingLoginsFilter && familyFilter !== 'all' && familyFilter !== 'none';

    const clientsQuery = query(
      collection(db, 'clients'),
      where('branchId', '==', branchId)
    );

    const unsubscribe = onSnapshot(
      clientsQuery,
      (snapshot) => {
        let items: ClientRecord[] = snapshot.docs.map((docSnap) => ({
          id: docSnap.id,
          ...(docSnap.data() as Omit<ClientRecord, 'id'>),
        }));

        if (useMissingLoginsFilter) {
          items = items.filter((c) => (c.loginCount ?? 0) === 0);
        } else if (useSpecificFamilyFilter) {
          items = items.filter((c) => (c.familyId || '') === familyFilter);
        }

        items.sort(
          (a, b) => getTimestampMillis(b.createdAt) - getTimestampMillis(a.createdAt)
        );

        const moreAvailable = items.length > fetchLimit;
        const slicedItems = moreAvailable ? items.slice(0, fetchLimit) : items;

        setClients(slicedItems);
        setHasMore(moreAvailable);
        setLoading(false);
        setLoadingMore(false);
      },
      (err) => {
        try {
          handleFirestoreError(err, OperationType.LIST, 'clients');
        } catch {
          showToast('error', 'Unable to load clients. Please check your permissions.');
          setLoading(false);
          setLoadingMore(false);
        }
      }
    );

    return () => unsubscribe();
  }, [branchId, fetchLimit, missingFilter, familyFilter, canViewLogins, showToast]);

  /**
   * Keeps existing businessDetails/{clientId} documents in sync when INC No or NTN changes.
   */
  const syncBusinessFieldIfPresent = async (
    clientId: string,
    field: InlineEditableField,
    value: string
  ) => {
    if (field !== 'incNo' && field !== 'ntn') return;
    try {
      const businessRef = doc(db, 'businessDetails', clientId);
      const businessSnap = await getDoc(businessRef);
      if (businessSnap.exists()) {
        await updateDoc(businessRef, {
          [field]: value,
          updatedAt: serverTimestamp(),
          updatedBy: currentUserEmail,
        });
      }
    } catch {
      // Non-blocking if user lacks business_details permission
    }
  };

  /**
   * Validates and persists an inline cell edit on a client document.
   * Formats are validated only when a non-empty value is entered; Name cannot be empty.
   */
  const handleInlineSave = async (
    client: ClientRecord,
    field: InlineEditableField,
    nextValue: string
  ): Promise<boolean> => {
    if (!canEdit) return false;

    let val = nextValue.trim();
    if (field === 'email') {
      val = val.toLowerCase();
    } else if (field === 'passportNumber') {
      val = val.toUpperCase();
    }

    const prev = ((client[field] || '') as string).trim();
    if (val === prev) return true;

    if (field === 'name' && !val) {
      showToast('error', 'Client Name cannot be empty.');
      return false;
    }
    if (field === 'name' && val.length > 120) {
      showToast('error', 'Client Name must be 120 characters or fewer.');
      return false;
    }
    if (field === 'fatherName' && val.length > 120) {
      showToast('error', 'Father Name must be 120 characters or fewer.');
      return false;
    }
    if (field === 'clientType' && val.length > 80) {
      showToast('error', 'Client Type must be 80 characters or fewer.');
      return false;
    }
    if (field === 'mobile' && val.length > 30) {
      showToast('error', 'Mobile number must be 30 characters or fewer.');
      return false;
    }
    if (field === 'email' && val && !EMAIL_REGEX.test(val)) {
      showToast('error', 'Please enter a valid Email Address.');
      return false;
    }
    if (field === 'email' && val.length > 254) {
      showToast('error', 'Email Address must be 254 characters or fewer.');
      return false;
    }
    if (field === 'cnic' && val && !CNIC_REGEX.test(val)) {
      showToast('error', 'CNIC Number must follow the format 00000-0000000-0.');
      return false;
    }
    if (field === 'passportNumber' && val.length > 40) {
      showToast('error', 'Passport No must be 40 characters or fewer.');
      return false;
    }
    if (field === 'ntn' && val.length > 40) {
      showToast('error', 'NTN must be 40 characters or fewer.');
      return false;
    }
    if (field === 'incNo' && val.length > 60) {
      showToast('error', 'INC No must be 60 characters or fewer.');
      return false;
    }
    if (field === 'taxYear' && val.length > 30) {
      showToast('error', 'Tax Year must be 30 characters or fewer.');
      return false;
    }
    if (field === 'address' && val.length > 500) {
      showToast('error', 'Address must be 500 characters or fewer.');
      return false;
    }
    if (
      field === 'status' &&
      val &&
      !CLIENT_STATUS_OPTIONS.includes(val as ClientStatus)
    ) {
      showToast('error', 'Invalid status value.');
      return false;
    }

    const clientPath = `clients/${client.id}`;
    const updatePayload: Record<string, unknown> = {
      [field]: val,
      updatedAt: serverTimestamp(),
      updatedBy: currentUserEmail,
    };
    if (field === 'name') {
      updatePayload.nameLower = val.toLowerCase();
    }

    try {
      try {
        await updateDoc(doc(db, 'clients', client.id), updatePayload);
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, clientPath);
      }

      await syncBusinessFieldIfPresent(client.id, field, val);

      const displayClientName = field === 'name' ? val : client.name;
      await logClientActivity({
        userEmail: currentUserEmail,
        action: 'updated_client',
        targetId: client.id,
        branchId,
        details: val
          ? `Updated ${FIELD_LABELS[field]} for client "${displayClientName}"`
          : `Cleared ${FIELD_LABELS[field]} for client "${displayClientName}"`,
      });

      return true;
    } catch (err) {
      console.error('Inline cell save failed:', err);
      showToast('error', `Could not update ${FIELD_LABELS[field]}.`);
      return false;
    }
  };

  /**
   * Immediately clears a single optional cell value and shows a 5-second Undo toast.
   */
  const handleClearField = async (
    client: ClientRecord,
    field: Exclude<InlineEditableField, 'name'>
  ): Promise<void> => {
    if (!canEdit) return;
    const previousValue = ((client[field] || '') as string).trim();
    if (!previousValue) return;

    const clientPath = `clients/${client.id}`;
    try {
      try {
        await updateDoc(doc(db, 'clients', client.id), {
          [field]: '',
          updatedAt: serverTimestamp(),
          updatedBy: currentUserEmail,
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, clientPath);
      }

      await syncBusinessFieldIfPresent(client.id, field, '');

      await logClientActivity({
        userEmail: currentUserEmail,
        action: 'updated_client',
        targetId: client.id,
        branchId,
        details: `Cleared ${FIELD_LABELS[field]} for client "${client.name}"`,
      });

      showToast(
        'success',
        `Cleared ${FIELD_LABELS[field]} for ${client.name}.`,
        async () => {
          await updateDoc(doc(db, 'clients', client.id), {
            [field]: previousValue,
            updatedAt: serverTimestamp(),
            updatedBy: currentUserEmail,
          });
          await syncBusinessFieldIfPresent(client.id, field, previousValue);
          await logClientActivity({
            userEmail: currentUserEmail,
            action: 'updated_client',
            targetId: client.id,
            branchId,
            details: `Restored ${FIELD_LABELS[field]} for client "${client.name}"`,
          });
          showToast('success', `Restored ${FIELD_LABELS[field]} for ${client.name}.`);
        }
      );
    } catch (err) {
      console.error('Failed to clear field:', err);
      showToast('error', `Could not clear ${FIELD_LABELS[field]}.`);
    }
  };

  const handleRecalculateLogins = async () => {
    if (!isSuperAdmin || recalculatingLogins || !branchId) return;
    setRecalculatingLogins(true);
    try {
      const { totalClients, updatedClients } = await recalculateAllClientLoginCounts(
        branchId
      );
      showToast(
        'success',
        `Recalculated login counts (${updatedClients} of ${totalClients} clients updated).`
      );
    } catch (err) {
      console.error('Failed to recalculate login counts:', err);
      showToast('error', 'Unable to recalculate login counts.');
    } finally {
      setRecalculatingLogins(false);
    }
  };

  const handleLoadMore = () => {
    setLoadingMore(true);
    setFetchLimit((prev) => prev + PAGE_SIZE);
  };

  const handleConfirmDelete = async () => {
    if (!deletingClient || !canDelete) return;
    setDeleting(true);
    const clientPath = `clients/${deletingClient.id}`;

    try {
      try {
        await deleteDoc(doc(db, 'clients', deletingClient.id));
      } catch (err) {
        handleFirestoreError(err, OperationType.DELETE, clientPath);
      }

      if (deletingClient.familyId) {
        await syncFamilyMemberCount(deletingClient.familyId, currentUserEmail).catch(
          () => undefined
        );
      }

      await logClientActivity({
        userEmail: currentUserEmail,
        action: 'deleted_client',
        targetId: deletingClient.id,
        branchId,
        details: `Deleted client "${deletingClient.name}" (${deletingClient.clientType})`,
      });

      showToast('success', `Client "${deletingClient.name}" deleted.`);
      setDeletingClient(null);
    } catch (err) {
      console.error('Failed to delete client:', err);
      showToast('error', 'Could not delete client due to a Firestore permission error.');
    } finally {
      setDeleting(false);
    }
  };

  const handleTriggerUndo = async () => {
    if (!toast?.onUndo || undoBusy) return;
    setUndoBusy(true);
    try {
      await toast.onUndo();
    } catch {
      showToast('error', 'Unable to undo change.');
    } finally {
      setUndoBusy(false);
    }
  };

  const activePopoverClient = loginsPopover
    ? clients.find((c) => c.id === loginsPopover.client.id) || loginsPopover.client
    : null;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold text-slate-900 tracking-tight">Clients</h1>
        <p className="mt-1 text-sm text-slate-500">
          Manage client personal records, identity documents, classifications, and status.
        </p>
      </div>

      <ClientTable
        clients={clients}
        families={familyGroups}
        loading={loading}
        hasMore={hasMore}
        loadingMore={loadingMore}
        onLoadMore={handleLoadMore}
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
        typeFilter={typeFilter}
        onTypeFilterChange={setTypeFilter}
        statusFilter={statusFilter}
        onStatusFilterChange={setStatusFilter}
        familyFilter={familyFilter}
        onFamilyFilterChange={handleFamilyFilterChange}
        missingFilter={missingFilter}
        onMissingFilterChange={handleMissingFilterChange}
        userKey={currentUserEmail}
        isSuperAdmin={isSuperAdmin}
        canAdd={canAdd}
        canEdit={canEdit}
        canDelete={canDelete}
        canViewLogins={canViewLogins}
        canAddLogins={canAddLogins}
        recalculatingLogins={recalculatingLogins}
        onRecalculateLogins={handleRecalculateLogins}
        onOpenLoginsPopover={(client, anchorRect, openAdd = false) =>
          setLoginsPopover({ client, anchorRect, openAdd })
        }
        onAddClick={() => setShowAddModal(true)}
        onImportClick={() => setShowImportModal(true)}
        onViewClick={(c) => navigate(`/clients/${c.id}`)}
        onDeleteClick={(c) => setDeletingClient(c)}
        onInlineSave={handleInlineSave}
        onClearField={handleClearField}
      />

      {/* Quick View Logins Popover (stays on search page) */}
      {loginsPopover && activePopoverClient && canViewLogins && (
        <ClientLoginsPopover
          key={`${activePopoverClient.id}-${loginsPopover.openAdd ? 'add' : 'view'}`}
          client={activePopoverClient}
          anchorRect={loginsPopover.anchorRect}
          initialOpenAdd={loginsPopover.openAdd}
          currentUserEmail={currentUserEmail}
          canAdd={canAddLogins}
          canEdit={canEditLogins}
          canDelete={canDeleteLogins}
          canSyncClientSummary={canEdit}
          onClose={() => setLoginsPopover(null)}
          onSuccess={(msg) => showToast('success', msg)}
          onError={(msg) => showToast('error', msg)}
        />
      )}

      {/* Add Client Modal */}
      {showAddModal && canAdd && (
        <ClientFormModal
          families={familyGroups}
          currentUserEmail={currentUserEmail}
          onClose={() => setShowAddModal(false)}
          onSuccess={(msg) => showToast('success', msg)}
          onError={(msg) => showToast('error', msg)}
        />
      )}

      {/* Excel Client Import Modal */}
      {showImportModal && canAdd && (
        <ClientImportModal
          currentUserEmail={currentUserEmail}
          canEdit={canEdit}
          canAddLogins={canAddLogins}
          onClose={() => setShowImportModal(false)}
          onError={(msg) => showToast('error', msg)}
          onImportComplete={(
            plan: ImportExecutionPlan,
            rollback: ImportRollbackRecord,
            importedFileName: string
          ) => {
            const parts: string[] = [];
            if (plan.createCount > 0) {
              parts.push(
                `${plan.createCount} ${plan.createCount === 1 ? 'client' : 'clients'} created`
              );
            }
            if (plan.updateCount > 0) {
              parts.push(`${plan.updateCount} updated`);
            }
            if (plan.loginCount > 0) {
              parts.push(
                `${plan.loginCount} ${plan.loginCount === 1 ? 'login' : 'logins'}`
              );
            }
            if (plan.newFamilyCount > 0) {
              parts.push(
                `${plan.newFamilyCount} ${plan.newFamilyCount === 1 ? 'family' : 'families'}`
              );
            }
            const summary =
              parts.length > 0
                ? `Imported (${importedFileName}): ${parts.join(', ')}.`
                : `Import finished (${importedFileName}).`;

            const canUndoClients =
              rollback.createdClientIds.length === 0 || canDelete;
            const canUndoLogins =
              rollback.createdLoginIds.length === 0 || canDeleteLogins;
            const canUndoUpdates =
              rollback.updatedClients.length === 0 || canEdit;
            const canUndoBatch =
              canUndoClients && canUndoLogins && canUndoUpdates;

            showToast(
              'success',
              summary,
              canUndoBatch
                ? async () => {
                    await undoClientImportBatch({
                      rollback,
                      currentUserEmail,
                      branchId,
                    });
                    showToast(
                      'success',
                      `Undid import (${rollback.createdClientIds.length} clients, ${rollback.createdLoginIds.length} logins removed).`
                    );
                  }
                : undefined,
              15000
            );
          }}
        />
      )}

      {/* Delete Client Confirmation Dialog */}
      {deletingClient && canDelete && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-[1px] p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-client-title"
        >
          <div className="w-full max-w-md bg-white border border-slate-200 rounded-xl shadow-xl overflow-hidden">
            <div className="p-6 space-y-2">
              <h2
                id="delete-client-title"
                className="text-base font-semibold text-slate-900"
              >
                Delete {deletingClient.name}?
              </h2>
              <p className="text-sm text-slate-600 leading-relaxed">
                This permanently removes this client record from the office directory. This action will be recorded in the activity log.
              </p>
            </div>
            <div className="px-6 py-4 bg-slate-50/80 border-t border-slate-200 flex items-center justify-end gap-3">
              <button
                type="button"
                onClick={() => setDeletingClient(null)}
                disabled={deleting}
                className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 transition-colors cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmDelete}
                disabled={deleting}
                className="rounded-lg border border-red-300 bg-white px-4 py-2 text-sm font-medium text-red-700 hover:bg-red-50 disabled:opacity-60 transition-colors cursor-pointer"
              >
                {deleting ? 'Deleting...' : 'Delete Client'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Toast Notification (with optional 5s Undo button) */}
      {toast && (
        <div
          role="status"
          aria-live="polite"
          className={`fixed bottom-5 right-5 z-50 max-w-md rounded-lg border px-4 py-3 shadow-lg flex items-center gap-3 ${
            toast.type === 'success'
              ? 'bg-white border-emerald-200 text-slate-900'
              : 'bg-red-50 border-red-200 text-red-900'
          }`}
        >
          {toast.type === 'success' ? (
            <CheckCircle2
              className="h-5 w-5 text-emerald-600 shrink-0"
              aria-hidden="true"
            />
          ) : (
            <AlertCircle
              className="h-5 w-5 text-red-600 shrink-0"
              aria-hidden="true"
            />
          )}
          <p className="text-sm flex-1">{toast.message}</p>
          {toast.onUndo && (
            <button
              type="button"
              onClick={handleTriggerUndo}
              disabled={undoBusy}
              className="inline-flex items-center gap-1 rounded-md border border-primary/30 bg-primary/5 px-2.5 py-1 text-xs font-semibold text-primary hover:bg-primary/10 disabled:opacity-50 shrink-0 cursor-pointer"
            >
              <RotateCcw className="h-3 w-3" aria-hidden="true" />
              <span>{undoBusy ? 'Undoing...' : 'Undo'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setToast(null)}
            className="text-slate-400 hover:text-slate-700 shrink-0 cursor-pointer"
            aria-label="Dismiss notification"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}
    </div>
  );
}
