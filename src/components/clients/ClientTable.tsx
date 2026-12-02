import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Columns3,
  Eye,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import { PopoverAnchorRect } from '../logins/ClientLoginsPopover';
import { ClientAvatar } from './ClientAvatar';
import {
  CLIENT_STATUS_OPTIONS,
  ClientRecord,
  formatClientDate,
  formatCnicInput,
  PRESET_CLIENT_TYPES,
} from './clientTypes';

export type InlineEditableField =
  | 'name'
  | 'fatherName'
  | 'clientType'
  | 'mobile'
  | 'cnic'
  | 'status';

export type ClientColumnKey = InlineEditableField | 'logins' | 'addedDate';

export type MissingFilterValue = 'all' | 'logins';

interface ClientColumnDef {
  key: ClientColumnKey;
  label: string;
}

const ALL_CLIENT_COLUMNS: ClientColumnDef[] = [
  { key: 'name', label: 'Name' },
  { key: 'fatherName', label: 'Father Name' },
  { key: 'clientType', label: 'Client Type' },
  { key: 'mobile', label: 'Mobile' },
  { key: 'cnic', label: 'CNIC' },
  { key: 'status', label: 'Status' },
  { key: 'logins', label: 'Logins' },
  { key: 'addedDate', label: 'Added Date' },
];

const VALID_COLUMN_KEYS = new Set<ClientColumnKey>(ALL_CLIENT_COLUMNS.map((c) => c.key));
const STORAGE_KEY_PREFIX = 'gt_clients_hidden_columns:';

function buildStorageKey(userKey?: string): string {
  const normalized = (userKey || 'default').trim().toLowerCase() || 'default';
  return `${STORAGE_KEY_PREFIX}${normalized}`;
}

/**
 * Loads persisted hidden column keys for the current user from localStorage.
 * Safely guards against storage access errors, malformed JSON, or hiding all columns.
 */
function loadHiddenColumns(storageKey: string): ClientColumnKey[] {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return [];
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];

    const deduped: ClientColumnKey[] = [];
    for (const item of parsed) {
      if (
        typeof item === 'string' &&
        VALID_COLUMN_KEYS.has(item as ClientColumnKey) &&
        !deduped.includes(item as ClientColumnKey)
      ) {
        deduped.push(item as ClientColumnKey);
      }
    }

    // Never allow all columns to be hidden at once
    if (deduped.length >= ALL_CLIENT_COLUMNS.length) {
      return [];
    }
    return deduped;
  } catch {
    return [];
  }
}

/**
 * Saves the current user's hidden columns preference to localStorage.
 */
function saveHiddenColumns(storageKey: string, hiddenCols: ClientColumnKey[]): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    if (hiddenCols.length === 0) {
      window.localStorage.removeItem(storageKey);
    } else {
      window.localStorage.setItem(storageKey, JSON.stringify(hiddenCols));
    }
  } catch {
    // Ignore browser storage quota or privacy mode errors
  }
}

interface ClientTableProps {
  clients: ClientRecord[];
  loading: boolean;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
  searchQuery: string;
  onSearchChange: (q: string) => void;
  typeFilter: string;
  onTypeFilterChange: (val: string) => void;
  statusFilter: string;
  onStatusFilterChange: (val: string) => void;
  missingFilter: MissingFilterValue;
  onMissingFilterChange: (val: MissingFilterValue) => void;
  userKey?: string;
  isSuperAdmin: boolean;
  canAdd: boolean;
  canEdit: boolean;
  canDelete: boolean;
  canViewLogins: boolean;
  canAddLogins: boolean;
  recalculatingLogins: boolean;
  onRecalculateLogins: () => Promise<void>;
  onOpenLoginsPopover: (
    client: ClientRecord,
    anchorRect: PopoverAnchorRect,
    openAdd?: boolean
  ) => void;
  onAddClick: () => void;
  onViewClick: (client: ClientRecord) => void;
  onDeleteClick: (client: ClientRecord) => void;
  onInlineSave: (
    client: ClientRecord,
    field: InlineEditableField,
    value: string
  ) => Promise<boolean>;
  onClearField: (
    client: ClientRecord,
    field: Exclude<InlineEditableField, 'name'>
  ) => Promise<void>;
}

function getStatusBadgeClass(status?: string): string {
  switch (status) {
    case 'Active':
      return 'bg-emerald-50 text-emerald-700';
    case 'Pending':
      return 'bg-amber-50 text-amber-800';
    case 'Completed':
      return 'bg-blue-50 text-primary';
    case 'On Hold':
      return 'bg-slate-100 text-slate-600';
    default:
      return 'bg-slate-100 text-slate-500';
  }
}

/**
 * Searchable, filterable Clients directory table with single-line fixed-height rows:
 * - Permission-gated Logins column after Status showing department pills + count badge or "No logins +"
 * - Header ✕ buttons to temporarily hide columns per-browser (persisted per user in localStorage)
 * - "Columns" dropdown next to filters to toggle columns, reset to default, or recalculate login counts (super admin)
 * - "Missing: Logins" filter backed by paginated Firestore query (loginCount == 0)
 * - Click-to-edit inline cells and per-cell clear (✕) button with 5s Undo toast
 */
export function ClientTable({
  clients,
  loading,
  hasMore,
  loadingMore,
  onLoadMore,
  searchQuery,
  onSearchChange,
  typeFilter,
  onTypeFilterChange,
  statusFilter,
  onStatusFilterChange,
  missingFilter,
  onMissingFilterChange,
  userKey,
  isSuperAdmin,
  canAdd,
  canEdit,
  canDelete,
  canViewLogins,
  canAddLogins,
  recalculatingLogins,
  onRecalculateLogins,
  onOpenLoginsPopover,
  onAddClick,
  onViewClick,
  onDeleteClick,
  onInlineSave,
  onClearField,
}: ClientTableProps) {
  const storageKey = buildStorageKey(userKey);
  const [hiddenColumns, setHiddenColumns] = useState<ClientColumnKey[]>(() =>
    loadHiddenColumns(storageKey)
  );
  const [columnsMenuOpen, setColumnsMenuOpen] = useState(false);

  const [editingCell, setEditingCell] = useState<{
    clientId: string;
    field: InlineEditableField;
  } | null>(null);
  const [draftValue, setDraftValue] = useState('');
  const [customTypeMode, setCustomTypeMode] = useState(false);
  const [savingCellKey, setSavingCellKey] = useState<string | null>(null);
  const [savedCellKey, setSavedCellKey] = useState<string | null>(null);

  // Prevent duplicate blur saves after Enter or accidental save after Escape
  const committingRef = useRef(false);
  const cancelledRef = useRef(false);
  const savedTimerRef = useRef<number | null>(null);
  const columnsMenuRef = useRef<HTMLDivElement | null>(null);

  // Sync hidden columns if the signed-in user changes
  useEffect(() => {
    setHiddenColumns(loadHiddenColumns(storageKey));
  }, [storageKey]);

  // Close Columns dropdown on outside click or Escape key
  useEffect(() => {
    if (!columnsMenuOpen) return;

    const handlePointerDown = (event: MouseEvent) => {
      if (
        columnsMenuRef.current &&
        !columnsMenuRef.current.contains(event.target as Node)
      ) {
        setColumnsMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setColumnsMenuOpen(false);
      }
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [columnsMenuOpen]);

  useEffect(() => {
    return () => {
      if (savedTimerRef.current !== null) {
        window.clearTimeout(savedTimerRef.current);
      }
    };
  }, []);

  // Exclude Logins column unless user has can('portal_logins', 'view')
  const availableColumns = useMemo(
    () => ALL_CLIENT_COLUMNS.filter((col) => col.key !== 'logins' || canViewLogins),
    [canViewLogins]
  );
  const availableKeySet = useMemo(
    () => new Set<ClientColumnKey>(availableColumns.map((c) => c.key)),
    [availableColumns]
  );

  const activeHiddenColumns = useMemo(
    () => hiddenColumns.filter((key) => availableKeySet.has(key)),
    [hiddenColumns, availableKeySet]
  );

  const hiddenSet = useMemo(() => {
    const set = new Set<ClientColumnKey>(activeHiddenColumns);
    // Guarantee at least one available column stays visible
    if (set.size >= availableColumns.length && availableColumns.length > 0) {
      set.delete(availableColumns[0].key);
    }
    return set;
  }, [activeHiddenColumns, availableColumns]);

  const visibleColumns = useMemo(
    () => availableColumns.filter((col) => !hiddenSet.has(col.key)),
    [availableColumns, hiddenSet]
  );

  // At least one data column must always remain visible
  const canHideColumn = visibleColumns.length > 1;

  const updateHiddenColumns = (next: ClientColumnKey[]) => {
    setHiddenColumns(next);
    saveHiddenColumns(storageKey, next);
  };

  const handleHideColumn = (colKey: ClientColumnKey) => {
    if (hiddenSet.has(colKey) || !canHideColumn) return;
    if (editingCell?.field === colKey) {
      setEditingCell(null);
      setCustomTypeMode(false);
    }
    updateHiddenColumns([...hiddenColumns, colKey]);
  };

  const handleToggleColumn = (colKey: ClientColumnKey) => {
    if (hiddenSet.has(colKey)) {
      updateHiddenColumns(hiddenColumns.filter((k) => k !== colKey));
      return;
    }
    handleHideColumn(colKey);
  };

  const handleResetColumns = () => {
    updateHiddenColumns([]);
  };

  const availableTypes = Array.from(
    new Set<string>([
      ...PRESET_CLIENT_TYPES,
      ...clients.map((c) => c.clientType).filter(Boolean),
    ])
  );

  const normalizedQuery = searchQuery.trim().toLowerCase();

  // Search and filters always evaluate all client fields regardless of hidden columns
  const filteredClients = clients.filter((client) => {
    if (typeFilter !== 'all' && client.clientType !== typeFilter) {
      return false;
    }
    if (statusFilter !== 'all' && client.status !== statusFilter) {
      return false;
    }
    if (!normalizedQuery) return true;

    const haystacks = [
      client.nameLower || client.name,
      client.fatherName,
      client.mobile,
      client.cnic,
      client.ntn,
      client.incNo,
    ];
    return haystacks.some((field) => (field || '').toLowerCase().includes(normalizedQuery));
  });

  const hasActiveFilters =
    normalizedQuery.length > 0 ||
    typeFilter !== 'all' ||
    statusFilter !== 'all' ||
    missingFilter !== 'all';

  const isEditing = (clientId: string, field: InlineEditableField) =>
    editingCell?.clientId === clientId && editingCell?.field === field;

  const startEdit = (client: ClientRecord, field: InlineEditableField) => {
    if (!canEdit || savingCellKey) return;
    cancelledRef.current = false;
    committingRef.current = false;
    setCustomTypeMode(false);
    setDraftValue((client[field] || '') as string);
    setEditingCell({ clientId: client.id, field });
  };

  const cancelEdit = () => {
    cancelledRef.current = true;
    setEditingCell(null);
    setCustomTypeMode(false);
  };

  const markCellSaved = (key: string) => {
    setSavedCellKey(key);
    if (savedTimerRef.current !== null) {
      window.clearTimeout(savedTimerRef.current);
    }
    savedTimerRef.current = window.setTimeout(() => {
      setSavedCellKey((prev) => (prev === key ? null : prev));
    }, 1000);
  };

  const commitEdit = async (
    client: ClientRecord,
    field: InlineEditableField,
    nextRawValue: string
  ) => {
    if (committingRef.current || cancelledRef.current) return;
    committingRef.current = true;

    const previousValue = ((client[field] || '') as string).trim();
    const nextValue = nextRawValue.trim();

    setEditingCell(null);
    setCustomTypeMode(false);

    if (previousValue === nextValue) {
      committingRef.current = false;
      return;
    }

    const key = `${client.id}:${field}`;
    setSavingCellKey(key);
    try {
      const ok = await onInlineSave(client, field, nextValue);
      if (ok) {
        markCellSaved(key);
      }
    } finally {
      setSavingCellKey(null);
      committingRef.current = false;
    }
  };

  const handleInputBlur = (client: ClientRecord, field: InlineEditableField) => {
    if (cancelledRef.current) {
      cancelledRef.current = false;
      return;
    }
    void commitEdit(client, field, draftValue);
  };

  const handleInputKeyDown = (
    e: React.KeyboardEvent<HTMLInputElement | HTMLSelectElement>,
    client: ClientRecord,
    field: InlineEditableField
  ) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      cancelEdit();
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      void commitEdit(client, field, draftValue);
    }
  };

  const renderSavedBadge = (cellKey: string) => {
    if (savedCellKey !== cellKey) return null;
    return (
      <span className="inline-flex items-center gap-0.5 text-[10px] font-medium text-emerald-600 shrink-0">
        <Check className="h-3 w-3" aria-hidden="true" />
        <span>Saved</span>
      </span>
    );
  };

  const renderClearButton = (
    client: ClientRecord,
    field: Exclude<InlineEditableField, 'name'>,
    label: string
  ) => {
    if (!canEdit || !client[field] || isEditing(client.id, field)) return null;
    return (
      <button
        type="button"
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => {
          e.stopPropagation();
          void onClearField(client, field);
        }}
        title={`Clear ${label}`}
        aria-label={`Clear ${label} for ${client.name}`}
        className="opacity-100 sm:opacity-0 sm:group-hover/cell:opacity-100 sm:focus-visible:opacity-100 shrink-0 rounded p-0.5 text-slate-400 hover:bg-slate-200/70 hover:text-slate-700 transition-opacity cursor-pointer"
      >
        <X className="h-3 w-3" aria-hidden="true" />
      </button>
    );
  };

  const renderDataCell = (client: ClientRecord, colKey: ClientColumnKey) => {
    switch (colKey) {
      case 'name':
        return (
          <td key={colKey} className="px-4 py-1.5 align-middle">
            <div className="group/cell flex items-center gap-1.5 min-w-0 h-8">
              {isEditing(client.id, 'name') ? (
                <input
                  type="text"
                  value={draftValue}
                  onChange={(e) => setDraftValue(e.target.value)}
                  onBlur={() => handleInputBlur(client, 'name')}
                  onKeyDown={(e) => handleInputKeyDown(e, client, 'name')}
                  maxLength={120}
                  autoFocus
                  aria-label="Edit client name"
                  className="w-full h-7 rounded px-2 text-sm font-medium text-slate-900 bg-white ring-2 ring-primary/40 focus:outline-none"
                />
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      if (editingCell) return;
                      onViewClick(client);
                    }}
                    title={client.name}
                    className="inline-flex items-center gap-2 min-w-0 text-left font-medium text-slate-900 hover:text-primary transition-colors cursor-pointer"
                  >
                    <ClientAvatar
                      name={client.name}
                      photoData={client.photoData}
                      size="sm"
                    />
                    <span className="truncate">{client.name}</span>
                  </button>
                  {canEdit && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        startEdit(client, 'name');
                      }}
                      title="Edit Name"
                      aria-label={`Edit name for ${client.name}`}
                      className="opacity-100 sm:opacity-0 sm:group-hover/cell:opacity-100 sm:focus-visible:opacity-100 shrink-0 rounded p-1 text-slate-400 hover:bg-slate-200/70 hover:text-primary transition-opacity cursor-pointer"
                    >
                      <Pencil className="h-3 w-3" aria-hidden="true" />
                    </button>
                  )}
                  {renderSavedBadge(`${client.id}:name`)}
                </>
              )}
            </div>
          </td>
        );

      case 'fatherName':
        return (
          <td key={colKey} className="px-4 py-1.5 align-middle">
            <div className="group/cell flex items-center justify-between gap-1 min-w-0 h-8">
              {isEditing(client.id, 'fatherName') ? (
                <input
                  type="text"
                  value={draftValue}
                  onChange={(e) => setDraftValue(e.target.value)}
                  onBlur={() => handleInputBlur(client, 'fatherName')}
                  onKeyDown={(e) => handleInputKeyDown(e, client, 'fatherName')}
                  maxLength={120}
                  autoFocus
                  placeholder="Father name..."
                  aria-label="Edit father name"
                  className="w-full h-7 rounded px-2 text-sm text-slate-800 bg-white ring-2 ring-primary/40 focus:outline-none"
                />
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => canEdit && startEdit(client, 'fatherName')}
                    disabled={!canEdit}
                    title={client.fatherName || (canEdit ? 'Click to add' : '')}
                    className={`min-w-0 flex-1 text-left truncate ${
                      canEdit ? 'cursor-text hover:text-primary' : 'cursor-default'
                    } ${
                      client.fatherName
                        ? 'text-slate-600'
                        : canEdit
                          ? 'text-slate-400 italic text-xs'
                          : 'text-slate-400'
                    }`}
                  >
                    {client.fatherName || (canEdit ? 'Add...' : '—')}
                  </button>
                  {renderSavedBadge(`${client.id}:fatherName`)}
                  {renderClearButton(client, 'fatherName', 'Father Name')}
                </>
              )}
            </div>
          </td>
        );

      case 'clientType':
        return (
          <td key={colKey} className="px-4 py-1.5 align-middle">
            <div className="group/cell flex items-center justify-between gap-1 min-w-0 h-8">
              {isEditing(client.id, 'clientType') ? (
                customTypeMode ? (
                  <input
                    type="text"
                    value={draftValue}
                    onChange={(e) => setDraftValue(e.target.value)}
                    onBlur={() => handleInputBlur(client, 'clientType')}
                    onKeyDown={(e) => handleInputKeyDown(e, client, 'clientType')}
                    maxLength={80}
                    autoFocus
                    placeholder="Custom type..."
                    aria-label="Edit custom client type"
                    className="w-full h-7 rounded px-2 text-xs text-slate-900 bg-white ring-2 ring-primary/40 focus:outline-none"
                  />
                ) : (
                  <select
                    value={availableTypes.includes(draftValue) ? draftValue : ''}
                    onChange={(e) => {
                      const val = e.target.value;
                      if (val === '__OTHER__') {
                        setCustomTypeMode(true);
                        setDraftValue('');
                        return;
                      }
                      void commitEdit(client, 'clientType', val);
                    }}
                    onBlur={() => cancelEdit()}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        e.preventDefault();
                        cancelEdit();
                      }
                    }}
                    autoFocus
                    aria-label="Select client type"
                    className="w-full h-7 rounded px-1.5 text-xs text-slate-900 bg-white ring-2 ring-primary/40 focus:outline-none"
                  >
                    <option value="">— None —</option>
                    {availableTypes.map((t) => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))}
                    <option value="__OTHER__">Other (Custom)...</option>
                  </select>
                )
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => canEdit && startEdit(client, 'clientType')}
                    disabled={!canEdit}
                    title={client.clientType || (canEdit ? 'Click to add' : '')}
                    className={`min-w-0 flex-1 text-left truncate ${
                      canEdit ? 'cursor-pointer' : 'cursor-default'
                    }`}
                  >
                    {client.clientType ? (
                      <span className="inline-flex max-w-full items-center rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-medium text-slate-700 truncate">
                        <span className="truncate">{client.clientType}</span>
                      </span>
                    ) : (
                      <span
                        className={
                          canEdit
                            ? 'text-slate-400 italic text-xs hover:text-primary'
                            : 'text-slate-400'
                        }
                      >
                        {canEdit ? 'Add...' : '—'}
                      </span>
                    )}
                  </button>
                  {renderSavedBadge(`${client.id}:clientType`)}
                  {renderClearButton(client, 'clientType', 'Client Type')}
                </>
              )}
            </div>
          </td>
        );

      case 'mobile':
        return (
          <td key={colKey} className="px-4 py-1.5 align-middle">
            <div className="group/cell flex items-center justify-between gap-1 min-w-0 h-8">
              {isEditing(client.id, 'mobile') ? (
                <input
                  type="tel"
                  value={draftValue}
                  onChange={(e) => setDraftValue(e.target.value)}
                  onBlur={() => handleInputBlur(client, 'mobile')}
                  onKeyDown={(e) => handleInputKeyDown(e, client, 'mobile')}
                  maxLength={30}
                  autoFocus
                  placeholder="0300-1234567"
                  aria-label="Edit mobile number"
                  className="w-full h-7 rounded px-2 font-mono text-xs text-slate-900 bg-white ring-2 ring-primary/40 focus:outline-none"
                />
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => canEdit && startEdit(client, 'mobile')}
                    disabled={!canEdit}
                    title={client.mobile || (canEdit ? 'Click to add' : '')}
                    className={`min-w-0 flex-1 text-left truncate ${
                      canEdit ? 'cursor-text hover:text-primary' : 'cursor-default'
                    } ${
                      client.mobile
                        ? 'font-mono text-xs tabular-nums text-slate-700'
                        : canEdit
                          ? 'text-slate-400 italic text-xs'
                          : 'text-slate-400'
                    }`}
                  >
                    {client.mobile || (canEdit ? 'Add...' : '—')}
                  </button>
                  {renderSavedBadge(`${client.id}:mobile`)}
                  {renderClearButton(client, 'mobile', 'Mobile')}
                </>
              )}
            </div>
          </td>
        );

      case 'cnic':
        return (
          <td key={colKey} className="px-4 py-1.5 align-middle">
            <div className="group/cell flex items-center justify-between gap-1 min-w-0 h-8">
              {isEditing(client.id, 'cnic') ? (
                <input
                  type="text"
                  value={draftValue}
                  onChange={(e) => setDraftValue(formatCnicInput(e.target.value))}
                  onBlur={() => handleInputBlur(client, 'cnic')}
                  onKeyDown={(e) => handleInputKeyDown(e, client, 'cnic')}
                  maxLength={15}
                  autoFocus
                  placeholder="00000-0000000-0"
                  aria-label="Edit CNIC number"
                  className="w-full h-7 rounded px-2 font-mono text-xs tabular-nums text-slate-900 bg-white ring-2 ring-primary/40 focus:outline-none"
                />
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => canEdit && startEdit(client, 'cnic')}
                    disabled={!canEdit}
                    title={client.cnic || (canEdit ? 'Click to add' : '')}
                    className={`min-w-0 flex-1 text-left truncate ${
                      canEdit ? 'cursor-text hover:text-primary' : 'cursor-default'
                    } ${
                      client.cnic
                        ? 'font-mono text-xs tabular-nums text-slate-600'
                        : canEdit
                          ? 'text-slate-400 italic text-xs'
                          : 'text-slate-400'
                    }`}
                  >
                    {client.cnic || (canEdit ? 'Add...' : '—')}
                  </button>
                  {renderSavedBadge(`${client.id}:cnic`)}
                  {renderClearButton(client, 'cnic', 'CNIC')}
                </>
              )}
            </div>
          </td>
        );

      case 'status':
        return (
          <td key={colKey} className="px-4 py-1.5 align-middle">
            <div className="group/cell flex items-center justify-between gap-1 min-w-0 h-8">
              {isEditing(client.id, 'status') ? (
                <select
                  value={draftValue}
                  onChange={(e) => void commitEdit(client, 'status', e.target.value)}
                  onBlur={() => cancelEdit()}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.preventDefault();
                      cancelEdit();
                    }
                  }}
                  autoFocus
                  aria-label="Select client status"
                  className="w-full h-7 rounded px-1.5 text-xs text-slate-900 bg-white ring-2 ring-primary/40 focus:outline-none"
                >
                  <option value="">—</option>
                  {CLIENT_STATUS_OPTIONS.map((st) => (
                    <option key={st} value={st}>
                      {st}
                    </option>
                  ))}
                </select>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => canEdit && startEdit(client, 'status')}
                    disabled={!canEdit}
                    title={client.status || (canEdit ? 'Click to set status' : '')}
                    className={`min-w-0 flex-1 text-left truncate ${
                      canEdit ? 'cursor-pointer' : 'cursor-default'
                    }`}
                  >
                    {client.status ? (
                      <span
                        className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium ${getStatusBadgeClass(
                          client.status
                        )}`}
                      >
                        {client.status}
                      </span>
                    ) : (
                      <span
                        className={
                          canEdit
                            ? 'text-slate-400 italic text-xs hover:text-primary'
                            : 'text-slate-400'
                        }
                      >
                        {canEdit ? 'Add...' : '—'}
                      </span>
                    )}
                  </button>
                  {renderSavedBadge(`${client.id}:status`)}
                  {renderClearButton(client, 'status', 'Status')}
                </>
              )}
            </div>
          </td>
        );

      case 'logins': {
        const loginCount = typeof client.loginCount === 'number' ? client.loginCount : 0;
        const departments = Array.isArray(client.loginDepartments)
          ? client.loginDepartments.filter(Boolean)
          : [];
        const visibleDepts = departments.slice(0, 2);
        const remainingDepts = Math.max(0, departments.length - 2);

        return (
          <td key={colKey} className="px-4 py-1.5 align-middle">
            {loginCount > 0 ? (
              <button
                type="button"
                onClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  onOpenLoginsPopover(client, rect, false);
                }}
                title={`${loginCount} login${loginCount === 1 ? '' : 's'}: ${departments.join(', ')}`}
                className="w-full h-8 flex items-center justify-between gap-1.5 min-w-0 rounded-md px-1.5 -mx-1.5 hover:bg-slate-100/90 transition-colors cursor-pointer"
              >
                <span className="flex items-center gap-1 min-w-0 overflow-hidden">
                  {visibleDepts.map((dept) => (
                    <span
                      key={dept}
                      className="inline-block max-w-[68px] truncate rounded bg-blue-50 px-1.5 py-0.5 text-[11px] font-medium text-primary"
                    >
                      {dept}
                    </span>
                  ))}
                  {remainingDepts > 0 && (
                    <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-600">
                      +{remainingDepts}
                    </span>
                  )}
                </span>
                <span className="shrink-0 inline-flex items-center justify-center min-w-[20px] h-5 px-1.5 rounded-full bg-slate-100 text-slate-700 text-[11px] font-semibold tabular-nums">
                  {loginCount}
                </span>
              </button>
            ) : (
              <button
                type="button"
                onClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  onOpenLoginsPopover(client, rect, canAddLogins);
                }}
                title={canAddLogins ? 'Add portal login' : 'View logins'}
                className="w-full h-8 flex items-center gap-1.5 min-w-0 rounded-md px-1.5 -mx-1.5 hover:bg-red-50/70 transition-colors cursor-pointer"
              >
                <span className="inline-flex items-center gap-1 rounded bg-red-50 px-2 py-0.5 text-[11px] font-medium text-red-600 truncate">
                  <span className="truncate">No logins</span>
                  {canAddLogins && <Plus className="h-3 w-3 shrink-0" aria-hidden="true" />}
                </span>
              </button>
            )}
          </td>
        );
      }

      case 'addedDate':
        return (
          <td
            key={colKey}
            className="px-4 py-1.5 align-middle text-xs font-mono tabular-nums text-slate-500 whitespace-nowrap truncate"
          >
            {formatClientDate(client.createdAt)}
          </td>
        );
    }
  };

  // Fixed width for Actions column; CSS table-layout: fixed distributes remaining width evenly across visible data columns
  const actionsColWidth = canDelete ? 168 : 96;
  const tableMinWidth = Math.max(420, actionsColWidth + visibleColumns.length * 155);

  return (
    <div className="bg-white border border-slate-200 rounded-xl shadow-xs">
      {/* Toolbar: Search, Filters, Columns selector, Add Client */}
      <div className="p-4 sm:px-6 sm:py-4 border-b border-slate-100 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
        <div className="flex flex-col sm:flex-row sm:items-center gap-3 flex-1 flex-wrap">
          <div className="relative flex-1 min-w-[220px] max-w-md">
            <Search
              className="h-4 w-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
              aria-hidden="true"
            />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => onSearchChange(e.target.value)}
              placeholder="Search name, father name, mobile, CNIC, or NTN..."
              aria-label="Search clients"
              className="w-full rounded-lg border border-slate-200 bg-white pl-9 pr-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <select
              value={typeFilter}
              onChange={(e) => onTypeFilterChange(e.target.value)}
              aria-label="Filter by Client Type"
              className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-700 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
            >
              <option value="all">All Types</option>
              {availableTypes.map((type) => (
                <option key={type} value={type}>
                  {type}
                </option>
              ))}
            </select>

            <select
              value={statusFilter}
              onChange={(e) => onStatusFilterChange(e.target.value)}
              aria-label="Filter by Status"
              className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-700 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
            >
              <option value="all">All Statuses</option>
              {CLIENT_STATUS_OPTIONS.map((status) => (
                <option key={status} value={status}>
                  {status}
                </option>
              ))}
            </select>

            {canViewLogins && (
              <select
                value={missingFilter}
                onChange={(e) =>
                  onMissingFilterChange(e.target.value as MissingFilterValue)
                }
                aria-label="Filter by Missing Data"
                className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-700 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
              >
                <option value="all">Missing: None</option>
                <option value="logins">Missing: Logins</option>
              </select>
            )}

            {/* Columns visibility dropdown */}
            <div ref={columnsMenuRef} className="relative">
              <button
                type="button"
                onClick={() => setColumnsMenuOpen((prev) => !prev)}
                aria-expanded={columnsMenuOpen}
                aria-haspopup="menu"
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-medium text-primary hover:bg-slate-50 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-secondary cursor-pointer"
              >
                <Columns3 className="h-4 w-4" aria-hidden="true" />
                <span>Columns</span>
              </button>

              {columnsMenuOpen && (
                <div
                  role="menu"
                  aria-label="Toggle table columns"
                  className="absolute left-0 sm:right-0 sm:left-auto mt-1.5 w-60 rounded-xl border border-slate-200 bg-white shadow-lg z-30 py-1.5"
                >
                  <div className="px-3 py-1.5 border-b border-slate-100 flex items-center justify-between">
                    <span className="text-xs font-semibold text-slate-700">
                      Visible Columns
                    </span>
                    <span className="text-[11px] text-slate-400 tabular-nums">
                      {visibleColumns.length}/{availableColumns.length}
                    </span>
                  </div>

                  <div className="py-1 max-h-64 overflow-y-auto">
                    {availableColumns.map((col) => {
                      const isVisible = !hiddenSet.has(col.key);
                      const isLastVisible = isVisible && !canHideColumn;
                      return (
                        <label
                          key={col.key}
                          className={`flex items-center gap-2.5 px-3 py-1.5 text-sm transition-colors ${
                            isLastVisible
                              ? 'text-slate-400 cursor-not-allowed'
                              : 'text-slate-700 hover:bg-slate-50 cursor-pointer'
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={isVisible}
                            disabled={isLastVisible}
                            onChange={() => handleToggleColumn(col.key)}
                            className="h-4 w-4 rounded border-slate-300 text-primary accent-primary focus:ring-secondary disabled:opacity-50"
                          />
                          <span className="truncate">{col.label}</span>
                        </label>
                      );
                    })}
                  </div>

                  <div className="px-2 pt-1.5 pb-0.5 border-t border-slate-100 space-y-1">
                    <button
                      type="button"
                      onClick={handleResetColumns}
                      disabled={activeHiddenColumns.length === 0}
                      className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-primary hover:bg-slate-50 disabled:text-slate-400 disabled:hover:bg-transparent disabled:cursor-default transition-colors cursor-pointer"
                    >
                      <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Reset to default</span>
                    </button>

                    {isSuperAdmin && (
                      <button
                        type="button"
                        onClick={() => void onRecalculateLogins()}
                        disabled={recalculatingLogins}
                        className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg border-t border-slate-100 px-2.5 pt-2 pb-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 transition-colors cursor-pointer"
                      >
                        <RefreshCw
                          className={`h-3.5 w-3.5 ${
                            recalculatingLogins ? 'animate-spin' : ''
                          }`}
                          aria-hidden="true"
                        />
                        <span>
                          {recalculatingLogins
                            ? 'Recalculating...'
                            : 'Recalculate login counts'}
                        </span>
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>

            {activeHiddenColumns.length > 0 && (
              <span className="inline-flex items-center gap-1 text-xs text-slate-500 whitespace-nowrap">
                <span>
                  {activeHiddenColumns.length}{' '}
                  {activeHiddenColumns.length === 1 ? 'column' : 'columns'} hidden
                </span>
                <span aria-hidden="true">-</span>
                <button
                  type="button"
                  onClick={handleResetColumns}
                  className="font-medium text-primary hover:text-primary-hover hover:underline cursor-pointer"
                >
                  Show all
                </button>
              </span>
            )}
          </div>
        </div>

        {canAdd && (
          <button
            type="button"
            onClick={onAddClick}
            className="inline-flex items-center justify-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-white hover:bg-primary-hover transition-colors whitespace-nowrap shrink-0 shadow-xs focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary cursor-pointer"
          >
            <Plus className="h-4 w-4" aria-hidden="true" />
            <span>Add Client</span>
          </button>
        )}
      </div>

      {/* Table States */}
      {loading ? (
        <div className="p-6 space-y-3" aria-busy="true" aria-label="Loading clients">
          {[1, 2, 3, 4, 5].map((row) => (
            <div key={row} className="h-12 w-full rounded-lg bg-slate-100 animate-pulse" />
          ))}
        </div>
      ) : clients.length === 0 ? (
        <div className="px-6 py-14 text-center">
          <div className="mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-full bg-slate-100 text-slate-500">
            <Users className="h-5 w-5" aria-hidden="true" />
          </div>
          <p className="text-sm font-medium text-slate-900">
            {missingFilter === 'logins'
              ? 'No clients with missing logins found'
              : 'No clients added yet'}
          </p>
          <p className="mt-1 text-sm text-slate-500">
            {missingFilter === 'logins'
              ? 'All tracked clients have logins saved, or super admins can run Recalculate login counts from the Columns menu.'
              : 'Client profiles and identity records will appear here once added.'}
          </p>
          {missingFilter === 'logins' ? (
            <button
              type="button"
              onClick={() => onMissingFilterChange('all')}
              className="mt-4 inline-flex items-center rounded-lg border border-slate-200 bg-white px-3.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 transition-colors cursor-pointer"
            >
              Show All Clients
            </button>
          ) : (
            canAdd && (
              <button
                type="button"
                onClick={onAddClick}
                className="mt-4 inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-white hover:bg-primary-hover transition-colors shadow-xs cursor-pointer"
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
                <span>Add First Client</span>
              </button>
            )
          )}
        </div>
      ) : filteredClients.length === 0 ? (
        <div className="px-6 py-14 text-center space-y-2">
          <div className="mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-full bg-slate-100 text-slate-500">
            <Search className="h-5 w-5" aria-hidden="true" />
          </div>
          <p className="text-sm font-medium text-slate-900">No matching clients found</p>
          <p className="text-sm text-slate-500">
            Try clearing your search or adjusting the filters.
          </p>
          {hasActiveFilters && (
            <button
              type="button"
              onClick={() => {
                onSearchChange('');
                onTypeFilterChange('all');
                onStatusFilterChange('all');
                onMissingFilterChange('all');
              }}
              className="mt-2 inline-flex items-center rounded-lg border border-slate-200 bg-white px-3.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 transition-colors cursor-pointer"
            >
              Clear Filters
            </button>
          )}
        </div>
      ) : (
        <>
          <div
            className={`overflow-x-auto overflow-y-auto max-h-[640px] ${
              hasMore ? '' : 'rounded-b-xl'
            }`}
          >
            <table
              style={{ minWidth: `${tableMinWidth}px` }}
              className="w-full table-fixed text-left text-sm"
            >
              <thead className="sticky top-0 z-10 bg-table-head/95 backdrop-blur-xs border-b border-border">
                <tr className="text-xs font-medium text-slate-500">
                  {visibleColumns.map((col) => (
                    <th key={col.key} className="group/th px-4 py-3.5 whitespace-nowrap">
                      <div className="flex items-center justify-between gap-1.5 min-w-0">
                        <span className="truncate">{col.label}</span>
                        {canHideColumn && (
                          <button
                            type="button"
                            onClick={() => handleHideColumn(col.key)}
                            title={`Hide ${col.label} column`}
                            aria-label={`Hide ${col.label} column`}
                            className="opacity-100 sm:opacity-0 sm:group-hover/th:opacity-100 sm:focus-visible:opacity-100 shrink-0 rounded p-0.5 text-slate-400 hover:bg-slate-200/80 hover:text-slate-700 transition-opacity cursor-pointer"
                          >
                            <X className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                        )}
                      </div>
                    </th>
                  ))}
                  <th
                    style={{ width: `${actionsColWidth}px` }}
                    className="px-4 py-3.5 text-right whitespace-nowrap"
                  >
                    Actions
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredClients.map((client) => (
                  <tr key={client.id} className="h-12 hover:bg-slate-50/80 transition-colors">
                    {visibleColumns.map((col) => renderDataCell(client, col.key))}

                    {/* Actions cell */}
                    <td className="px-4 py-1.5 align-middle text-right whitespace-nowrap">
                      <div className="inline-flex items-center justify-end gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            if (editingCell) return;
                            onViewClick(client);
                          }}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 hover:text-slate-900 transition-colors cursor-pointer"
                        >
                          <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>View</span>
                        </button>

                        {canDelete && (
                          <button
                            type="button"
                            onClick={() => onDeleteClick(client)}
                            className="inline-flex items-center gap-1 rounded-lg border border-red-200 bg-white px-2.5 py-1 text-xs font-medium text-red-700 hover:bg-red-50 transition-colors cursor-pointer"
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Delete</span>
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {hasMore && (
            <div className="px-6 py-4 border-t border-slate-100 bg-slate-50/50 rounded-b-xl flex items-center justify-between gap-4">
              <span className="text-xs text-slate-500 tabular-nums">
                Showing {clients.length} loaded client{clients.length === 1 ? '' : 's'}
              </span>
              <button
                type="button"
                onClick={onLoadMore}
                disabled={loadingMore}
                className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-60 transition-colors cursor-pointer"
              >
                {loadingMore ? 'Loading...' : 'Load More (25)'}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
