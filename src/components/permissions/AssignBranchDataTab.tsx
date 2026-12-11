import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Database,
  FolderInput,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
} from 'lucide-react';
import {
  collection,
  DocumentReference,
  getDocs,
  serverTimestamp,
  updateDoc,
  writeBatch,
} from 'firebase/firestore';
import { useAuth } from '../../context/AuthContext';
import { db } from '../../lib/firebase';
import { BranchRecord } from '../branches/branchTypes';
import { moveClientDriveFolderApi } from '../clients/familyUtils';
import { logPermissionActivity } from './activityLogger';

const MAX_WRITE_BATCH_SIZE = 400;
const DRIVE_TRANSIENT_RETRIES = 2;

const TARGET_COLLECTIONS = [
  { key: 'clients', label: 'Clients' },
  { key: 'cases', label: 'Service Cases' },
  { key: 'businessDetails', label: 'Business Details' },
  { key: 'ledger', label: 'Ledger Entries' },
  { key: 'documents', label: 'Documents' },
  { key: 'portalLogins', label: 'Portal Logins' },
  { key: 'familyGroups', label: 'Family Groups' },
] as const;

type TargetCollectionKey = (typeof TARGET_COLLECTIONS)[number]['key'];

interface CollectionCountRow {
  key: TargetCollectionKey;
  label: string;
  total: number;
  unassigned: number;
  assigned: number;
}

interface DataAssignmentSummary {
  branchId: string;
  branchName: string;
  totalUpdated: number;
  totalSkippedAssigned: number;
  totalFailed: number;
  perCollection: Array<{
    key: TargetCollectionKey;
    label: string;
    updated: number;
    skipped: number;
    failed: number;
  }>;
  errorMessages: string[];
}

interface DriveMigrationCandidate {
  clientId: string;
  clientName: string;
  familyId: string;
  familyName: string;
  clientBranchId: string;
}

interface DriveFailedItem {
  candidate: DriveMigrationCandidate;
  moveFamilyFolder: boolean;
  error: string;
}

interface DriveMigrationSummary {
  branchId: string;
  branchName: string;
  totalChecked: number;
  movedCount: number;
  alreadyInTargetCount: number;
  noFolderCount: number;
  failedItems: DriveFailedItem[];
}

interface AssignBranchDataTabProps {
  branches: BranchRecord[];
  currentBranchId?: string;
  currentUserEmail: string;
  onSuccess: (message: string) => void;
  onError: (message: string) => void;
}

function hasAssignedBranchId(data: Record<string, unknown> | undefined): boolean {
  if (!data) return false;
  return typeof data.branchId === 'string' && data.branchId.trim().length > 0;
}

function getTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

/**
 * Super-admin-only migration tool for assigning legacy records lacking `branchId`
 * across all office collections in <=400 writeBatch chunks (never overwriting
 * existing `branchId` values) and optionally moving legacy root Drive folders.
 */
export function AssignBranchDataTab({
  branches,
  currentBranchId,
  currentUserEmail,
  onSuccess,
  onError,
}: AssignBranchDataTabProps) {
  const { isSuperAdmin } = useAuth();
  const activeBranches = useMemo(
    () => branches.filter((b) => b.isActive),
    [branches]
  );

  const [selectedBranchId, setSelectedBranchId] = useState<string>(() => {
    if (currentBranchId && branches.some((b) => b.id === currentBranchId && b.isActive)) {
      return currentBranchId;
    }
    return branches.find((b) => b.isActive)?.id || '';
  });

  useEffect(() => {
    if (
      selectedBranchId &&
      activeBranches.some((b) => b.id === selectedBranchId)
    ) {
      return;
    }
    const fallback =
      (currentBranchId &&
        activeBranches.find((b) => b.id === currentBranchId)?.id) ||
      activeBranches[0]?.id ||
      '';
    setSelectedBranchId(fallback);
  }, [activeBranches, currentBranchId, selectedBranchId]);

  const selectedBranch = useMemo(
    () => activeBranches.find((b) => b.id === selectedBranchId) || null,
    [activeBranches, selectedBranchId]
  );

  // Scan state
  const [scanning, setScanning] = useState(true);
  const [scanError, setScanError] = useState<string | null>(null);
  const [counts, setCounts] = useState<CollectionCountRow[]>([]);
  const [driveCandidates, setDriveCandidates] = useState<DriveMigrationCandidate[]>([]);

  // Firestore batch run state
  const [dataRunning, setDataRunning] = useState(false);
  const [dataPaused, setDataPaused] = useState(false);
  const [dataProgress, setDataProgress] = useState({
    processed: 0,
    total: 0,
    currentLabel: '',
  });
  const [dataSummary, setDataSummary] = useState<DataAssignmentSummary | null>(null);

  const dataPausedRef = useRef(false);
  const dataPauseResolveRef = useRef<(() => void) | null>(null);

  // Drive move run state
  const [driveRunning, setDriveRunning] = useState(false);
  const [drivePaused, setDrivePaused] = useState(false);
  const [driveProgress, setDriveProgress] = useState({
    processed: 0,
    total: 0,
    currentClient: '',
  });
  const [driveSummary, setDriveSummary] = useState<DriveMigrationSummary | null>(null);

  const drivePausedRef = useRef(false);
  const drivePauseResolveRef = useRef<(() => void) | null>(null);

  const waitIfDataPaused = useCallback(async () => {
    while (dataPausedRef.current) {
      await new Promise<void>((resolve) => {
        dataPauseResolveRef.current = resolve;
      });
    }
  }, []);

  const waitIfDrivePaused = useCallback(async () => {
    while (drivePausedRef.current) {
      await new Promise<void>((resolve) => {
        drivePauseResolveRef.current = resolve;
      });
    }
  }, []);

  const handleToggleDataPause = () => {
    if (dataPausedRef.current) {
      dataPausedRef.current = false;
      setDataPaused(false);
      dataPauseResolveRef.current?.();
      dataPauseResolveRef.current = null;
    } else {
      dataPausedRef.current = true;
      setDataPaused(true);
    }
  };

  const handleToggleDrivePause = () => {
    if (drivePausedRef.current) {
      drivePausedRef.current = false;
      setDrivePaused(false);
      drivePauseResolveRef.current?.();
      drivePauseResolveRef.current = null;
    } else {
      drivePausedRef.current = true;
      setDrivePaused(true);
    }
  };

  /**
   * Scans all 7 collections to count documents missing `branchId`, and indexes
   * Drive-backed clients for the optional folder move step.
   */
  const scanCollections = useCallback(async () => {
    if (!isSuperAdmin) return;
    setScanning(true);
    setScanError(null);

    try {
      const snapshots = await Promise.all(
        TARGET_COLLECTIONS.map((col) => getDocs(collection(db, col.key)))
      );

      const nextCounts: CollectionCountRow[] = [];
      const clientById = new Map<
        string,
        { name: string; branchId: string; familyId: string }
      >();
      const familyById = new Map<string, { familyName: string; branchId: string }>();
      const driveClientDocInfo = new Map<
        string,
        { clientName: string; docBranchId: string }
      >();

      snapshots.forEach((snap, idx) => {
        const col = TARGET_COLLECTIONS[idx];
        let unassigned = 0;

        for (const docSnap of snap.docs) {
          const raw = docSnap.data() as Record<string, unknown>;
          const branchId = getTrimmedString(raw.branchId);
          if (!branchId) {
            unassigned += 1;
          }

          if (col.key === 'clients') {
            clientById.set(docSnap.id, {
              name: getTrimmedString(raw.name) || 'Client',
              branchId,
              familyId: getTrimmedString(raw.familyId),
            });
          } else if (col.key === 'familyGroups') {
            familyById.set(docSnap.id, {
              familyName: getTrimmedString(raw.familyName),
              branchId,
            });
          } else if (col.key === 'documents') {
            if (
              getTrimmedString(raw.storageType) === 'drive' ||
              Boolean(getTrimmedString(raw.driveFileId))
            ) {
              const clientId = getTrimmedString(raw.clientId);
              if (clientId && !driveClientDocInfo.has(clientId)) {
                driveClientDocInfo.set(clientId, {
                  clientName: getTrimmedString(raw.clientName),
                  docBranchId: branchId,
                });
              }
            }
          }
        }

        nextCounts.push({
          key: col.key,
          label: col.label,
          total: snap.size,
          unassigned,
          assigned: snap.size - unassigned,
        });
      });

      const candidates: DriveMigrationCandidate[] = [];
      for (const [clientId, docInfo] of driveClientDocInfo.entries()) {
        const clientMeta = clientById.get(clientId);
        const familyId = clientMeta?.familyId || '';
        const familyMeta = familyId ? familyById.get(familyId) : undefined;
        candidates.push({
          clientId,
          clientName: clientMeta?.name || docInfo.clientName || 'Client',
          familyId,
          familyName: familyMeta?.familyName || '',
          clientBranchId: clientMeta?.branchId || docInfo.docBranchId || '',
        });
      }
      candidates.sort((a, b) => a.clientName.localeCompare(b.clientName));

      setCounts(nextCounts);
      setDriveCandidates(candidates);
    } catch (err) {
      console.error('Failed to scan collections for branch assignment:', err);
      setScanError(
        err instanceof Error
          ? err.message
          : 'Could not scan collections. Check your super admin permissions.'
      );
    } finally {
      setScanning(false);
    }
  }, [isSuperAdmin]);

  useEffect(() => {
    scanCollections();
  }, [scanCollections]);

  const totalUnassigned = useMemo(
    () => counts.reduce((sum, item) => sum + item.unassigned, 0),
    [counts]
  );

  // Eligible Drive clients: those with no branchId OR already belonging to selectedBranchId
  const eligibleDriveCandidates = useMemo(() => {
    if (!selectedBranch) return [];
    return driveCandidates.filter(
      (c) => !c.clientBranchId || c.clientBranchId === selectedBranch.id
    );
  }, [driveCandidates, selectedBranch]);

  const handleAssignUnassignedData = async () => {
    if (!isSuperAdmin || !selectedBranch || dataRunning || driveRunning) return;

    setDataRunning(true);
    dataPausedRef.current = false;
    setDataPaused(false);
    setDataSummary(null);

    const updaterEmail = currentUserEmail.toLowerCase();
    const errorMessages: string[] = [];
    const perCollectionMap = new Map<
      TargetCollectionKey,
      { updated: number; skipped: number; failed: number }
    >();
    const pendingByCollection: Array<{
      key: TargetCollectionKey;
      label: string;
      refs: DocumentReference[];
    }> = [];

    let grandTotalToProcess = 0;
    let totalSkippedAssigned = 0;

    try {
      setDataProgress({
        processed: 0,
        total: 0,
        currentLabel: 'Scanning unassigned records...',
      });

      for (const col of TARGET_COLLECTIONS) {
        const snap = await getDocs(collection(db, col.key));
        const refs: DocumentReference[] = [];
        let skipped = 0;

        for (const docSnap of snap.docs) {
          const data = docSnap.data() as Record<string, unknown>;
          // Never overwrite an existing branchId
          if (hasAssignedBranchId(data)) {
            skipped += 1;
          } else {
            refs.push(docSnap.ref);
          }
        }

        perCollectionMap.set(col.key, { updated: 0, skipped, failed: 0 });
        totalSkippedAssigned += skipped;
        grandTotalToProcess += refs.length;
        if (refs.length > 0) {
          pendingByCollection.push({ key: col.key, label: col.label, refs });
        }
      }

      if (grandTotalToProcess === 0) {
        setDataProgress({ processed: 0, total: 0, currentLabel: '' });
        onSuccess('All records already have a branch assigned.');
        await scanCollections();
        return;
      }

      setDataProgress({
        processed: 0,
        total: grandTotalToProcess,
        currentLabel: 'Starting batch updates...',
      });

      let processedSoFar = 0;
      let totalUpdated = 0;
      let totalFailed = 0;

      for (const group of pendingByCollection) {
        const stats = perCollectionMap.get(group.key)!;

        for (let i = 0; i < group.refs.length; i += MAX_WRITE_BATCH_SIZE) {
          await waitIfDataPaused();

          const chunk = group.refs.slice(i, i + MAX_WRITE_BATCH_SIZE);
          const batchNum = Math.floor(i / MAX_WRITE_BATCH_SIZE) + 1;
          const totalBatches = Math.ceil(group.refs.length / MAX_WRITE_BATCH_SIZE);

          setDataProgress({
            processed: processedSoFar,
            total: grandTotalToProcess,
            currentLabel: `${group.label} (batch ${batchNum}/${totalBatches})`,
          });

          const batch = writeBatch(db);
          for (const ref of chunk) {
            batch.update(ref, {
              branchId: selectedBranch.id,
              updatedAt: serverTimestamp(),
              updatedBy: updaterEmail,
            });
          }

          try {
            await batch.commit();
            stats.updated += chunk.length;
            totalUpdated += chunk.length;
          } catch (batchErr) {
            // Fall back to individual updates for this chunk so 1 invalid record
            // does not block the other records in the batch.
            for (const ref of chunk) {
              await waitIfDataPaused();
              try {
                await updateDoc(ref, {
                  branchId: selectedBranch.id,
                  updatedAt: serverTimestamp(),
                  updatedBy: updaterEmail,
                });
                stats.updated += 1;
                totalUpdated += 1;
              } catch (singleErr) {
                stats.failed += 1;
                totalFailed += 1;
                if (errorMessages.length < 15) {
                  const msg =
                    singleErr instanceof Error
                      ? singleErr.message
                      : batchErr instanceof Error
                        ? batchErr.message
                        : 'Write failed';
                  errorMessages.push(`${group.key}/${ref.id}: ${msg}`);
                }
              }
            }
          }

          processedSoFar += chunk.length;
          setDataProgress({
            processed: processedSoFar,
            total: grandTotalToProcess,
            currentLabel: `${group.label} (${Math.min(
              i + chunk.length,
              group.refs.length
            )}/${group.refs.length})`,
          });
        }
      }

      const perCollectionSummary = TARGET_COLLECTIONS.map((col) => {
        const stats = perCollectionMap.get(col.key) || {
          updated: 0,
          skipped: 0,
          failed: 0,
        };
        return {
          key: col.key,
          label: col.label,
          ...stats,
        };
      });

      const summary: DataAssignmentSummary = {
        branchId: selectedBranch.id,
        branchName: selectedBranch.name,
        totalUpdated,
        totalSkippedAssigned,
        totalFailed,
        perCollection: perCollectionSummary,
        errorMessages,
      };
      setDataSummary(summary);

      // Write strictly one activityLog entry for the entire run
      const nonZeroParts = perCollectionSummary
        .filter((p) => p.updated > 0)
        .map((p) => `${p.label}: ${p.updated}`)
        .join(', ');

      await logPermissionActivity({
        userEmail: updaterEmail,
        action: 'assigned_branch_data',
        targetId: selectedBranch.id,
        branchId: selectedBranch.id,
        details: `Assigned ${totalUpdated} unassigned record(s) to "${selectedBranch.name}"${
          nonZeroParts ? ` (${nonZeroParts})` : ''
        }${totalFailed > 0 ? ` — ${totalFailed} failed` : ''}`,
      });

      if (totalFailed > 0) {
        onError(
          `Assigned ${totalUpdated} records to ${selectedBranch.name}, with ${totalFailed} failure(s). See summary below.`
        );
      } else {
        onSuccess(
          `Assigned ${totalUpdated} unassigned record(s) to ${selectedBranch.name}.`
        );
      }

      await scanCollections();
    } catch (err) {
      console.error('Branch data assignment failed:', err);
      onError(
        err instanceof Error
          ? err.message
          : 'Failed to assign existing data to branch.'
      );
    } finally {
      dataPausedRef.current = false;
      setDataPaused(false);
      dataPauseResolveRef.current?.();
      dataPauseResolveRef.current = null;
      setDataRunning(false);
    }
  };

  const runDriveMigrationList = async (
    items: Array<{ candidate: DriveMigrationCandidate; moveFamilyFolder: boolean }>,
    branch: BranchRecord
  ) => {
    if (!isSuperAdmin || items.length === 0 || driveRunning || dataRunning) return;

    setDriveRunning(true);
    drivePausedRef.current = false;
    setDrivePaused(false);

    let movedCount = 0;
    let alreadyInTargetCount = 0;
    let noFolderCount = 0;
    const failedItems: DriveFailedItem[] = [];

    setDriveProgress({
      processed: 0,
      total: items.length,
      currentClient: '',
    });

    try {
      for (let i = 0; i < items.length; i += 1) {
        await waitIfDrivePaused();

        const { candidate, moveFamilyFolder } = items[i];
        setDriveProgress({
          processed: i,
          total: items.length,
          currentClient: candidate.clientName,
        });

        let lastError: Error | null = null;
        let result: Awaited<ReturnType<typeof moveClientDriveFolderApi>> | null = null;

        for (let attempt = 0; attempt <= DRIVE_TRANSIENT_RETRIES; attempt += 1) {
          await waitIfDrivePaused();
          try {
            result = await moveClientDriveFolderApi({
              clientId: candidate.clientId,
              clientName: candidate.clientName,
              familyId: candidate.familyId,
              familyName: candidate.familyName,
              toBranchId: branch.id,
              moveFamilyFolder,
            });
            lastError = null;
            break;
          } catch (err) {
            lastError =
              err instanceof Error ? err : new Error('Drive folder move failed.');
            if (attempt < DRIVE_TRANSIENT_RETRIES) {
              await sleep(600 * (attempt + 1));
            }
          }
        }

        if (lastError || !result) {
          failedItems.push({
            candidate,
            moveFamilyFolder,
            error: lastError?.message || 'Unknown error',
          });
        } else if (result.moved || result.familyFolderMoved) {
          movedCount += 1;
        } else if (result.reason === 'already_in_target') {
          alreadyInTargetCount += 1;
        } else {
          noFolderCount += 1;
        }

        setDriveProgress({
          processed: i + 1,
          total: items.length,
          currentClient: candidate.clientName,
        });
      }

      setDriveSummary({
        branchId: branch.id,
        branchName: branch.name,
        totalChecked: items.length,
        movedCount,
        alreadyInTargetCount,
        noFolderCount,
        failedItems,
      });

      // Write one activityLog entry per Drive migration run
      await logPermissionActivity({
        userEmail: currentUserEmail.toLowerCase(),
        action: 'assigned_branch_data',
        targetId: branch.id,
        branchId: branch.id,
        details: `Drive folder migration to "${branch.name}": ${movedCount} moved, ${alreadyInTargetCount} already in branch, ${noFolderCount} no folder, ${failedItems.length} failed (checked ${items.length} client(s))`,
      });

      if (failedItems.length > 0) {
        onError(
          `Drive folder migration finished with ${failedItems.length} failure(s). You can retry failed items below.`
        );
      } else {
        onSuccess(
          `Drive folder migration complete: ${movedCount} moved, ${alreadyInTargetCount} already in ${branch.name}.`
        );
      }
    } catch (err) {
      console.error('Drive migration error:', err);
      onError(
        err instanceof Error ? err.message : 'Drive folder migration failed.'
      );
    } finally {
      drivePausedRef.current = false;
      setDrivePaused(false);
      drivePauseResolveRef.current?.();
      drivePauseResolveRef.current = null;
      setDriveRunning(false);
    }
  };

  const handleMoveDriveFolders = async () => {
    if (!selectedBranch || eligibleDriveCandidates.length === 0) return;

    const seenFamilies = new Set<string>();
    const queue = eligibleDriveCandidates.map((candidate) => {
      let shouldMoveFamily = false;
      if (candidate.familyId && candidate.familyName && !seenFamilies.has(candidate.familyId)) {
        seenFamilies.add(candidate.familyId);
        shouldMoveFamily = true;
      }
      return { candidate, moveFamilyFolder: shouldMoveFamily };
    });

    await runDriveMigrationList(queue, selectedBranch);
  };

  const handleRetryFailedDriveMoves = async () => {
    if (!driveSummary || driveSummary.failedItems.length === 0) return;
    const branch =
      activeBranches.find((b) => b.id === driveSummary.branchId) || selectedBranch;
    if (!branch) return;

    await runDriveMigrationList(
      driveSummary.failedItems.map((item) => ({
        candidate: item.candidate,
        moveFamilyFolder: item.moveFamilyFolder,
      })),
      branch
    );
  };

  if (!isSuperAdmin) {
    return null;
  }

  const dataPct =
    dataProgress.total > 0
      ? Math.round((dataProgress.processed / dataProgress.total) * 100)
      : 0;
  const drivePct =
    driveProgress.total > 0
      ? Math.round((driveProgress.processed / driveProgress.total) * 100)
      : 0;

  return (
    <div className="space-y-6">
      {/* Unassigned Data Overview */}
      <div className="bg-white border border-slate-200 rounded-xl shadow-xs overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-blue-50 text-primary">
              <Database className="h-4.5 w-4.5" aria-hidden="true" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-slate-900">
                Assign Existing Data to a Branch
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Inspect records missing a <span className="font-mono">branchId</span> across all office collections and assign them in safe batches of up to {MAX_WRITE_BATCH_SIZE}. Existing branch assignments are never overwritten.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={scanCollections}
            disabled={scanning || dataRunning || driveRunning}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 transition-colors disabled:opacity-50 self-start sm:self-auto cursor-pointer"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${scanning ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            <span>Refresh Counts</span>
          </button>
        </div>

        {scanError && (
          <div className="m-6 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
            {scanError}
          </div>
        )}

        {scanning ? (
          <div className="p-6 space-y-2.5" aria-busy="true">
            {[1, 2, 3, 4].map((row) => (
              <div key={row} className="h-10 rounded-lg bg-slate-100 animate-pulse" />
            ))}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="bg-table-head border-b border-slate-200 text-xs font-medium text-slate-500">
                <tr>
                  <th className="px-6 py-2.5">Collection</th>
                  <th className="px-6 py-2.5 text-right">Total Records</th>
                  <th className="px-6 py-2.5 text-right">Unassigned (No Branch)</th>
                  <th className="px-6 py-2.5 text-right">Already Assigned</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {counts.map((row) => (
                  <tr key={row.key} className="hover:bg-slate-50/70">
                    <td className="px-6 py-3 font-medium text-slate-900">
                      <span>{row.label}</span>
                      <span className="ml-2 font-mono text-xs text-slate-400">
                        {row.key}
                      </span>
                    </td>
                    <td className="px-6 py-3 text-right font-mono tabular-nums text-slate-600">
                      {row.total.toLocaleString()}
                    </td>
                    <td className="px-6 py-3 text-right">
                      <span
                        className={`inline-flex items-center rounded-md px-2 py-0.5 text-xs font-mono font-medium tabular-nums ${
                          row.unassigned > 0
                            ? 'bg-amber-50 text-amber-800'
                            : 'bg-emerald-50 text-emerald-700'
                        }`}
                      >
                        {row.unassigned.toLocaleString()}
                      </span>
                    </td>
                    <td className="px-6 py-3 text-right font-mono tabular-nums text-slate-600">
                      {row.assigned.toLocaleString()}
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot className="bg-slate-50/70 border-t border-slate-200 text-xs font-semibold text-slate-700">
                <tr>
                  <td className="px-6 py-3">Total Across All 7 Collections</td>
                  <td className="px-6 py-3 text-right font-mono tabular-nums">
                    {counts.reduce((s, r) => s + r.total, 0).toLocaleString()}
                  </td>
                  <td className="px-6 py-3 text-right font-mono tabular-nums text-amber-800">
                    {totalUnassigned.toLocaleString()}
                  </td>
                  <td className="px-6 py-3 text-right font-mono tabular-nums">
                    {counts.reduce((s, r) => s + r.assigned, 0).toLocaleString()}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}

        {/* Branch Selection & Run Controls */}
        <div className="p-6 border-t border-slate-200 bg-slate-50/50 space-y-4">
          {activeBranches.length === 0 ? (
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
              No active branches exist yet. Create branches on the Branches page before assigning data.
            </div>
          ) : (
            <div className="flex flex-col sm:flex-row sm:items-end gap-4">
              <div className="flex-1 max-w-sm">
                <label
                  htmlFor="assign-data-branch-select"
                  className="block text-xs font-medium text-slate-700 mb-1.5"
                >
                  Target Branch
                </label>
                <select
                  id="assign-data-branch-select"
                  value={selectedBranchId}
                  disabled={dataRunning || driveRunning}
                  onChange={(e) => setSelectedBranchId(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20 disabled:opacity-60"
                >
                  {activeBranches.map((branch) => (
                    <option key={branch.id} value={branch.id}>
                      {branch.name}
                      {branch.city ? ` (${branch.city})` : ''}
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={handleAssignUnassignedData}
                  disabled={
                    scanning ||
                    dataRunning ||
                    driveRunning ||
                    !selectedBranch ||
                    totalUnassigned === 0
                  }
                  className="inline-flex items-center justify-center gap-2 rounded-lg bg-primary px-4 py-2.5 text-sm font-medium text-white hover:bg-primary-hover transition-colors disabled:opacity-50 cursor-pointer"
                >
                  {dataRunning ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                      <span>Assigning Data...</span>
                    </>
                  ) : (
                    <span>Assign all unassigned data to this branch</span>
                  )}
                </button>

                {dataRunning && (
                  <button
                    type="button"
                    onClick={handleToggleDataPause}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2.5 text-sm font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
                  >
                    {dataPaused ? (
                      <>
                        <Play className="h-4 w-4 text-emerald-600" aria-hidden="true" />
                        <span>Resume</span>
                      </>
                    ) : (
                      <>
                        <Pause className="h-4 w-4 text-amber-600" aria-hidden="true" />
                        <span>Pause</span>
                      </>
                    )}
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Firestore Batch Progress Bar */}
          {dataRunning && (
            <div className="rounded-xl border border-blue-200 bg-white p-4 space-y-2">
              <div className="flex items-center justify-between text-xs font-medium text-slate-700">
                <span>
                  {dataPaused
                    ? `Paused — ${dataProgress.currentLabel}`
                    : dataProgress.currentLabel || 'Processing...'}
                </span>
                <span className="font-mono tabular-nums">
                  {dataProgress.processed.toLocaleString()} /{' '}
                  {dataProgress.total.toLocaleString()} ({dataPct}%)
                </span>
              </div>
              <div className="h-2.5 w-full overflow-hidden rounded-full bg-slate-100">
                <div
                  className={`h-full transition-all duration-200 ${
                    dataPaused ? 'bg-amber-500' : 'bg-primary'
                  }`}
                  style={{ width: `${dataPct}%` }}
                />
              </div>
            </div>
          )}

          {/* Final Data Assignment Summary */}
          {dataSummary && !dataRunning && (
            <div
              className={`rounded-xl border p-4 space-y-3 ${
                dataSummary.totalFailed > 0
                  ? 'border-amber-200 bg-amber-50/60'
                  : 'border-emerald-200 bg-emerald-50/60'
              }`}
            >
              <div className="flex items-start gap-2.5">
                {dataSummary.totalFailed > 0 ? (
                  <AlertCircle
                    className="h-5 w-5 text-amber-600 shrink-0 mt-0.5"
                    aria-hidden="true"
                  />
                ) : (
                  <CheckCircle2
                    className="h-5 w-5 text-emerald-600 shrink-0 mt-0.5"
                    aria-hidden="true"
                  />
                )}
                <div className="text-sm text-slate-900">
                  <p className="font-semibold">
                    Batch Assignment Summary — {dataSummary.branchName}
                  </p>
                  <p className="text-xs text-slate-600 mt-0.5">
                    Updated <span className="font-semibold">{dataSummary.totalUpdated}</span>{' '}
                    unassigned record(s), skipped{' '}
                    <span className="font-semibold">{dataSummary.totalSkippedAssigned}</span>{' '}
                    already-assigned record(s),{' '}
                    <span className="font-semibold">{dataSummary.totalFailed}</span> failed. One activity log entry was recorded.
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
                {dataSummary.perCollection.map((item) => (
                  <div
                    key={item.key}
                    className="rounded-lg border border-slate-200 bg-white px-3 py-2"
                  >
                    <p className="font-medium text-slate-700 truncate">{item.label}</p>
                    <p className="mt-0.5 font-mono text-slate-600">
                      +{item.updated} updated
                      {item.failed > 0 ? `, ${item.failed} failed` : ''}
                    </p>
                  </div>
                ))}
              </div>

              {dataSummary.errorMessages.length > 0 && (
                <div className="rounded-lg border border-red-200 bg-white p-3 text-xs text-red-700 space-y-1">
                  <p className="font-semibold">Sample errors:</p>
                  {dataSummary.errorMessages.map((msg, i) => (
                    <p key={i} className="font-mono break-all">
                      {msg}
                    </p>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Optional Step: Move Old Google Drive Folders */}
      <div className="bg-white border border-slate-200 rounded-xl shadow-xs overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200 flex items-start gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-slate-700">
            <FolderInput className="h-4.5 w-4.5" aria-hidden="true" />
          </div>
          <div>
            <h2 className="text-sm font-semibold text-slate-900">
              Optional: Move Old Google Drive Folders into Branch Folder
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Moves existing client folders (and shared family folders) placed directly under{' '}
              <span className="font-medium text-slate-700">Global Ties Files</span> into{' '}
              <span className="font-medium text-slate-700">
                Global Ties Files / {selectedBranch?.driveFolderName || '<Selected Branch>'}
              </span>{' '}
              without copying or deleting files. Clients assigned to a different branch are skipped.
            </p>
          </div>
        </div>

        <div className="p-6 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
            <div className="text-sm text-slate-700">
              {scanning ? (
                <span className="text-slate-500">Checking clients with Drive documents...</span>
              ) : !selectedBranch ? (
                <span className="text-amber-700">Select an active target branch above first.</span>
              ) : (
                <>
                  <span className="font-semibold text-slate-900">
                    {eligibleDriveCandidates.length}
                  </span>{' '}
                  client{eligibleDriveCandidates.length === 1 ? '' : 's'} with Google Drive documents eligible for{' '}
                  <span className="font-medium text-slate-900">{selectedBranch.name}</span>.
                </>
              )}
            </div>

            <div className="flex items-center gap-3 shrink-0">
              <button
                type="button"
                onClick={handleMoveDriveFolders}
                disabled={
                  scanning ||
                  dataRunning ||
                  driveRunning ||
                  !selectedBranch ||
                  eligibleDriveCandidates.length === 0
                }
                className="inline-flex items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-800 hover:bg-slate-50 transition-colors disabled:opacity-50 cursor-pointer"
              >
                {driveRunning ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                    <span>Moving Drive Folders...</span>
                  </>
                ) : (
                  <>
                    <FolderInput className="h-4 w-4" aria-hidden="true" />
                    <span>Move old Drive folders into this branch folder</span>
                  </>
                )}
              </button>

              {driveRunning && (
                <button
                  type="button"
                  onClick={handleToggleDrivePause}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
                >
                  {drivePaused ? (
                    <>
                      <Play className="h-4 w-4 text-emerald-600" aria-hidden="true" />
                      <span>Resume</span>
                    </>
                  ) : (
                    <>
                      <Pause className="h-4 w-4 text-amber-600" aria-hidden="true" />
                      <span>Pause</span>
                    </>
                  )}
                </button>
              )}
            </div>
          </div>

          {driveRunning && (
            <div className="rounded-xl border border-blue-200 bg-slate-50/50 p-4 space-y-2">
              <div className="flex items-center justify-between text-xs font-medium text-slate-700">
                <span className="truncate">
                  {drivePaused
                    ? `Paused — ${driveProgress.currentClient}`
                    : driveProgress.currentClient
                      ? `Checking ${driveProgress.currentClient}...`
                      : 'Preparing Drive folder move...'}
                </span>
                <span className="font-mono tabular-nums shrink-0 ml-3">
                  {driveProgress.processed} / {driveProgress.total} ({drivePct}%)
                </span>
              </div>
              <div className="h-2.5 w-full overflow-hidden rounded-full bg-slate-200">
                <div
                  className={`h-full transition-all duration-200 ${
                    drivePaused ? 'bg-amber-500' : 'bg-primary'
                  }`}
                  style={{ width: `${drivePct}%` }}
                />
              </div>
            </div>
          )}

          {driveSummary && !driveRunning && (
            <div
              className={`rounded-xl border p-4 space-y-3 ${
                driveSummary.failedItems.length > 0
                  ? 'border-amber-200 bg-amber-50/60'
                  : 'border-emerald-200 bg-emerald-50/60'
              }`}
            >
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                <div className="flex items-start gap-2.5">
                  {driveSummary.failedItems.length > 0 ? (
                    <AlertCircle
                      className="h-5 w-5 text-amber-600 shrink-0 mt-0.5"
                      aria-hidden="true"
                    />
                  ) : (
                    <CheckCircle2
                      className="h-5 w-5 text-emerald-600 shrink-0 mt-0.5"
                      aria-hidden="true"
                    />
                  )}
                  <div className="text-sm text-slate-900">
                    <p className="font-semibold">
                      Drive Migration Summary — {driveSummary.branchName}
                    </p>
                    <p className="text-xs text-slate-600 mt-0.5">
                      Checked {driveSummary.totalChecked} client(s):{' '}
                      <span className="font-semibold">{driveSummary.movedCount}</span> moved,{' '}
                      <span className="font-semibold">{driveSummary.alreadyInTargetCount}</span>{' '}
                      already in branch folder,{' '}
                      <span className="font-semibold">{driveSummary.noFolderCount}</span> no folder found,{' '}
                      <span className="font-semibold">{driveSummary.failedItems.length}</span> failed.
                    </p>
                  </div>
                </div>

                {driveSummary.failedItems.length > 0 && (
                  <button
                    type="button"
                    onClick={handleRetryFailedDriveMoves}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-amber-700 transition-colors shrink-0 cursor-pointer"
                  >
                    <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Retry Failed ({driveSummary.failedItems.length})</span>
                  </button>
                )}
              </div>

              {driveSummary.failedItems.length > 0 && (
                <div className="rounded-lg border border-red-200 bg-white divide-y divide-slate-100 text-xs">
                  {driveSummary.failedItems.map((item) => (
                    <div
                      key={item.candidate.clientId}
                      className="px-3 py-2 flex items-center justify-between gap-3"
                    >
                      <span className="font-medium text-slate-800">
                        {item.candidate.clientName}
                      </span>
                      <span className="text-red-700 font-mono truncate">
                        {item.error}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
