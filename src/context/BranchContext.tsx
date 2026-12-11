import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import {
  BranchRecord,
  fetchBranchesForUser,
} from '../components/branches/branchTypes';
import { useAuth } from './AuthContext';

const SESSION_BRANCH_ID_KEY = 'gt_selected_branch_id';
const SESSION_BRANCH_UID_KEY = 'gt_selected_branch_uid';

function readStoredBranchSelection(expectedUid: string): string | null {
  try {
    const storedUid = sessionStorage.getItem(SESSION_BRANCH_UID_KEY);
    if (!storedUid || storedUid !== expectedUid) {
      sessionStorage.removeItem(SESSION_BRANCH_ID_KEY);
      sessionStorage.removeItem(SESSION_BRANCH_UID_KEY);
      return null;
    }
    const branchId = sessionStorage.getItem(SESSION_BRANCH_ID_KEY);
    return branchId ? branchId.trim() : null;
  } catch {
    return null;
  }
}

function writeStoredBranchSelection(uid: string, branchId: string): void {
  try {
    sessionStorage.setItem(SESSION_BRANCH_UID_KEY, uid);
    sessionStorage.setItem(SESSION_BRANCH_ID_KEY, branchId);
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

function clearStoredBranchSelection(): void {
  try {
    sessionStorage.removeItem(SESSION_BRANCH_ID_KEY);
    sessionStorage.removeItem(SESSION_BRANCH_UID_KEY);
  } catch {
    // Ignore storage unavailability
  }
}

interface BranchContextValue {
  currentBranch: BranchRecord | null;
  accessibleBranches: BranchRecord[];
  allBranches: BranchRecord[];
  loadingBranches: boolean;
  branchLoadError: string | null;
  selectBranch: (branch: BranchRecord) => void;
  clearBranch: () => void;
  refreshBranches: () => Promise<void>;
}

const BranchContext = createContext<BranchContextValue | undefined>(undefined);

export function BranchProvider({ children }: { children: React.ReactNode }) {
  const { user, profile, isSuperAdmin, loading: authLoading } = useAuth();
  const [allBranches, setAllBranches] = useState<BranchRecord[]>([]);
  const [currentBranchId, setCurrentBranchId] = useState<string | null>(null);
  const [loadingBranches, setLoadingBranches] = useState<boolean>(true);
  const [branchLoadError, setBranchLoadError] = useState<string | null>(null);

  const profileBranchesKey = useMemo(() => {
    const list = Array.isArray(profile?.branches) ? profile.branches : [];
    return list.join(',');
  }, [profile?.branches]);

  const loadBranches = useCallback(async () => {
    if (authLoading) return;

    if (!user || !profile || profile.isActive !== true) {
      clearStoredBranchSelection();
      setAllBranches([]);
      setCurrentBranchId(null);
      setBranchLoadError(null);
      setLoadingBranches(false);
      return;
    }

    setLoadingBranches(true);
    setBranchLoadError(null);

    try {
      const loaded = await fetchBranchesForUser({
        isSuperAdmin,
        branchIds: profile.branches,
      });
      const activeOnly = loaded.filter((b) => b.isActive === true);

      setAllBranches(loaded);

      // Preserve current in-tab selection if still active & accessible
      const storedBranchId = readStoredBranchSelection(user.uid);
      if (storedBranchId && activeOnly.some((b) => b.id === storedBranchId)) {
        setCurrentBranchId(storedBranchId);
      } else if (activeOnly.length === 1) {
        // Auto-enter directly when user has exactly one active branch
        const onlyBranch = activeOnly[0];
        writeStoredBranchSelection(user.uid, onlyBranch.id);
        setCurrentBranchId(onlyBranch.id);
      } else {
        clearStoredBranchSelection();
        setCurrentBranchId(null);
      }
    } catch (err) {
      console.error('Failed to load branches:', err);
      setBranchLoadError(
        'Could not load office branches right now. Please refresh and try again.'
      );
      setAllBranches([]);
      setCurrentBranchId(null);
    } finally {
      setLoadingBranches(false);
    }
  }, [authLoading, isSuperAdmin, profile, user, profileBranchesKey]);

  useEffect(() => {
    loadBranches();
  }, [loadBranches]);

  const accessibleBranches = useMemo(
    () => allBranches.filter((b) => b.isActive === true),
    [allBranches]
  );

  const currentBranch = useMemo(
    () => accessibleBranches.find((b) => b.id === currentBranchId) ?? null,
    [accessibleBranches, currentBranchId]
  );

  const selectBranch = useCallback(
    (branch: BranchRecord) => {
      if (!branch.isActive) return;
      if (user?.uid) {
        writeStoredBranchSelection(user.uid, branch.id);
      }
      setCurrentBranchId(branch.id);
    },
    [user?.uid]
  );

  const clearBranch = useCallback(() => {
    clearStoredBranchSelection();
    setCurrentBranchId(null);
  }, []);

  const value = useMemo<BranchContextValue>(
    () => ({
      currentBranch,
      accessibleBranches,
      allBranches,
      loadingBranches,
      branchLoadError,
      selectBranch,
      clearBranch,
      refreshBranches: loadBranches,
    }),
    [
      currentBranch,
      accessibleBranches,
      allBranches,
      loadingBranches,
      branchLoadError,
      selectBranch,
      clearBranch,
      loadBranches,
    ]
  );

  return <BranchContext.Provider value={value}>{children}</BranchContext.Provider>;
}

export function useBranch(): BranchContextValue {
  const ctx = useContext(BranchContext);
  if (!ctx) {
    throw new Error('useBranch must be used within a BranchProvider');
  }
  return ctx;
}
