import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  Pencil,
  Plus,
  Search,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import { FAMILY_ROLE_OPTIONS, FamilyGroupRecord } from './clientTypes';
import { suggestFamilyName } from './familyUtils';

interface FamilyPickerProps {
  families: FamilyGroupRecord[];
  selectedFamilyId: string;
  selectedRole: string;
  suggestedSourceFatherName?: string;
  suggestedSourceClientName?: string;
  disabled?: boolean;
  compact?: boolean;
  canEdit?: boolean;
  onChange: (nextFamilyId: string, nextRole: string) => void;
  onCreateFamily: (familyName: string) => Promise<FamilyGroupRecord>;
  onRequestRenameFamily?: (family: FamilyGroupRecord) => void;
  onRequestDeleteFamily?: (family: FamilyGroupRecord) => void;
}

/**
 * Searchable Family selector with "+ Create new family", Relation dropdown,
 * "Remove from family" button, and optional Rename/Delete actions.
 */
export function FamilyPicker({
  families,
  selectedFamilyId,
  selectedRole,
  suggestedSourceFatherName,
  suggestedSourceClientName,
  disabled = false,
  compact = false,
  canEdit = true,
  onChange,
  onCreateFamily,
  onRequestRenameFamily,
  onRequestDeleteFamily,
}: FamilyPickerProps) {
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');
  const [creatingMode, setCreatingMode] = useState(false);
  const [newFamilyName, setNewFamilyName] = useState('');
  const [creatingBusy, setCreatingBusy] = useState(false);
  const [createError, setCreateError] = useState('');

  const containerRef = useRef<HTMLDivElement | null>(null);

  const selectedFamily = useMemo(
    () => families.find((f) => f.id === selectedFamilyId) || null,
    [families, selectedFamilyId]
  );

  const filteredFamilies = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    const sorted = [...families].sort((a, b) =>
      a.familyName.localeCompare(b.familyName)
    );
    if (!q) return sorted;
    return sorted.filter((f) => f.familyName.toLowerCase().includes(q));
  }, [families, searchTerm]);

  useEffect(() => {
    if (!dropdownOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(event.target as Node)
      ) {
        setDropdownOpen(false);
        setCreatingMode(false);
        setCreateError('');
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setDropdownOpen(false);
        setCreatingMode(false);
        setCreateError('');
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [dropdownOpen]);

  const openCreateForm = () => {
    const suggested = suggestFamilyName(
      suggestedSourceFatherName,
      suggestedSourceClientName
    );
    setNewFamilyName(searchTerm.trim() || suggested);
    setCreateError('');
    setCreatingMode(true);
  };

  const handleConfirmCreate = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const clean = newFamilyName.trim();
    if (!clean) {
      setCreateError('Please enter a family name.');
      return;
    }
    if (clean.length > 100) {
      setCreateError('Family name must be 100 characters or fewer.');
      return;
    }

    setCreatingBusy(true);
    setCreateError('');
    try {
      const created = await onCreateFamily(clean);
      onChange(created.id, selectedRole);
      setCreatingMode(false);
      setDropdownOpen(false);
      setSearchTerm('');
    } catch (err) {
      setCreateError(
        err instanceof Error ? err.message : 'Unable to create family group.'
      );
    } finally {
      setCreatingBusy(false);
    }
  };

  return (
    <div
      className={
        compact
          ? 'flex flex-wrap items-center gap-2'
          : 'grid grid-cols-1 sm:grid-cols-2 gap-4 items-end'
      }
    >
      {/* Searchable Family Dropdown */}
      <div
        ref={containerRef}
        className={compact ? 'relative min-w-[210px]' : 'relative'}
      >
        {!compact && (
          <label className="block text-xs font-medium text-slate-700 mb-1.5">
            Family Group
          </label>
        )}

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={disabled || !canEdit}
            onClick={() => {
              setDropdownOpen((prev) => !prev);
              setCreatingMode(false);
              setCreateError('');
            }}
            aria-expanded={dropdownOpen}
            className={`flex-1 inline-flex items-center justify-between gap-2 rounded-lg border border-slate-200 bg-white text-left transition-colors focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20 disabled:opacity-60 cursor-pointer ${
              compact ? 'px-3 py-1.5 text-xs' : 'px-3 py-2 text-sm'
            }`}
          >
            <span className="inline-flex items-center gap-2 min-w-0">
              <Users className="h-3.5 w-3.5 text-slate-400 shrink-0" aria-hidden="true" />
              <span
                className={`truncate ${
                  selectedFamily ? 'text-slate-900 font-medium' : 'text-slate-400'
                }`}
              >
                {selectedFamily
                  ? selectedFamily.familyName
                  : compact
                    ? 'Assign Family...'
                    : '— No Family (Optional) —'}
              </span>
            </span>
            <ChevronDown className="h-3.5 w-3.5 text-slate-400 shrink-0" aria-hidden="true" />
          </button>

          {selectedFamily && canEdit && onRequestRenameFamily && (
            <button
              type="button"
              disabled={disabled}
              onClick={() => onRequestRenameFamily(selectedFamily)}
              title="Rename family"
              aria-label={`Rename ${selectedFamily.familyName}`}
              className="rounded-lg border border-slate-200 bg-white p-2 text-slate-500 hover:bg-slate-50 hover:text-primary disabled:opacity-50 cursor-pointer"
            >
              <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}

          {selectedFamily && canEdit && onRequestDeleteFamily && (
            <button
              type="button"
              disabled={disabled}
              onClick={() => onRequestDeleteFamily(selectedFamily)}
              title="Delete family group"
              aria-label={`Delete ${selectedFamily.familyName}`}
              className="rounded-lg border border-slate-200 bg-white p-2 text-slate-500 hover:bg-red-50 hover:text-red-600 disabled:opacity-50 cursor-pointer"
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}
        </div>

        {dropdownOpen && (
          <div className="absolute left-0 mt-1.5 w-72 rounded-xl border border-slate-200 bg-white shadow-xl z-50 overflow-hidden">
            {creatingMode ? (
              <div className="p-3 space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-slate-900">
                    New Family Group
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setCreatingMode(false);
                      setCreateError('');
                    }}
                    className="rounded p-0.5 text-slate-400 hover:text-slate-700 cursor-pointer"
                    aria-label="Cancel creating family"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>

                {createError && (
                  <p className="text-[11px] text-red-700 bg-red-50 border border-red-200 rounded px-2 py-1">
                    {createError}
                  </p>
                )}

                <input
                  type="text"
                  value={newFamilyName}
                  onChange={(e) => setNewFamilyName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void handleConfirmCreate();
                    }
                  }}
                  maxLength={100}
                  autoFocus
                  placeholder="e.g. Abbas Family"
                  className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-900 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
                />

                <div className="flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setCreatingMode(false)}
                    disabled={creatingBusy}
                    className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-600 hover:bg-slate-50 cursor-pointer"
                  >
                    Back
                  </button>
                  <button
                    type="button"
                    disabled={creatingBusy}
                    onClick={() => void handleConfirmCreate()}
                    className="rounded-lg bg-primary px-3 py-1 text-xs font-medium text-white hover:bg-primary-hover disabled:opacity-60 cursor-pointer"
                  >
                    {creatingBusy ? 'Creating...' : 'Create & Select'}
                  </button>
                </div>
              </div>
            ) : (
              <>
                <div className="p-2 border-b border-slate-100">
                  <div className="relative">
                    <Search
                      className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                      aria-hidden="true"
                    />
                    <input
                      type="text"
                      value={searchTerm}
                      onChange={(e) => setSearchTerm(e.target.value)}
                      autoFocus
                      placeholder="Search families..."
                      className="w-full rounded-lg border border-slate-200 bg-slate-50/70 pl-8 pr-2.5 py-1.5 text-xs text-slate-900 placeholder:text-slate-400 focus:bg-white focus:border-primary focus:outline-none"
                    />
                  </div>
                </div>

                <div className="max-h-52 overflow-y-auto py-1">
                  {filteredFamilies.length === 0 ? (
                    <div className="px-3 py-3 text-xs text-slate-500 text-center">
                      No matching families found
                    </div>
                  ) : (
                    filteredFamilies.map((fam) => {
                      const isSelected = fam.id === selectedFamilyId;
                      return (
                        <button
                          key={fam.id}
                          type="button"
                          onClick={() => {
                            onChange(fam.id, selectedRole);
                            setDropdownOpen(false);
                            setSearchTerm('');
                          }}
                          className={`w-full px-3 py-1.5 text-left text-xs flex items-center justify-between gap-2 transition-colors cursor-pointer ${
                            isSelected
                              ? 'bg-blue-50/80 text-primary font-medium'
                              : 'text-slate-700 hover:bg-slate-50'
                          }`}
                        >
                          <span className="truncate">{fam.familyName}</span>
                          <span className="inline-flex items-center gap-1.5 shrink-0">
                            <span className="text-[11px] text-slate-400 tabular-nums">
                              {fam.memberCount ?? 0}
                            </span>
                            {isSelected && (
                              <Check className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
                            )}
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>

                <div className="p-1.5 border-t border-slate-100 bg-slate-50/60">
                  <button
                    type="button"
                    onClick={openCreateForm}
                    className="w-full inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-primary hover:bg-blue-50 transition-colors cursor-pointer"
                  >
                    <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>+ Create new family</span>
                  </button>
                </div>
              </>
            )}
          </div>
        )}
      </div>

      {/* Relation Dropdown + Remove from family button */}
      <div className={compact ? 'flex items-center gap-2' : 'flex items-end gap-2'}>
        <div className="flex-1">
          {!compact && (
            <label
              htmlFor="client-family-role"
              className="block text-xs font-medium text-slate-700 mb-1.5"
            >
              Relation
            </label>
          )}
          <select
            id={compact ? undefined : 'client-family-role'}
            value={selectedFamilyId ? selectedRole : ''}
            onChange={(e) => onChange(selectedFamilyId, e.target.value)}
            disabled={disabled || !canEdit || !selectedFamilyId}
            aria-label="Family relation"
            className={`w-full rounded-lg border border-slate-200 bg-white text-slate-900 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20 disabled:bg-slate-50 disabled:text-slate-400 ${
              compact ? 'px-2.5 py-1.5 text-xs' : 'px-3 py-2 text-sm'
            }`}
          >
            <option value="">— Relation —</option>
            {FAMILY_ROLE_OPTIONS.map((role) => (
              <option key={role} value={role}>
                {role}
              </option>
            ))}
          </select>
        </div>

        {selectedFamilyId && canEdit && (
          <button
            type="button"
            disabled={disabled}
            onClick={() => onChange('', '')}
            className={`inline-flex items-center gap-1 rounded-lg border border-red-200 bg-white font-medium text-red-600 hover:bg-red-50 transition-colors whitespace-nowrap disabled:opacity-50 cursor-pointer ${
              compact ? 'px-2.5 py-1.5 text-xs' : 'px-3 py-2 text-xs'
            }`}
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Remove from family</span>
          </button>
        )}
      </div>
    </div>
  );
}
