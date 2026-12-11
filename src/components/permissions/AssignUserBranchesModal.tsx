import React, { useState } from 'react';
import { Building2, Loader2, X } from 'lucide-react';
import { doc, serverTimestamp, updateDoc, writeBatch } from 'firebase/firestore';
import { StaffProfile } from '../../context/AuthContext';
import { db, handleFirestoreError, OperationType } from '../../lib/firebase';
import { BranchRecord } from '../branches/branchTypes';
import { logPermissionActivity } from './activityLogger';

export type AssignUserBranchesTarget =
  | { mode: 'single'; user: StaffProfile }
  | { mode: 'bulk'; users: StaffProfile[] };

interface AssignUserBranchesModalProps {
  target: AssignUserBranchesTarget;
  currentUserEmail: string;
  branches: BranchRecord[];
  currentBranchId?: string;
  onClose: () => void;
  onSuccess: (message: string) => void;
  onError: (message: string) => void;
}

const MAX_BATCH_SIZE = 400;

/**
 * Lightweight modal for assigning branches to one existing user or bulk-assigning
 * branches to staff users who currently have no branch assigned, without altering roles
 * or module permissions.
 */
export function AssignUserBranchesModal({
  target,
  currentUserEmail,
  branches,
  currentBranchId,
  onClose,
  onSuccess,
  onError,
}: AssignUserBranchesModalProps) {
  const initialSelectedBranches =
    target.mode === 'single'
      ? Array.isArray(target.user.branches)
        ? target.user.branches
        : []
      : branches.filter((b) => b.isActive).length === 1
        ? [branches.filter((b) => b.isActive)[0].id]
        : currentBranchId
          ? [currentBranchId]
          : [];

  const [selectedBranches, setSelectedBranches] = useState<string[]>(initialSelectedBranches);
  const [selectedUserEmails, setSelectedUserEmails] = useState<string[]>(() =>
    target.mode === 'bulk' ? target.users.map((u) => u.email.toLowerCase()) : []
  );
  const [validationError, setValidationError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const selectableBranches = branches.filter(
    (b) => b.isActive || selectedBranches.includes(b.id)
  );
  const branchNameMap = new Map(branches.map((b) => [b.id, b.name]));

  const toggleBranch = (branchId: string) => {
    setValidationError(null);
    setSelectedBranches((prev) =>
      prev.includes(branchId) ? prev.filter((id) => id !== branchId) : [...prev, branchId]
    );
  };

  const toggleUser = (email: string) => {
    setValidationError(null);
    const normalized = email.toLowerCase();
    setSelectedUserEmails((prev) =>
      prev.includes(normalized)
        ? prev.filter((e) => e !== normalized)
        : [...prev, normalized]
    );
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (selectedBranches.length === 0) {
      setValidationError('Please select at least one branch.');
      return;
    }

    if (target.mode === 'bulk' && selectedUserEmails.length === 0) {
      setValidationError('Please select at least one staff member to update.');
      return;
    }

    setSubmitting(true);
    setValidationError(null);
    const branchNamesLabel = selectedBranches
      .map((id) => branchNameMap.get(id) || id)
      .join(', ');
    const updaterEmail = currentUserEmail.toLowerCase();

    try {
      if (target.mode === 'single') {
        const targetEmail = target.user.email.toLowerCase();
        const profilePath = `profiles/${targetEmail}`;
        try {
          await updateDoc(doc(db, 'profiles', targetEmail), {
            branches: selectedBranches,
            updatedAt: serverTimestamp(),
            updatedBy: updaterEmail,
          });
        } catch (err) {
          handleFirestoreError(err, OperationType.UPDATE, profilePath);
        }

        await logPermissionActivity({
          userEmail: updaterEmail,
          action: 'assigned_user_branches',
          targetEmail,
          details: `Assigned branches [${branchNamesLabel}] to ${target.user.fullName} (${targetEmail})`,
          branchId: currentBranchId || selectedBranches[0],
        });

        onSuccess(`Branches updated for ${target.user.fullName}.`);
      } else {
        for (let i = 0; i < selectedUserEmails.length; i += MAX_BATCH_SIZE) {
          const chunk = selectedUserEmails.slice(i, i + MAX_BATCH_SIZE);
          const batch = writeBatch(db);
          for (const email of chunk) {
            batch.update(doc(db, 'profiles', email), {
              branches: selectedBranches,
              updatedAt: serverTimestamp(),
              updatedBy: updaterEmail,
            });
          }
          try {
            await batch.commit();
          } catch (err) {
            handleFirestoreError(err, OperationType.UPDATE, 'profiles');
          }
        }

        await logPermissionActivity({
          userEmail: updaterEmail,
          action: 'assigned_user_branches',
          targetId: `${selectedUserEmails.length}_users`,
          details: `Assigned branches [${branchNamesLabel}] to ${selectedUserEmails.length} staff user(s): ${selectedUserEmails.join(', ')}`,
          branchId: currentBranchId || selectedBranches[0],
        });

        onSuccess(
          `Assigned ${selectedBranches.length === 1 ? branchNamesLabel : `${selectedBranches.length} branches`} to ${selectedUserEmails.length} user(s).`
        );
      }

      onClose();
    } catch (err) {
      console.error('Failed to assign branches:', err);
      onError('Unable to assign branches due to a Firestore permission or network error.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-[1px] p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="assign-user-branches-title"
    >
      <div className="w-full max-w-lg max-h-[90vh] flex flex-col bg-white border border-slate-200 rounded-xl shadow-xl overflow-hidden">
        <div className="shrink-0 flex items-center justify-between px-6 py-4 border-b border-slate-200 bg-slate-50/70">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-blue-50 text-primary">
              <Building2 className="h-4 w-4" aria-hidden="true" />
            </div>
            <div>
              <h2
                id="assign-user-branches-title"
                className="text-base font-semibold text-slate-900"
              >
                {target.mode === 'single'
                  ? 'Assign Branch Access'
                  : 'Assign Branches to Unassigned Users'}
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                {target.mode === 'single' ? (
                  <>
                    {target.user.fullName} ·{' '}
                    <span className="font-mono">{target.user.email}</span>
                  </>
                ) : (
                  'Existing roles and module permissions stay unchanged.'
                )}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-200/60 hover:text-slate-700 cursor-pointer"
            aria-label="Close assign branches modal"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="flex flex-col flex-1 min-h-0">
          <div className="overflow-y-auto flex-1 p-6 space-y-5">
            {validationError && (
              <div
                className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"
                role="alert"
              >
                {validationError}
              </div>
            )}

            {/* Branch Checkboxes */}
            <div className="space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                  Select Branch Access <span className="text-danger">*</span>
                </span>
                <span className="text-xs text-slate-500">
                  {selectedBranches.length} selected
                </span>
              </div>

              {selectableBranches.length === 0 ? (
                <p className="rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-800">
                  No active branches found. Create branches on the Branches page first.
                </p>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  {selectableBranches.map((branch) => {
                    const checked = selectedBranches.includes(branch.id);
                    return (
                      <label
                        key={branch.id}
                        className={`flex items-center gap-2.5 rounded-lg border px-3 py-2.5 text-sm cursor-pointer transition-colors ${
                          checked
                            ? 'border-primary bg-blue-50/50 text-slate-900'
                            : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={submitting}
                          onChange={() => toggleBranch(branch.id)}
                          className="h-4 w-4 rounded border-slate-300 text-primary focus:ring-primary/20"
                        />
                        <span className="font-medium truncate">{branch.name}</span>
                        {!branch.isActive && (
                          <span className="text-[11px] rounded bg-slate-100 px-1.5 py-0.5 text-slate-500">
                            Disabled
                          </span>
                        )}
                      </label>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Staff selection list in bulk mode */}
            {target.mode === 'bulk' && (
              <div className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                    Staff Users Without Branches ({selectedUserEmails.length}/
                    {target.users.length})
                  </span>
                  <div className="flex items-center gap-2 text-xs">
                    <button
                      type="button"
                      disabled={submitting}
                      onClick={() =>
                        setSelectedUserEmails(
                          target.users.map((u) => u.email.toLowerCase())
                        )
                      }
                      className="text-primary hover:underline cursor-pointer"
                    >
                      Select all
                    </button>
                    <span className="text-slate-300">|</span>
                    <button
                      type="button"
                      disabled={submitting}
                      onClick={() => setSelectedUserEmails([])}
                      className="text-slate-600 hover:underline cursor-pointer"
                    >
                      Clear
                    </button>
                  </div>
                </div>

                <div className="max-h-52 overflow-y-auto divide-y divide-slate-100 rounded-xl border border-slate-200 bg-white">
                  {target.users.map((staff) => {
                    const emailLower = staff.email.toLowerCase();
                    const checked = selectedUserEmails.includes(emailLower);
                    return (
                      <label
                        key={emailLower}
                        className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-sm hover:bg-slate-50 cursor-pointer"
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={submitting}
                            onChange={() => toggleUser(emailLower)}
                            className="h-4 w-4 rounded border-slate-300 text-primary focus:ring-primary/20"
                          />
                          <div className="min-w-0">
                            <p className="font-medium text-slate-900 truncate">
                              {staff.fullName}
                            </p>
                            <p className="text-xs font-mono text-slate-500 truncate">
                              {emailLower}
                            </p>
                          </div>
                        </div>
                        <span
                          className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                            staff.isActive
                              ? 'bg-emerald-50 text-emerald-700'
                              : 'bg-slate-100 text-slate-600'
                          }`}
                        >
                          {staff.isActive ? 'Active' : 'Disabled'}
                        </span>
                      </label>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          <div className="shrink-0 px-6 py-4 border-t border-slate-200 bg-white flex items-center justify-end gap-3">
            <button
              type="button"
              onClick={onClose}
              disabled={submitting}
              className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting || selectableBranches.length === 0}
              className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-white hover:bg-primary-hover transition-colors cursor-pointer disabled:opacity-60"
            >
              {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
              <span>
                {submitting
                  ? 'Saving...'
                  : target.mode === 'single'
                    ? 'Save Branches'
                    : `Assign to ${selectedUserEmails.length} User(s)`}
              </span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
