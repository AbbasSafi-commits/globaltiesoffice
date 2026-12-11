import { useEffect, useState } from 'react';
import { History } from 'lucide-react';
import { collection, limit, onSnapshot, orderBy, query, where } from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../../lib/firebase';
import { BranchRecord } from '../branches/branchTypes';

export interface ActivityLogRecord {
  id: string;
  userEmail: string;
  action: string;
  module: string;
  branchId?: string;
  targetEmail?: string;
  targetId?: string;
  clientId?: string;
  websiteName?: string;
  details: string;
  createdAt?: { toDate?: () => Date; toMillis?: () => number } | null;
}

function formatActionLabel(action: string): string {
  switch (action) {
    case 'invited_user':
      return 'Invited user';
    case 'updated_permissions':
      return 'Updated permissions';
    case 'disabled_user':
      return 'Disabled user';
    case 'enabled_user':
      return 'Enabled user';
    case 'deleted_user':
      return 'Deleted user';
    case 'seeded_branches':
      return 'Created starting branches';
    case 'added_branch':
      return 'Added branch';
    case 'renamed_branch':
      return 'Renamed branch';
    case 'disabled_branch':
      return 'Disabled branch';
    case 'enabled_branch':
      return 'Enabled branch';
    case 'moved_client_branch':
      return 'Moved client branch';
    case 'assigned_user_branches':
      return 'Assigned user branches';
    case 'assigned_branch_data':
      return 'Assigned branch data';
    case 'added_client':
      return 'Added client';
    case 'updated_client':
      return 'Updated client';
    case 'deleted_client':
      return 'Deleted client';
    case 'added_business_details':
      return 'Added business details';
    case 'updated_business_details':
      return 'Updated business details';
    case 'added_case':
      return 'Added service';
    case 'updated_case':
      return 'Updated service';
    case 'deleted_case':
      return 'Deleted service';
    case 'added_portal_login':
      return 'Added portal login';
    case 'updated_portal_login':
      return 'Updated portal login';
    case 'deleted_portal_login':
      return 'Deleted portal login';
    case 'revealed_password':
      return 'Revealed credential';
    case 'copied_password':
      return 'Copied credential';
    case 'added_ledger_entry':
      return 'Added ledger entry';
    case 'updated_ledger_entry':
      return 'Updated ledger entry';
    case 'deleted_ledger_entry':
      return 'Deleted ledger entry';
    case 'uploaded_document':
      return 'Uploaded document';
    case 'viewed_document':
      return 'Viewed document';
    case 'downloaded_document':
      return 'Downloaded document';
    case 'deleted_document':
      return 'Deleted document';
    case 'opened_website':
      return 'Opened website';
    case 'added_website':
      return 'Added website';
    case 'updated_website':
      return 'Updated website';
    case 'deleted_website':
      return 'Deleted website';
    default:
      return action.replace(/_/g, ' ');
  }
}

function getCreatedAtMillis(ts?: { toDate?: () => Date; toMillis?: () => number } | null): number {
  if (!ts) return 0;
  if (typeof ts.toMillis === 'function') return ts.toMillis();
  if (typeof ts.toDate === 'function') return ts.toDate().getTime();
  return 0;
}

function formatTimestamp(ts?: { toDate?: () => Date } | null): string {
  if (!ts || typeof ts.toDate !== 'function') {
    return 'Just now';
  }
  const date = ts.toDate();
  return date.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

interface ActivityLogProps {
  branches?: BranchRecord[];
}

/**
 * Displays the latest 50 audit events from Firestore's activityLog collection,
 * with a branch filter dropdown for super admins.
 */
export function ActivityLog({ branches = [] }: ActivityLogProps) {
  const [selectedBranchId, setSelectedBranchId] = useState<string>('all');
  const [entries, setEntries] = useState<ActivityLogRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const branchNameById = new Map(branches.map((b) => [b.id, b.name]));

  useEffect(() => {
    setLoading(true);
    const logQuery =
      selectedBranchId === 'all'
        ? query(collection(db, 'activityLog'), orderBy('createdAt', 'desc'), limit(50))
        : query(
            collection(db, 'activityLog'),
            where('branchId', '==', selectedBranchId),
            limit(200)
          );

    const unsubscribe = onSnapshot(
      logQuery,
      (snapshot) => {
        const items: ActivityLogRecord[] = snapshot.docs.map((docSnap) => ({
          id: docSnap.id,
          ...(docSnap.data() as Omit<ActivityLogRecord, 'id'>),
        }));
        if (selectedBranchId !== 'all') {
          items.sort(
            (a, b) => getCreatedAtMillis(b.createdAt) - getCreatedAtMillis(a.createdAt)
          );
        }
        setEntries(items.slice(0, 50));
        setError(null);
        setLoading(false);
      },
      (err) => {
        try {
          handleFirestoreError(err, OperationType.LIST, 'activityLog');
        } catch {
          setError('Unable to load activity log. Please check your permissions.');
          setLoading(false);
        }
      }
    );

    return () => unsubscribe();
  }, [selectedBranchId]);

  return (
    <div className="bg-white border border-slate-200 rounded-xl shadow-xs overflow-hidden">
      <div className="px-6 py-4 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-slate-900">
            Recent Activity Log
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Showing the latest 50 audit events, newest first.
          </p>
        </div>

        {branches.length > 0 && (
          <div className="flex items-center gap-2">
            <label
              htmlFor="activity-branch-filter"
              className="text-xs font-medium text-slate-600 whitespace-nowrap"
            >
              Branch:
            </label>
            <select
              id="activity-branch-filter"
              value={selectedBranchId}
              onChange={(e) => setSelectedBranchId(e.target.value)}
              className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
            >
              <option value="all">All branches</option>
              {branches.map((branch) => (
                <option key={branch.id} value={branch.id}>
                  {branch.name}
                  {!branch.isActive ? ' (Disabled)' : ''}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>

      {loading ? (
        <div className="p-6 space-y-3" aria-busy="true" aria-label="Loading activity log">
          {[1, 2, 3, 4].map((row) => (
            <div key={row} className="h-11 w-full rounded-lg bg-slate-100 animate-pulse" />
          ))}
        </div>
      ) : error ? (
        <div className="px-6 py-10 text-center text-sm text-red-700">{error}</div>
      ) : entries.length === 0 ? (
        <div className="px-6 py-12 text-center">
          <div className="mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-xl bg-slate-100 text-slate-500">
            <History className="h-5 w-5" aria-hidden="true" />
          </div>
          <p className="text-sm font-medium text-slate-900">No activity recorded yet</p>
          <p className="mt-1 text-sm text-slate-500">
            {selectedBranchId === 'all'
              ? 'Invites, permission changes, status updates, and office events will appear here.'
              : 'No recorded activity for this branch yet.'}
          </p>
        </div>
      ) : (
        <div className="overflow-x-auto max-h-[68vh] overflow-y-auto">
          <table className="w-full text-left text-sm">
            <thead className="sticky top-0 z-10 bg-table-head">
              <tr className="border-b border-slate-200 text-xs font-medium text-slate-500">
                <th className="px-6 py-3">Time</th>
                <th className="px-6 py-3">Who</th>
                <th className="px-6 py-3">Action</th>
                <th className="px-6 py-3">Branch</th>
                <th className="px-6 py-3">Target</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {entries.map((entry) => {
                const branchLabel = entry.branchId
                  ? branchNameById.get(entry.branchId) || entry.branchId
                  : 'Global';
                return (
                  <tr key={entry.id} className="hover:bg-slate-50/80 transition-colors">
                    <td className="px-6 py-3.5 text-xs font-mono tabular-nums text-slate-500 whitespace-nowrap">
                      {formatTimestamp(entry.createdAt)}
                    </td>
                    <td className="px-6 py-3.5 font-mono text-xs text-slate-800 whitespace-nowrap">
                      {entry.userEmail}
                    </td>
                    <td className="px-6 py-3.5">
                      <span className="inline-flex items-center rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-medium text-slate-700">
                        {formatActionLabel(entry.action)}
                      </span>
                      {entry.details && (
                        <div className="text-xs text-slate-500 mt-1">{entry.details}</div>
                      )}
                    </td>
                    <td className="px-6 py-3.5 text-xs text-slate-600 whitespace-nowrap">
                      <span className="inline-flex items-center rounded-md bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-700">
                        {branchLabel}
                      </span>
                    </td>
                    <td className="px-6 py-3.5 font-mono text-xs text-slate-600 whitespace-nowrap">
                      {entry.targetEmail || entry.targetId || entry.clientId || '—'}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
