import React, { useState } from 'react';
import { Pencil, Trash2, X } from 'lucide-react';
import { FamilyGroupRecord } from './clientTypes';

interface RenameFamilyModalProps {
  family: FamilyGroupRecord;
  onClose: () => void;
  onConfirm: (newName: string) => Promise<void>;
}

/**
 * Modal for renaming an existing Family Group.
 */
export function RenameFamilyModal({
  family,
  onClose,
  onConfirm,
}: RenameFamilyModalProps) {
  const [name, setName] = useState(family.familyName);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = name.trim();
    if (!clean) {
      setError('Family name is required.');
      return;
    }
    if (clean.length > 100) {
      setError('Family name must be 100 characters or fewer.');
      return;
    }
    if (clean === family.familyName.trim()) {
      onClose();
      return;
    }

    setError('');
    setSaving(true);
    try {
      await onConfirm(clean);
      onClose();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Unable to rename family right now.'
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-slate-900/50 backdrop-blur-[1px] p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="rename-family-title"
    >
      <div className="w-full max-w-md bg-white border border-slate-200 rounded-xl shadow-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Pencil className="h-4 w-4 text-primary" aria-hidden="true" />
            <h2
              id="rename-family-title"
              className="text-base font-semibold text-slate-900"
            >
              Rename Family
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            aria-label="Close rename modal"
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 disabled:opacity-50 cursor-pointer"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <form onSubmit={handleSubmit}>
          <div className="p-6 space-y-4">
            {error && (
              <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">
                {error}
              </div>
            )}

            <div>
              <label
                htmlFor="rename-family-input"
                className="block text-xs font-medium text-slate-700 mb-1.5"
              >
                Family Name <span className="text-red-600">*</span>
              </label>
              <input
                id="rename-family-input"
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                maxLength={100}
                autoFocus
                placeholder="e.g. Abbas Family"
                className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
              />
            </div>
          </div>

          <div className="px-6 py-4 bg-slate-50/80 border-t border-slate-200 flex items-center justify-end gap-3">
            <button
              type="button"
              onClick={onClose}
              disabled={saving}
              className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-white hover:bg-primary-hover disabled:opacity-60 cursor-pointer"
            >
              {saving ? 'Saving...' : 'Save Name'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

interface DeleteFamilyModalProps {
  family: FamilyGroupRecord;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}

/**
 * Confirmation dialog before deleting a Family Group.
 * Clarifies that member client profiles and uploaded files are never deleted.
 */
export function DeleteFamilyModal({
  family,
  onClose,
  onConfirm,
}: DeleteFamilyModalProps) {
  const [deleting, setDeleting] = useState(false);

  const handleConfirm = async () => {
    setDeleting(true);
    try {
      await onConfirm();
      onClose();
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-slate-900/50 backdrop-blur-[1px] p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="delete-family-title"
    >
      <div className="w-full max-w-md bg-white border border-slate-200 rounded-xl shadow-xl overflow-hidden">
        <div className="p-6 space-y-2.5">
          <div className="flex items-center gap-2 text-red-700">
            <Trash2 className="h-4 w-4 shrink-0" aria-hidden="true" />
            <h2
              id="delete-family-title"
              className="text-base font-semibold text-slate-900"
            >
              Delete "{family.familyName}"?
            </h2>
          </div>
          <p className="text-sm text-slate-600 leading-relaxed">
            This removes only the family group link from any assigned clients. Client profiles, portal logins, and uploaded Google Drive files will{' '}
            <strong className="font-semibold text-slate-800">not</strong> be deleted.
          </p>
        </div>

        <div className="px-6 py-4 bg-slate-50/80 border-t border-slate-200 flex items-center justify-end gap-3">
          <button
            type="button"
            onClick={onClose}
            disabled={deleting}
            className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void handleConfirm()}
            disabled={deleting}
            className="rounded-lg border border-red-300 bg-white px-4 py-2 text-sm font-medium text-red-700 hover:bg-red-50 disabled:opacity-60 cursor-pointer"
          >
            {deleting ? 'Removing...' : 'Delete Family'}
          </button>
        </div>
      </div>
    </div>
  );
}
