import { FormEvent, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  ArrowLeft,
  Building2,
  Check,
  Loader2,
  LogOut,
  MapPin,
  MoreVertical,
  Pencil,
  Plus,
  Power,
  Sparkles,
  X,
} from 'lucide-react';
import {
  BranchRecord,
  createBranch,
  createStartingBranches,
  renameBranch,
  toggleBranchActive,
} from '../components/branches/branchTypes';
import { BrandLogo } from '../components/BrandLogo';
import { useAuth } from '../context/AuthContext';
import { useBranch } from '../context/BranchContext';

const AVATAR_TONES = [
  'bg-blue-50 text-primary border-blue-200',
  'bg-sky-50 text-sky-700 border-sky-200',
  'bg-amber-50 text-amber-700 border-amber-200',
  'bg-indigo-50 text-indigo-700 border-indigo-200',
  'bg-emerald-50 text-emerald-700 border-emerald-200',
];

function getBranchInitials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return 'BR';
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return `${words[0][0]}${words[1][0]}`.toUpperCase();
}

export function BranchesPage() {
  const navigate = useNavigate();
  const { profile, isSuperAdmin, signOut } = useAuth();
  const {
    currentBranch,
    accessibleBranches,
    allBranches,
    loadingBranches,
    branchLoadError,
    selectBranch,
    refreshBranches,
  } = useBranch();

  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [seeding, setSeeding] = useState(false);

  // Add branch modal
  const [addModalOpen, setAddModalOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [newCity, setNewCity] = useState('');
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);

  // Rename branch modal
  const [renameTarget, setRenameTarget] = useState<BranchRecord | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [renaming, setRenaming] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);

  // Toggle active status loading
  const [togglingId, setTogglingId] = useState<string | null>(null);

  // Toast feedback
  const [toast, setToast] = useState<{ type: 'success' | 'error'; message: string } | null>(
    null
  );
  const menuContainerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 4000);
    return () => window.clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    if (!openMenuId) return;
    const handleOutside = (e: MouseEvent) => {
      if (
        menuContainerRef.current &&
        !menuContainerRef.current.contains(e.target as Node)
      ) {
        setOpenMenuId(null);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpenMenuId(null);
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleEsc);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleEsc);
    };
  }, [openMenuId]);

  const displayedBranches = isSuperAdmin ? allBranches : accessibleBranches;

  const handleSelectBranch = (branch: BranchRecord) => {
    if (!branch.isActive) return;
    selectBranch(branch);
    navigate('/dashboard');
  };

  const handleCreateStartingBranches = async () => {
    if (!isSuperAdmin || !profile?.email) return;
    setSeeding(true);
    try {
      await createStartingBranches(profile.email);
      await refreshBranches();
      setToast({
        type: 'success',
        message: 'Topi Branch and Swabi Branch created successfully.',
      });
    } catch (err) {
      setToast({
        type: 'error',
        message:
          err instanceof Error
            ? err.message
            : 'Could not create starting branches. Please try again.',
      });
    } finally {
      setSeeding(false);
    }
  };

  const handleAddSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!isSuperAdmin || !profile?.email) return;

    const trimmed = newName.trim();
    if (!trimmed) {
      setAddError('Branch name is required.');
      return;
    }

    setAdding(true);
    setAddError(null);
    try {
      const created = await createBranch({
        name: trimmed,
        city: newCity.trim(),
        existingBranches: allBranches,
        createdBy: profile.email,
      });
      await refreshBranches();
      setAddModalOpen(false);
      setNewName('');
      setNewCity('');
      setToast({
        type: 'success',
        message: `Branch "${created.name}" created.`,
      });
    } catch (err) {
      setAddError(err instanceof Error ? err.message : 'Failed to create branch.');
    } finally {
      setAdding(false);
    }
  };

  const handleOpenRename = (branch: BranchRecord) => {
    setOpenMenuId(null);
    setRenameTarget(branch);
    setRenameValue(branch.name);
    setRenameError(null);
  };

  const handleRenameSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!isSuperAdmin || !profile?.email || !renameTarget) return;

    const trimmed = renameValue.trim();
    if (!trimmed) {
      setRenameError('Branch name is required.');
      return;
    }

    setRenaming(true);
    setRenameError(null);
    try {
      await renameBranch({
        branchId: renameTarget.id,
        oldName: renameTarget.name,
        newName: trimmed,
        existingBranches: allBranches,
        updatedBy: profile.email,
      });
      await refreshBranches();
      setToast({
        type: 'success',
        message: `Branch renamed to "${trimmed}".`,
      });
      setRenameTarget(null);
    } catch (err) {
      setRenameError(err instanceof Error ? err.message : 'Failed to rename branch.');
    } finally {
      setRenaming(false);
    }
  };

  const handleToggleActive = async (branch: BranchRecord) => {
    if (!isSuperAdmin || !profile?.email) return;
    setOpenMenuId(null);
    setTogglingId(branch.id);
    try {
      const nextActive = !branch.isActive;
      await toggleBranchActive({
        branchId: branch.id,
        branchName: branch.name,
        nextActive,
        updatedBy: profile.email,
      });
      await refreshBranches();
      setToast({
        type: 'success',
        message: `Branch "${branch.name}" ${nextActive ? 'enabled' : 'disabled'}.`,
      });
    } catch (err) {
      setToast({
        type: 'error',
        message:
          err instanceof Error ? err.message : 'Could not update branch status.',
      });
    } finally {
      setTogglingId(null);
    }
  };

  return (
    <div className="min-h-screen bg-page flex flex-col">
      {/* Top Bar */}
      <header className="h-16 bg-white/95 backdrop-blur-xs border-b border-slate-200 px-4 sm:px-8 flex items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <BrandLogo variant="dark" size="md" showLabel />
        </div>

        <div className="flex items-center gap-3">
          {currentBranch && (
            <button
              type="button"
              onClick={() => navigate('/dashboard')}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50 transition-colors cursor-pointer"
            >
              <ArrowLeft className="h-4 w-4 text-slate-500" />
              <span className="hidden sm:inline">Back to {currentBranch.name}</span>
              <span className="sm:hidden">Back</span>
            </button>
          )}

          <div className="hidden md:block text-right">
            <p className="text-sm font-medium text-slate-800 leading-tight">
              {profile?.fullName || profile?.email}
            </p>
            <p className="text-xs text-slate-500 leading-tight">{profile?.email}</p>
          </div>

          <button
            type="button"
            onClick={signOut}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50 transition-colors cursor-pointer"
          >
            <LogOut className="h-4 w-4 text-slate-500" />
            <span>Sign Out</span>
          </button>
        </div>
      </header>

      {/* Main Centered Chooser */}
      <main className="flex-1 flex items-center justify-center px-4 sm:px-6 py-10">
        <div className="w-full max-w-4xl">
          <div className="text-center mb-8">
            <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight text-ink">
              Choose your branch
            </h1>
            <p className="mt-2 text-sm text-muted">
              Select an office branch to view its clients, documents, ledger, and portal logins.
            </p>
          </div>

          {toast && (
            <div
              role="status"
              className={`mb-6 mx-auto max-w-md flex items-center justify-between gap-3 rounded-xl border px-4 py-3 text-sm shadow-xs ${
                toast.type === 'success'
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                  : 'bg-red-50 border-red-200 text-red-800'
              }`}
            >
              <span>{toast.message}</span>
              <button
                type="button"
                onClick={() => setToast(null)}
                className="p-0.5 rounded hover:bg-black/5 cursor-pointer"
                aria-label="Dismiss"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          )}

          {branchLoadError && (
            <div className="mb-6 mx-auto max-w-lg rounded-xl border border-red-200 bg-red-50 px-5 py-4 text-center text-sm text-red-800">
              <p>{branchLoadError}</p>
              <button
                type="button"
                onClick={refreshBranches}
                className="mt-3 inline-flex items-center rounded-lg bg-white border border-red-200 px-3.5 py-1.5 text-xs font-medium text-red-800 hover:bg-red-100 cursor-pointer"
              >
                Retry
              </button>
            </div>
          )}

          {loadingBranches ? (
            <div className="flex flex-col items-center justify-center py-16">
              <Loader2 className="h-7 w-7 animate-spin text-primary" />
              <p className="mt-3 text-sm text-muted">Loading branches...</p>
            </div>
          ) : (
            <>
              {/* One-Time Setup for Super Admin when 0 branches exist */}
              {isSuperAdmin && allBranches.length === 0 && (
                <div className="mb-8 mx-auto max-w-lg rounded-2xl border border-blue-200 bg-white p-6 sm:p-8 text-center shadow-xs">
                  <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-blue-50 text-primary">
                    <Sparkles className="h-6 w-6" />
                  </div>
                  <h2 className="mt-4 text-lg font-semibold text-ink">
                    Set up your starting branches
                  </h2>
                  <p className="mt-1.5 text-sm text-muted">
                    No branches exist yet. Create the two starting office branches in one click or add a custom branch below.
                  </p>
                  <button
                    type="button"
                    disabled={seeding}
                    onClick={handleCreateStartingBranches}
                    className="mt-5 inline-flex items-center justify-center gap-2 rounded-lg bg-primary px-5 py-2.5 text-sm font-medium text-white hover:bg-primary-hover disabled:opacity-60 transition-colors shadow-xs cursor-pointer"
                  >
                    {seeding ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" />
                        <span>Creating branches...</span>
                      </>
                    ) : (
                      <>
                        <Building2 className="h-4 w-4" />
                        <span>Create Topi Branch &amp; Swabi Branch</span>
                      </>
                    )}
                  </button>
                </div>
              )}

              {/* Branch Cards Grid */}
              <div
                ref={menuContainerRef}
                className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5 justify-items-center"
              >
                {displayedBranches.map((branch, idx) => {
                  const tone = AVATAR_TONES[idx % AVATAR_TONES.length];
                  const isSelected = currentBranch?.id === branch.id;
                  const isDisabled = !branch.isActive;
                  const isToggling = togglingId === branch.id;

                  return (
                    <div
                      key={branch.id}
                      onClick={() => !isDisabled && handleSelectBranch(branch)}
                      onKeyDown={(e) => {
                        if (!isDisabled && (e.key === 'Enter' || e.key === ' ')) {
                          e.preventDefault();
                          handleSelectBranch(branch);
                        }
                      }}
                      role={isDisabled ? undefined : 'button'}
                      tabIndex={isDisabled ? -1 : 0}
                      aria-disabled={isDisabled}
                      className={`relative w-full max-w-[280px] rounded-2xl border bg-white p-6 text-center transition-all ${
                        isDisabled
                          ? 'border-slate-200 opacity-65 cursor-not-allowed'
                          : isSelected
                          ? 'border-primary ring-2 ring-primary/15 shadow-sm hover:shadow-md cursor-pointer'
                          : 'border-slate-200 shadow-xs hover:border-primary/50 hover:shadow-md cursor-pointer'
                      }`}
                    >
                      {/* Top-left Active/Disabled Status */}
                      <div className="absolute top-3.5 left-3.5 flex items-center gap-1.5">
                        {isDisabled ? (
                          <span className="inline-flex items-center rounded-md bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600">
                            Disabled
                          </span>
                        ) : (
                          isSelected && (
                            <span className="inline-flex items-center gap-1 rounded-md bg-blue-50 px-2 py-0.5 text-[11px] font-medium text-primary">
                              <Check className="h-3 w-3" />
                              Current
                            </span>
                          )
                        )}
                      </div>

                      {/* Top-right Super Admin Menu */}
                      {isSuperAdmin && (
                        <div
                          className="absolute top-3 right-3"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            disabled={isToggling}
                            onClick={() =>
                              setOpenMenuId((prev) =>
                                prev === branch.id ? null : branch.id
                              )
                            }
                            aria-label={`Manage ${branch.name}`}
                            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 transition-colors cursor-pointer"
                          >
                            {isToggling ? (
                              <Loader2 className="h-4 w-4 animate-spin" />
                            ) : (
                              <MoreVertical className="h-4 w-4" />
                            )}
                          </button>

                          {openMenuId === branch.id && (
                            <div className="absolute right-0 mt-1 w-40 rounded-xl border border-slate-200 bg-white py-1 shadow-lg z-20 text-left">
                              <button
                                type="button"
                                onClick={() => handleOpenRename(branch)}
                                className="w-full flex items-center gap-2 px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
                              >
                                <Pencil className="h-3.5 w-3.5 text-slate-500" />
                                <span>Rename</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => handleToggleActive(branch)}
                                className={`w-full flex items-center gap-2 px-3 py-2 text-xs font-medium hover:bg-slate-50 cursor-pointer ${
                                  branch.isActive ? 'text-amber-700' : 'text-emerald-700'
                                }`}
                              >
                                <Power className="h-3.5 w-3.5" />
                                <span>{branch.isActive ? 'Disable' : 'Enable'}</span>
                              </button>
                            </div>
                          )}
                        </div>
                      )}

                      {/* Avatar Circle */}
                      <div
                        className={`mx-auto mt-2 flex h-16 w-16 items-center justify-center rounded-full border text-lg font-semibold ${
                          isDisabled
                            ? 'bg-slate-100 text-slate-400 border-slate-200'
                            : tone
                        }`}
                      >
                        {getBranchInitials(branch.name)}
                      </div>

                      <h2 className="mt-4 text-base font-semibold text-ink truncate">
                        {branch.name}
                      </h2>

                      {branch.city ? (
                        <p className="mt-1 inline-flex items-center justify-center gap-1 text-xs text-muted">
                          <MapPin className="h-3.5 w-3.5 text-slate-400" />
                          <span>{branch.city}</span>
                        </p>
                      ) : (
                        <p className="mt-1 text-xs text-slate-400">Office Branch</p>
                      )}
                    </div>
                  );
                })}

                {/* Add Branch Card (Super Admin Only) */}
                {isSuperAdmin && (
                  <button
                    type="button"
                    onClick={() => {
                      setAddError(null);
                      setNewName('');
                      setNewCity('');
                      setAddModalOpen(true);
                    }}
                    className="w-full max-w-[280px] min-h-[188px] rounded-2xl border-2 border-dashed border-slate-300 bg-white/70 p-6 flex flex-col items-center justify-center text-center hover:border-primary/60 hover:bg-white transition-all cursor-pointer group"
                  >
                    <div className="flex h-16 w-16 items-center justify-center rounded-full border border-slate-200 bg-slate-50 text-slate-500 group-hover:bg-primary/10 group-hover:text-primary group-hover:border-primary/30 transition-colors">
                      <Plus className="h-7 w-7" />
                    </div>
                    <span className="mt-4 text-sm font-semibold text-slate-700 group-hover:text-primary">
                      + Add branch
                    </span>
                    <span className="mt-1 text-xs text-muted">
                      Create a new office branch
                    </span>
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      </main>

      {/* Add Branch Modal */}
      {addModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50 backdrop-blur-[1px]">
          <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white shadow-xl">
            <div className="flex items-center justify-between border-b border-slate-100 px-6 py-4">
              <h2 className="text-base font-semibold text-ink">Add New Branch</h2>
              <button
                type="button"
                onClick={() => setAddModalOpen(false)}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600 cursor-pointer"
                aria-label="Close"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <form onSubmit={handleAddSubmit} className="p-6 space-y-4">
              {addError && (
                <div className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-800">
                  {addError}
                </div>
              )}

              <div>
                <label
                  htmlFor="add-branch-name"
                  className="block text-xs font-medium text-slate-700 mb-1.5"
                >
                  Branch Name <span className="text-danger">*</span>
                </label>
                <input
                  id="add-branch-name"
                  type="text"
                  required
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="e.g. Mardan Branch"
                  className="w-full rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-sm text-ink focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/15"
                />
              </div>

              <div>
                <label
                  htmlFor="add-branch-city"
                  className="block text-xs font-medium text-slate-700 mb-1.5"
                >
                  City <span className="text-slate-400">(optional)</span>
                </label>
                <input
                  id="add-branch-city"
                  type="text"
                  value={newCity}
                  onChange={(e) => setNewCity(e.target.value)}
                  placeholder="e.g. Mardan"
                  className="w-full rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-sm text-ink focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/15"
                />
              </div>

              <div className="flex items-center justify-end gap-2.5 pt-2">
                <button
                  type="button"
                  onClick={() => setAddModalOpen(false)}
                  className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={adding}
                  className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-white hover:bg-primary-hover disabled:opacity-60 cursor-pointer"
                >
                  {adding && <Loader2 className="h-4 w-4 animate-spin" />}
                  <span>Create Branch</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Rename Branch Modal */}
      {renameTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50 backdrop-blur-[1px]">
          <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white shadow-xl">
            <div className="flex items-center justify-between border-b border-slate-100 px-6 py-4">
              <h2 className="text-base font-semibold text-ink">Rename Branch</h2>
              <button
                type="button"
                onClick={() => setRenameTarget(null)}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600 cursor-pointer"
                aria-label="Close"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <form onSubmit={handleRenameSubmit} className="p-6 space-y-4">
              {renameError && (
                <div className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-800">
                  {renameError}
                </div>
              )}

              <div>
                <label
                  htmlFor="rename-branch-input"
                  className="block text-xs font-medium text-slate-700 mb-1.5"
                >
                  Display Name <span className="text-danger">*</span>
                </label>
                <input
                  id="rename-branch-input"
                  type="text"
                  required
                  value={renameValue}
                  onChange={(e) => setRenameValue(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-sm text-ink focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/15"
                />
                <p className="mt-1.5 text-xs text-muted">
                  Drive folder stays <span className="font-medium">{renameTarget.driveFolderName}</span> so existing document links stay intact.
                </p>
              </div>

              <div className="flex items-center justify-end gap-2.5 pt-2">
                <button
                  type="button"
                  onClick={() => setRenameTarget(null)}
                  className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={renaming}
                  className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-white hover:bg-primary-hover disabled:opacity-60 cursor-pointer"
                >
                  {renaming && <Loader2 className="h-4 w-4 animate-spin" />}
                  <span>Save Name</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
