import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  Pencil,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import { collection, onSnapshot, query, where } from 'firebase/firestore';
import { useBranch } from '../../context/BranchContext';
import { ClientRecord } from '../clients/clientTypes';
import { db, handleFirestoreError, OperationType } from '../../lib/firebase';
import { LoginFormModal } from './LoginFormModal';
import {
  commitPortalLoginMutation,
  logPortalLoginActivity,
  normalizeSafeUrl,
  PortalLoginRecord,
} from './loginTypes';

export interface PopoverAnchorRect {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

interface ClientLoginsPopoverProps {
  client: ClientRecord;
  anchorRect: PopoverAnchorRect | null;
  initialOpenAdd?: boolean;
  currentUserEmail: string;
  canAdd: boolean;
  canEdit: boolean;
  canDelete: boolean;
  canSyncClientSummary: boolean;
  onClose: () => void;
  onSuccess: (msg: string) => void;
  onError: (msg: string) => void;
}

const REVEAL_DURATION_SECONDS = 10;
const CLIPBOARD_CLEAR_MS = 30_000;

/**
 * Quick-view popover for a client's portal logins triggered from the Clients table.
 * Loads credentials only while open, masks secrets with a 10s timed Reveal,
 * supports 30s clipboard auto-clear, safe new-tab Open, and inline Add/Edit/Delete
 * modals while preserving the user's search text and scroll position.
 */
export function ClientLoginsPopover({
  client,
  anchorRect,
  initialOpenAdd = false,
  currentUserEmail,
  canAdd,
  canEdit,
  canDelete,
  canSyncClientSummary,
  onClose,
  onSuccess,
  onError,
}: ClientLoginsPopoverProps) {
  const { currentBranch } = useBranch();
  const branchId = client.branchId || currentBranch?.id || '';
  const [logins, setLogins] = useState<PortalLoginRecord[]>([]);
  const [loading, setLoading] = useState(true);

  const [revealedMap, setRevealedMap] = useState<Record<string, number>>({});
  const [showAddModal, setShowAddModal] = useState(initialOpenAdd && canAdd);
  const [editingLogin, setEditingLogin] = useState<PortalLoginRecord | null>(null);
  const [deletingLogin, setDeletingLogin] = useState<PortalLoginRecord | null>(null);
  const [deleting, setDeleting] = useState(false);

  const popoverRef = useRef<HTMLDivElement | null>(null);
  const clipboardTimerRef = useRef<number | null>(null);
  const [coords, setCoords] = useState<{ top: number; left: number; ready: boolean }>({
    top: 96,
    left: 24,
    ready: false,
  });

  const hasChildModalOpen = showAddModal || Boolean(editingLogin) || Boolean(deletingLogin);

  // Subscribe to this single client's logins ONLY while the popover is mounted
  useEffect(() => {
    setLoading(true);
    const loginsQuery = branchId
      ? query(collection(db, 'portalLogins'), where('branchId', '==', branchId))
      : query(collection(db, 'portalLogins'), where('clientId', '==', client.id));

    const unsubscribe = onSnapshot(
      loginsQuery,
      (snapshot) => {
        const items: PortalLoginRecord[] = snapshot.docs
          .map((docSnap) => ({
            id: docSnap.id,
            ...(docSnap.data() as Omit<PortalLoginRecord, 'id'>),
          }))
          .filter((item) => !branchId || item.clientId === client.id);

        items.sort((a, b) => {
          const aTime =
            a.createdAt && typeof a.createdAt.toDate === 'function'
              ? a.createdAt.toDate().getTime()
              : 0;
          const bTime =
            b.createdAt && typeof b.createdAt.toDate === 'function'
              ? b.createdAt.toDate().getTime()
              : 0;
          return bTime - aTime;
        });

        setLogins(items);
        setLoading(false);
      },
      (err) => {
        try {
          handleFirestoreError(err, OperationType.LIST, 'portalLogins');
        } catch {
          onError('Unable to load portal logins. Please check your permissions.');
          setLoading(false);
        }
      }
    );

    return () => unsubscribe();
  }, [client.id, branchId, onError]);

  // Compute viewport-clamped anchored position around the clicked table cell
  useLayoutEffect(() => {
    const updatePosition = () => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const popWidth = Math.min(460, vw - 24);
      const popHeight = popoverRef.current?.offsetHeight || 380;

      if (!anchorRect || vw < 640) {
        setCoords({
          top: Math.max(16, Math.round((vh - Math.min(popHeight, vh - 32)) / 2)),
          left: Math.max(12, Math.round((vw - popWidth) / 2)),
          ready: true,
        });
        return;
      }

      const spaceBelow = vh - anchorRect.bottom - 12;
      let top =
        spaceBelow >= Math.min(popHeight, 320)
          ? anchorRect.bottom + 8
          : Math.max(16, anchorRect.top - popHeight - 8);

      if (top + popHeight > vh - 12) {
        top = Math.max(16, vh - popHeight - 12);
      }

      let left = anchorRect.right - popWidth;
      if (left < 12) {
        left = Math.min(anchorRect.left, vw - popWidth - 12);
      }
      left = Math.max(12, Math.min(left, vw - popWidth - 12));

      setCoords({ top, left, ready: true });
    };

    updatePosition();
    window.addEventListener('resize', updatePosition);
    return () => window.removeEventListener('resize', updatePosition);
  }, [anchorRect, logins.length, loading]);

  // 1-second ticker for active 10-second credential reveal countdowns
  const hasActiveReveals = Object.values(revealedMap).some((sec) => sec > 0);
  useEffect(() => {
    if (!hasActiveReveals) return;
    const interval = window.setInterval(() => {
      setRevealedMap((prev) => {
        const next: Record<string, number> = {};
        let changed = false;
        for (const [id, sec] of Object.entries(prev)) {
          if (sec > 1) {
            next[id] = sec - 1;
            changed = true;
          } else if (sec === 1) {
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }, 1000);
    return () => window.clearInterval(interval);
  }, [hasActiveReveals]);

  useEffect(() => {
    return () => {
      if (clipboardTimerRef.current !== null) {
        window.clearTimeout(clipboardTimerRef.current);
      }
    };
  }, []);

  // Close popover on outside click or Escape (only when child modals are closed)
  useEffect(() => {
    if (hasChildModalOpen) return;

    const handleMouseDown = (event: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(event.target as Node)) {
        onClose();
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };

    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [hasChildModalOpen, onClose]);

  const scheduleClipboardClear = () => {
    if (clipboardTimerRef.current !== null) {
      window.clearTimeout(clipboardTimerRef.current);
    }
    clipboardTimerRef.current = window.setTimeout(() => {
      clipboardTimerRef.current = null;
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        navigator.clipboard.writeText('').catch(() => {
          // Browsers may disallow background clipboard write; ignore silently
        });
      }
    }, CLIPBOARD_CLEAR_MS);
  };

  const handleToggleReveal = async (login: PortalLoginRecord) => {
    const isCurrentlyRevealed = (revealedMap[login.id] || 0) > 0;
    if (isCurrentlyRevealed) {
      setRevealedMap((prev) => {
        const next = { ...prev };
        delete next[login.id];
        return next;
      });
      return;
    }

    setRevealedMap((prev) => ({
      ...prev,
      [login.id]: REVEAL_DURATION_SECONDS,
    }));

    try {
      await logPortalLoginActivity({
        userEmail: currentUserEmail,
        action: 'revealed_password',
        clientId: client.id,
        websiteName: login.departmentName,
        targetId: login.id,
        branchId,
        details: `Revealed credentials for "${login.departmentName}" (${client.name})`,
      });
    } catch {
      // Non-blocking
    }
  };

  const handleCopyId = async (login: PortalLoginRecord) => {
    if (!login.loginId) return;
    try {
      await navigator.clipboard.writeText(login.loginId);
      scheduleClipboardClear();
      onSuccess(`Login ID for ${login.departmentName} copied. Clipboard clears in 30s.`);
    } catch {
      onError('Unable to copy Login ID to clipboard.');
      return;
    }

    try {
      await logPortalLoginActivity({
        userEmail: currentUserEmail,
        action: 'copied_login_id',
        clientId: client.id,
        websiteName: login.departmentName,
        targetId: login.id,
        branchId,
        details: `Copied login ID for "${login.departmentName}" (${client.name})`,
      });
    } catch {
      // Non-blocking
    }
  };

  const handleCopyPassword = async (login: PortalLoginRecord) => {
    if (!login.password) return;
    try {
      await navigator.clipboard.writeText(login.password);
      scheduleClipboardClear();
      // Never include passwords in toasts
      onSuccess(`Password for ${login.departmentName} copied. Clipboard clears in 30s.`);
    } catch {
      onError('Unable to copy password to clipboard.');
      return;
    }

    try {
      await logPortalLoginActivity({
        userEmail: currentUserEmail,
        action: 'copied_password',
        clientId: client.id,
        websiteName: login.departmentName,
        targetId: login.id,
        branchId,
        details: `Copied password for "${login.departmentName}" (${client.name})`,
      });
    } catch {
      // Non-blocking
    }
  };

  const handleOpenLink = async (login: PortalLoginRecord, safeHref: string) => {
    window.open(safeHref, '_blank', 'noopener,noreferrer');

    try {
      await logPortalLoginActivity({
        userEmail: currentUserEmail,
        action: 'opened_portal_link',
        clientId: client.id,
        websiteName: login.departmentName,
        targetId: login.id,
        branchId,
        details: `Opened portal link "${login.departmentName}" for client "${client.name}"`,
      });
    } catch {
      // Non-blocking
    }
  };

  const handleConfirmDelete = async () => {
    if (!deletingLogin || !canDelete) return;
    setDeleting(true);
    const docPath = `portalLogins/${deletingLogin.id}`;

    try {
      try {
        await commitPortalLoginMutation({
          mode: 'delete',
          clientId: client.id,
          branchId: branchId || undefined,
          loginId: deletingLogin.id,
          canSyncClientSummary,
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.DELETE, docPath);
      }

      await logPortalLoginActivity({
        userEmail: currentUserEmail,
        action: 'deleted_portal_login',
        clientId: client.id,
        websiteName: deletingLogin.departmentName,
        targetId: deletingLogin.id,
        branchId,
        details: `Deleted portal login "${deletingLogin.departmentName}" for client "${client.name}"`,
      });

      onSuccess(`Portal login "${deletingLogin.departmentName}" deleted.`);
      setDeletingLogin(null);
    } catch (err) {
      console.error('Failed to delete portal login:', err instanceof Error ? err.message : 'Error');
      onError('Could not delete portal login due to a Firestore permission error.');
    } finally {
      setDeleting(false);
    }
  };

  return (
    <>
      <div
        ref={popoverRef}
        role="dialog"
        aria-label={`Portal logins for ${client.name}`}
        style={{
          top: `${coords.top}px`,
          left: `${coords.left}px`,
          opacity: coords.ready ? 1 : 0,
        }}
        className="fixed z-40 w-[calc(100vw-24px)] max-w-[460px] max-h-[82vh] flex flex-col rounded-xl border border-slate-200 bg-white shadow-2xl overflow-hidden transition-opacity duration-75"
      >
        {/* Header */}
        <div className="shrink-0 px-4 py-3 border-b border-slate-200 bg-slate-50/80 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-slate-900 truncate">
              {client.name} — Logins
            </h3>
            <p className="text-[11px] text-slate-500">
              {loading
                ? 'Loading credentials...'
                : `${logins.length} saved login${logins.length === 1 ? '' : 's'}`}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-200/70 hover:text-slate-700 cursor-pointer shrink-0"
            aria-label="Close logins popover"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {/* Scrollable Logins List */}
        <div className="flex-1 overflow-y-auto p-3 space-y-2.5">
          {loading ? (
            <div className="space-y-2.5 py-2" aria-busy="true">
              {[1, 2].map((i) => (
                <div key={i} className="h-24 rounded-lg bg-slate-100 animate-pulse" />
              ))}
            </div>
          ) : logins.length === 0 ? (
            <div className="py-8 px-4 text-center">
              <div className="mx-auto mb-2.5 flex h-10 w-10 items-center justify-center rounded-xl bg-red-50 text-red-500">
                <KeyRound className="h-5 w-5" aria-hidden="true" />
              </div>
              <p className="text-sm font-medium text-slate-900">No logins saved yet</p>
              <p className="mt-1 text-xs text-slate-500">
                Add portal credentials for this client without leaving the directory.
              </p>
            </div>
          ) : (
            logins.map((login) => {
              const countdown = revealedMap[login.id] || 0;
              const isRevealed = countdown > 0;
              const safeHref = normalizeSafeUrl(login.websiteUrl);
              const hasSecret = Boolean(login.password || login.pinCode);

              return (
                <div
                  key={login.id}
                  className="rounded-lg border border-slate-200 bg-slate-50/40 p-3 space-y-2.5"
                >
                  {/* Top row: Department & Open/Edit/Delete */}
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-slate-900 truncate">
                        {login.departmentName}
                      </div>
                      {safeHref && (
                        <div className="text-[11px] font-mono text-slate-500 truncate">
                          {safeHref}
                        </div>
                      )}
                    </div>

                    <div className="inline-flex items-center gap-1 shrink-0">
                      {safeHref && (
                        <button
                          type="button"
                          onClick={() => handleOpenLink(login, safeHref)}
                          title="Open portal in new tab"
                          className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-primary hover:bg-slate-50 cursor-pointer"
                        >
                          <ExternalLink className="h-3 w-3" aria-hidden="true" />
                          <span>Open</span>
                        </button>
                      )}
                      {canEdit && (
                        <button
                          type="button"
                          onClick={() => setEditingLogin(login)}
                          title="Edit login"
                          aria-label={`Edit ${login.departmentName}`}
                          className="rounded-md border border-slate-200 bg-white p-1 text-slate-600 hover:bg-slate-50 hover:text-primary cursor-pointer"
                        >
                          <Pencil className="h-3 w-3" aria-hidden="true" />
                        </button>
                      )}
                      {canDelete && (
                        <button
                          type="button"
                          onClick={() => setDeletingLogin(login)}
                          title="Delete login"
                          aria-label={`Delete ${login.departmentName}`}
                          className="rounded-md border border-red-200 bg-white p-1 text-red-600 hover:bg-red-50 cursor-pointer"
                        >
                          <Trash2 className="h-3 w-3" aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Credentials */}
                  <div className="grid grid-cols-1 gap-1.5 text-xs">
                    <div className="flex items-center justify-between gap-2 rounded bg-white border border-slate-200/80 px-2.5 py-1.5">
                      <span className="text-slate-500 shrink-0">ID:</span>
                      <span className="font-mono text-slate-900 truncate flex-1">
                        {login.loginId || '—'}
                      </span>
                      {login.loginId && (
                        <button
                          type="button"
                          onClick={() => handleCopyId(login)}
                          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-primary hover:bg-blue-50 shrink-0 cursor-pointer"
                        >
                          <Copy className="h-3 w-3" aria-hidden="true" />
                          <span>Copy ID</span>
                        </button>
                      )}
                    </div>

                    <div className="flex items-center justify-between gap-2 rounded bg-white border border-slate-200/80 px-2.5 py-1.5">
                      <span className="text-slate-500 shrink-0">Pass:</span>
                      <span className="font-mono text-slate-900 truncate flex-1">
                        {login.password
                          ? isRevealed
                            ? login.password
                            : '••••••••'
                          : '—'}
                      </span>
                      <div className="inline-flex items-center gap-1 shrink-0">
                        {hasSecret && (
                          <button
                            type="button"
                            onClick={() => handleToggleReveal(login)}
                            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-slate-100 cursor-pointer"
                          >
                            {isRevealed ? (
                              <>
                                <EyeOff className="h-3 w-3" aria-hidden="true" />
                                <span className="tabular-nums">Hide ({countdown}s)</span>
                              </>
                            ) : (
                              <>
                                <Eye className="h-3 w-3" aria-hidden="true" />
                                <span>Reveal</span>
                              </>
                            )}
                          </button>
                        )}
                        {login.password && (
                          <button
                            type="button"
                            onClick={() => handleCopyPassword(login)}
                            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-primary hover:bg-blue-50 cursor-pointer"
                          >
                            <Copy className="h-3 w-3" aria-hidden="true" />
                            <span>Copy Password</span>
                          </button>
                        )}
                      </div>
                    </div>

                    {login.pinCode && (
                      <div className="flex items-center justify-between gap-2 rounded bg-white border border-slate-200/80 px-2.5 py-1.5">
                        <span className="text-slate-500 shrink-0">PIN:</span>
                        <span className="font-mono text-slate-900 truncate flex-1">
                          {isRevealed ? login.pinCode : '••••••'}
                        </span>
                      </div>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Footer: Add login button */}
        {canAdd && (
          <div className="shrink-0 px-4 py-3 border-t border-slate-200 bg-slate-50/70 flex items-center justify-end">
            <button
              type="button"
              onClick={() => setShowAddModal(true)}
              className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg bg-primary px-3.5 py-2 text-xs font-medium text-white hover:bg-primary-hover transition-colors shadow-xs cursor-pointer"
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              <span>Add login</span>
            </button>
          </div>
        )}
      </div>

      {/* Add Login Modal */}
      {showAddModal && canAdd && (
        <LoginFormModal
          clientId={client.id}
          clientName={client.name}
          currentUserEmail={currentUserEmail}
          onClose={() => setShowAddModal(false)}
          onSuccess={onSuccess}
          onError={onError}
        />
      )}

      {/* Edit Login Modal */}
      {editingLogin && canEdit && (
        <LoginFormModal
          clientId={client.id}
          clientName={client.name}
          existingLogin={editingLogin}
          currentUserEmail={currentUserEmail}
          onClose={() => setEditingLogin(null)}
          onSuccess={onSuccess}
          onError={onError}
        />
      )}

      {/* Delete Confirmation Dialog */}
      {deletingLogin && canDelete && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-[1px] p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="popover-delete-login-title"
        >
          <div className="w-full max-w-md bg-white border border-slate-200 rounded-xl shadow-xl p-6 space-y-4">
            <h3
              id="popover-delete-login-title"
              className="text-base font-semibold text-slate-900"
            >
              Delete login for &ldquo;{deletingLogin.departmentName}&rdquo;?
            </h3>
            <p className="text-sm text-slate-600 leading-relaxed">
              This permanently removes this portal credential from {client.name}&apos;s profile.
            </p>
            <div className="pt-2 flex items-center justify-end gap-3">
              <button
                type="button"
                onClick={() => setDeletingLogin(null)}
                disabled={deleting}
                className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmDelete}
                disabled={deleting}
                className="rounded-lg border border-red-300 bg-white px-4 py-2 text-sm font-medium text-red-700 hover:bg-red-50 disabled:opacity-60 transition-colors cursor-pointer"
              >
                {deleting ? 'Deleting...' : 'Delete Login'}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
