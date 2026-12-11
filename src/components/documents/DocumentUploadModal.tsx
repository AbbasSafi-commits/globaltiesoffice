import { useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  FileText,
  Image as ImageIcon,
  Loader2,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { addDoc, collection, serverTimestamp } from 'firebase/firestore';
import { ClientRecord } from '../clients/clientTypes';
import { useBranch } from '../../context/BranchContext';
import { db } from '../../lib/firebase';
import {
  deleteDriveDocumentViaApi,
  DOCUMENT_CATEGORIES,
  extractFirebaseErrorCode,
  formatFileSize,
  getFriendlyDocumentError,
  logDocumentActivity,
  MAX_DOCUMENT_SIZE_BYTES,
  prepareDocumentBlob,
  uploadFileToDriveApi,
  validateDocumentFile,
} from './documentTypes';

interface QueuedFile {
  localId: string;
  file: File;
  normalizedType: string;
  categoryOverride?: string;
  cnicSlot?: 'front' | 'back';
  progress: number;
  status: 'ready' | 'uploading' | 'saving' | 'done' | 'error';
  error?: string;
}

interface DocumentUploadModalProps {
  /** Fixed client when opened inside Client Profile; optional when opened from main /documents page. */
  clientId?: string;
  clientName?: string;
  familyId?: string;
  familyName?: string;
  /** Optional map of familyId -> familyName when uploading from the main Documents page. */
  familyNamesMap?: Record<string, string>;
  /** Optional list of clients when uploading from the main Documents page. */
  clientsList?: ClientRecord[];
  currentUserEmail: string;
  onClose: () => void;
  onSuccess: (msg: string) => void;
  onError: (msg: string) => void;
}

/**
 * Multi-file document upload modal enforcing JPG/PNG/PDF and 4 MB limits,
 * compressing images via canvas, uploading to Google Drive via /api/drive-upload
 * with XHR progress, and saving metadata in Firestore.
 */
export function DocumentUploadModal({
  clientId: fixedClientId,
  clientName: fixedClientName,
  familyId: fixedFamilyId,
  familyName: fixedFamilyName,
  familyNamesMap,
  clientsList,
  currentUserEmail,
  onClose,
  onSuccess,
  onError,
}: DocumentUploadModalProps) {
  const { currentBranch } = useBranch();
  const branchId = currentBranch?.id || '';

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const cnicFrontInputRef = useRef<HTMLInputElement | null>(null);
  const cnicBackInputRef = useRef<HTMLInputElement | null>(null);

  const [selectedClientId, setSelectedClientId] = useState(fixedClientId || '');
  const [selectedCategory, setSelectedCategory] = useState<string>('CNIC - Front');
  const [customCategory, setCustomCategory] = useState('');
  const [note, setNote] = useState('');
  const [queue, setQueue] = useState<QueuedFile[]>([]);
  const [dragActive, setDragActive] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);

  const selectedClientRecord = !fixedClientId
    ? clientsList?.find((c) => c.id === selectedClientId) || null
    : null;

  const resolvedClient = fixedClientId
    ? {
        id: fixedClientId,
        name: fixedClientName || 'Client',
        familyId: (fixedFamilyId || '').trim(),
        familyName:
          (fixedFamilyName || '').trim() ||
          (fixedFamilyId ? familyNamesMap?.[fixedFamilyId] || '' : ''),
      }
    : selectedClientRecord
      ? {
          id: selectedClientRecord.id,
          name: selectedClientRecord.name,
          familyId: (selectedClientRecord.familyId || '').trim(),
          familyName: selectedClientRecord.familyId
            ? familyNamesMap?.[selectedClientRecord.familyId] || ''
            : '',
        }
      : null;

  const finalCategory =
    selectedCategory === 'Other'
      ? customCategory.trim() || 'Other'
      : selectedCategory;

  const handleFilesSelected = (incomingFiles: FileList | null) => {
    if (!incomingFiles || incomingFiles.length === 0) return;
    setValidationError(null);

    const nextItems: QueuedFile[] = [];
    const errors: string[] = [];

    Array.from(incomingFiles).forEach((file) => {
      const check = validateDocumentFile(file);
      if (!check.valid) {
        if (check.error) errors.push(check.error);
        return;
      }
      nextItems.push({
        localId: `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
        file,
        normalizedType: check.normalizedType,
        progress: 0,
        status: 'ready',
      });
    });

    if (errors.length > 0) {
      const firstErr = errors[0];
      setValidationError(errors.join(' '));
      onError(firstErr);
    }

    if (nextItems.length > 0) {
      setQueue((prev) => [...prev, ...nextItems]);
    }
  };

  const handleCnicSlotSelect = (slot: 'front' | 'back', files: FileList | null) => {
    if (!files || files.length === 0) return;
    setValidationError(null);

    const file = files[0];
    const check = validateDocumentFile(file);
    if (!check.valid) {
      const errMsg = check.error || 'Invalid file selected.';
      setValidationError(errMsg);
      onError(errMsg);
      return;
    }

    const categoryOverride = slot === 'front' ? 'CNIC - Front' : 'CNIC - Back';
    const nextItem: QueuedFile = {
      localId: `cnic-${slot}-${Date.now()}`,
      file,
      normalizedType: check.normalizedType,
      categoryOverride,
      cnicSlot: slot,
      progress: 0,
      status: 'ready',
    };

    setQueue((prev) => [
      ...prev.filter((item) => item.cnicSlot !== slot),
      nextItem,
    ]);
  };

  const removeQueuedFile = (localId: string) => {
    if (uploading) return;
    setQueue((prev) => prev.filter((item) => item.localId !== localId));
  };

  const updateQueuedFile = (
    localId: string,
    updater: (item: QueuedFile) => QueuedFile
  ) => {
    setQueue((prev) =>
      prev.map((item) => (item.localId === localId ? updater(item) : item))
    );
  };

  const uploadSingleFile = async (
    item: QueuedFile,
    targetClientId: string,
    targetClientName: string,
    targetFamilyId: string,
    targetFamilyName: string
  ): Promise<{ ok: boolean; errorMessage?: string }> => {
    updateQueuedFile(item.localId, (prev) => ({
      ...prev,
      status: 'uploading',
      progress: 0,
      error: undefined,
    }));

    let uploadedDriveFileId = '';

    try {
      // 1. Compress/resize images (max 1600px, JPEG 0.8); keep PDFs unmodified
      const prepared = await prepareDocumentBlob(item.file, item.normalizedType);

      if (prepared.size > MAX_DOCUMENT_SIZE_BYTES) {
        if (item.normalizedType === 'application/pdf') {
          throw new Error('File too large. Compress the PDF and try again.');
        }
        throw new Error(
          `"${item.file.name}" exceeds the 4 MB maximum file size after compression.`
        );
      }

      const originalFileName = item.file.name.trim();
      const effectiveCategory = item.categoryOverride || finalCategory;

      // 2. Upload file bytes to Google Drive via /api/drive-upload with XHR progress
      const uploadResult = await uploadFileToDriveApi({
        blob: prepared.blob,
        fileName: originalFileName,
        fileType: prepared.fileType,
        clientId: targetClientId,
        clientName: targetClientName,
        category: effectiveCategory,
        branchId,
        familyId: targetFamilyId || undefined,
        familyName: targetFamilyName || undefined,
        onProgress: (pct) => {
          updateQueuedFile(item.localId, (prev) => ({
            ...prev,
            progress: pct,
          }));
        },
      });
      uploadedDriveFileId = uploadResult.driveFileId;

      updateQueuedFile(item.localId, (prev) => ({
        ...prev,
        progress: 100,
        status: 'saving',
      }));

      // 3. Save Firestore metadata document (savedName as fileName, originalFileName for reference)
      let createdDocId = '';
      try {
        const createdRef = await addDoc(collection(db, 'documents'), {
          ...(branchId ? { branchId } : {}),
          clientId: targetClientId,
          clientName: targetClientName,
          fileName: uploadResult.savedName,
          originalFileName,
          category: effectiveCategory,
          note: note.trim(),
          fileType: prepared.fileType,
          size: uploadResult.size,
          storageType: 'drive',
          driveFileId: uploadedDriveFileId,
          uploadedBy: currentUserEmail,
          createdAt: serverTimestamp(),
        });
        createdDocId = createdRef.id;
      } catch (metadataErr) {
        // Clean up the uploaded Drive file so no orphan file remains in Google Drive
        if (uploadedDriveFileId) {
          try {
            await deleteDriveDocumentViaApi({ driveFileId: uploadedDriveFileId });
          } catch (cleanupErr) {
            console.error('Failed to clean up orphan Drive file after metadata error:', cleanupErr);
          }
        }
        throw metadataErr;
      }

      // 4. Record audit log entry (non-blocking if logging fails)
      try {
        await logDocumentActivity({
          userEmail: currentUserEmail,
          action: 'uploaded_document',
          clientId: targetClientId,
          targetId: createdDocId,
          branchId: branchId || undefined,
          details: `Uploaded "${uploadResult.savedName}" (${effectiveCategory}, ${formatFileSize(uploadResult.size)}) for "${targetClientName}"`,
        });
      } catch {
        // Upload already succeeded; keep document saved
      }

      updateQueuedFile(item.localId, (prev) => ({
        ...prev,
        progress: 100,
        status: 'done',
      }));

      return { ok: true };
    } catch (err) {
      const code = extractFirebaseErrorCode(err);
      console.error('Document upload failed:', code || 'api', err);

      const friendly = getFriendlyDocumentError(err, `upload "${item.file.name}"`);
      updateQueuedFile(item.localId, (prev) => ({
        ...prev,
        progress: 0,
        status: 'error',
        error: friendly,
      }));
      return { ok: false, errorMessage: friendly };
    }
  };

  const handleStartUpload = async (e: React.FormEvent) => {
    e.preventDefault();
    setValidationError(null);

    if (!branchId) {
      setValidationError('Please select an active branch before uploading.');
      return;
    }

    if (!resolvedClient) {
      setValidationError('Please select a client for these documents.');
      return;
    }

    const pendingItems = queue.filter((item) => item.status !== 'done');
    if (pendingItems.length === 0) {
      setValidationError('Please select at least one JPG, PNG, or PDF file to upload.');
      return;
    }

    setUploading(true);
    let successCount = 0;
    let failCount = 0;
    let firstErrorMessage = '';

    try {
      // Upload all queued files concurrently with independent progress bars
      const results = await Promise.all(
        pendingItems.map((item) =>
          uploadSingleFile(
            item,
            resolvedClient.id,
            resolvedClient.name,
            resolvedClient.familyId,
            resolvedClient.familyName
          )
        )
      );

      results.forEach((result) => {
        if (result.ok) {
          successCount += 1;
        } else {
          failCount += 1;
          if (!firstErrorMessage && result.errorMessage) {
            firstErrorMessage = result.errorMessage;
          }
        }
      });
    } catch (unexpectedErr) {
      const code = extractFirebaseErrorCode(unexpectedErr);
      console.error('Unexpected upload batch error:', code || 'unknown', unexpectedErr);
      failCount = pendingItems.length - successCount;
      firstErrorMessage = getFriendlyDocumentError(unexpectedErr, 'upload documents');
    } finally {
      setUploading(false);
    }

    if (failCount === 0 && successCount > 0) {
      onSuccess(
        successCount === 1
          ? '1 document uploaded successfully.'
          : `${successCount} documents uploaded successfully.`
      );
      onClose();
    } else if (successCount > 0 && failCount > 0) {
      onError(
        `${successCount} uploaded, ${failCount} failed. ${firstErrorMessage || 'Review the error messages below.'}`
      );
    } else if (failCount > 0) {
      onError(
        firstErrorMessage ||
          'Document upload failed. Check the file errors and your permissions.'
      );
    }
  };

  const readyOrRetryCount = queue.filter((q) => q.status !== 'done').length;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-[1px] p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="upload-doc-modal-title"
    >
      <div className="w-full max-w-2xl max-h-[90vh] flex flex-col bg-white rounded-xl border border-slate-200 shadow-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200 bg-white flex items-center justify-between gap-4 shrink-0">
          <div>
            <h2
              id="upload-doc-modal-title"
              className="text-base font-semibold text-slate-900"
            >
              Upload Documents
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              {resolvedClient
                ? `Uploading files for ${resolvedClient.name}`
                : 'JPG, PNG, or PDF files up to 4 MB each'}
            </p>
          </div>

          <button
            type="button"
            onClick={onClose}
            disabled={uploading}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 disabled:opacity-40 transition-colors cursor-pointer"
            aria-label="Close modal"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <form onSubmit={handleStartUpload} className="flex flex-col flex-1 min-h-0">
          <div className="p-6 space-y-5 overflow-y-auto flex-1">
            {validationError && (
              <div
                role="alert"
                className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-800 flex items-start gap-2"
              >
                <AlertCircle className="h-4 w-4 text-red-600 shrink-0 mt-0.5" aria-hidden="true" />
                <span>{validationError}</span>
              </div>
            )}

            {/* Client Selector when opened from main /documents page */}
            {!fixedClientId && (
              <div>
                <label
                  htmlFor="upload-client-select"
                  className="block text-xs font-medium text-slate-700 mb-1.5"
                >
                  Client <span className="text-red-600">*</span>
                </label>
                <select
                  id="upload-client-select"
                  value={selectedClientId}
                  onChange={(e) => setSelectedClientId(e.target.value)}
                  disabled={uploading}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
                  required
                >
                  <option value="">Select a client...</option>
                  {(clientsList || []).map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} {c.mobile ? `(${c.mobile})` : ''}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {/* Category + Note */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label
                  htmlFor="doc-category-select"
                  className="block text-xs font-medium text-slate-700 mb-1.5"
                >
                  Category <span className="text-red-600">*</span>
                </label>
                <select
                  id="doc-category-select"
                  value={selectedCategory}
                  onChange={(e) => setSelectedCategory(e.target.value)}
                  disabled={uploading}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
                >
                  {DOCUMENT_CATEGORIES.map((cat) => (
                    <option key={cat} value={cat}>
                      {cat}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label
                  htmlFor="doc-note-input"
                  className="block text-xs font-medium text-slate-700 mb-1.5"
                >
                  Note (Optional)
                </label>
                <input
                  id="doc-note-input"
                  type="text"
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  disabled={uploading}
                  maxLength={500}
                  placeholder="e.g. Front & back scan, attested copy"
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
                />
              </div>
            </div>

            {selectedCategory === 'Other' && (
              <div>
                <label
                  htmlFor="doc-custom-category"
                  className="block text-xs font-medium text-slate-700 mb-1.5"
                >
                  Custom Category Name (Optional)
                </label>
                <input
                  id="doc-custom-category"
                  type="text"
                  value={customCategory}
                  onChange={(e) => setCustomCategory(e.target.value)}
                  disabled={uploading}
                  maxLength={80}
                  placeholder="e.g. Tax Return, Power of Attorney"
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
                />
              </div>
            )}

            {/* Quick Dual-Slot CNIC Front & Back Uploader */}
            {(selectedCategory === 'CNIC - Front' || selectedCategory === 'CNIC - Back') && (() => {
              const frontItem = queue.find((q) => q.cnicSlot === 'front');
              const backItem = queue.find((q) => q.cnicSlot === 'back');
              return (
                <div className="rounded-xl border border-primary/20 bg-primary/[0.03] p-4 space-y-3">
                  <div>
                    <h3 className="text-xs font-semibold text-primary">
                      Quick CNIC Upload (Front &amp; Back in One Step)
                    </h3>
                    <p className="text-[11px] text-slate-500 mt-0.5">
                      Select both sides below to upload them together as separate CNIC - Front and CNIC - Back documents.
                    </p>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {/* Front Slot */}
                    <div className="rounded-lg border border-slate-200 bg-white p-3 space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-slate-800">
                          CNIC - Front
                        </span>
                        {frontItem && !uploading && frontItem.status !== 'done' && (
                          <button
                            type="button"
                            onClick={() => removeQueuedFile(frontItem.localId)}
                            className="text-[11px] text-red-600 hover:underline cursor-pointer"
                          >
                            Remove
                          </button>
                        )}
                      </div>
                      <input
                        ref={cnicFrontInputRef}
                        type="file"
                        accept=".jpg,.jpeg,.png,.pdf,image/jpeg,image/png,application/pdf"
                        onChange={(e) => {
                          handleCnicSlotSelect('front', e.target.files);
                          e.target.value = '';
                        }}
                        disabled={uploading}
                        className="hidden"
                      />
                      {frontItem ? (
                        <div className="text-xs text-slate-700 truncate" title={frontItem.file.name}>
                          {frontItem.file.name}{' '}
                          <span className="text-slate-400 font-mono">
                            ({formatFileSize(frontItem.file.size)})
                          </span>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => cnicFrontInputRef.current?.click()}
                          disabled={uploading}
                          className="w-full rounded-lg border border-dashed border-slate-300 bg-page px-3 py-2 text-xs font-medium text-primary hover:border-primary hover:bg-blue-50/40 transition-colors cursor-pointer disabled:opacity-50"
                        >
                          + Choose Front Side
                        </button>
                      )}
                    </div>

                    {/* Back Slot */}
                    <div className="rounded-lg border border-slate-200 bg-white p-3 space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-slate-800">
                          CNIC - Back
                        </span>
                        {backItem && !uploading && backItem.status !== 'done' && (
                          <button
                            type="button"
                            onClick={() => removeQueuedFile(backItem.localId)}
                            className="text-[11px] text-red-600 hover:underline cursor-pointer"
                          >
                            Remove
                          </button>
                        )}
                      </div>
                      <input
                        ref={cnicBackInputRef}
                        type="file"
                        accept=".jpg,.jpeg,.png,.pdf,image/jpeg,image/png,application/pdf"
                        onChange={(e) => {
                          handleCnicSlotSelect('back', e.target.files);
                          e.target.value = '';
                        }}
                        disabled={uploading}
                        className="hidden"
                      />
                      {backItem ? (
                        <div className="text-xs text-slate-700 truncate" title={backItem.file.name}>
                          {backItem.file.name}{' '}
                          <span className="text-slate-400 font-mono">
                            ({formatFileSize(backItem.file.size)})
                          </span>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => cnicBackInputRef.current?.click()}
                          disabled={uploading}
                          className="w-full rounded-lg border border-dashed border-slate-300 bg-page px-3 py-2 text-xs font-medium text-primary hover:border-primary hover:bg-blue-50/40 transition-colors cursor-pointer disabled:opacity-50"
                        >
                          + Choose Back Side
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })()}

            {/* Drag-and-Drop / Multi-File Picker */}
            <div
              onDragOver={(e) => {
                e.preventDefault();
                if (!uploading) setDragActive(true);
              }}
              onDragLeave={() => setDragActive(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragActive(false);
                if (!uploading) handleFilesSelected(e.dataTransfer.files);
              }}
              className={`rounded-xl border-2 border-dashed p-6 text-center transition-colors ${
                dragActive
                  ? 'border-primary bg-blue-50/60'
                  : 'border-slate-300 bg-page hover:border-slate-400'
              }`}
            >
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept=".jpg,.jpeg,.png,.pdf,image/jpeg,image/png,application/pdf"
                onChange={(e) => {
                  handleFilesSelected(e.target.files);
                  e.target.value = '';
                }}
                disabled={uploading}
                className="hidden"
              />
              <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-full bg-blue-50 text-primary">
                <Upload className="h-5 w-5" aria-hidden="true" />
              </div>
              <p className="mt-3 text-sm font-medium text-slate-900">
                Drag and drop files here, or{' '}
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={uploading}
                  className="text-primary hover:text-primary-hover underline font-semibold cursor-pointer disabled:opacity-50"
                >
                  browse files
                </button>
              </p>
              <p className="mt-1 text-xs text-slate-500">
                Supports multiple JPG, PNG, and PDF files · Max 4 MB per file
              </p>
            </div>

            {/* File Queue & Individual Progress Bars */}
            {queue.length > 0 && (
              <div className="space-y-2.5 max-h-60 overflow-y-auto pr-1">
                {queue.map((item) => {
                  const isPdf = item.normalizedType === 'application/pdf';
                  return (
                    <div
                      key={item.localId}
                      className={`rounded-lg border p-3 ${
                        item.status === 'error'
                          ? 'border-red-200 bg-red-50/50'
                          : item.status === 'done'
                            ? 'border-emerald-200 bg-emerald-50/40'
                            : 'border-slate-200 bg-white'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-3">
                        <div className="flex items-center gap-2.5 min-w-0">
                          {isPdf ? (
                            <FileText
                              className="h-4 w-4 text-red-600 shrink-0"
                              aria-hidden="true"
                            />
                          ) : (
                            <ImageIcon
                              className="h-4 w-4 text-primary shrink-0"
                              aria-hidden="true"
                            />
                          )}
                          <div className="min-w-0">
                            <div className="text-xs font-medium text-slate-900 truncate">
                              {item.file.name}
                            </div>
                            <div className="text-[11px] font-mono tabular-nums text-slate-500">
                              {formatFileSize(item.file.size)}
                            </div>
                          </div>
                        </div>

                        <div className="flex items-center gap-2 shrink-0">
                          {item.status === 'ready' && (
                            <span className="text-xs text-slate-500">Ready</span>
                          )}
                          {item.status === 'uploading' && (
                            <span className="text-xs font-mono tabular-nums text-primary">
                              {item.progress}%
                            </span>
                          )}
                          {item.status === 'saving' && (
                            <span className="inline-flex items-center gap-1 text-xs text-slate-700">
                              <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                              Saving...
                            </span>
                          )}
                          {item.status === 'done' && (
                            <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-700">
                              <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                              Uploaded
                            </span>
                          )}
                          {item.status === 'error' && (
                            <span className="text-xs font-medium text-red-700">Failed</span>
                          )}

                          {!uploading && item.status !== 'done' && (
                            <button
                              type="button"
                              onClick={() => removeQueuedFile(item.localId)}
                              className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-red-600 cursor-pointer"
                              aria-label={`Remove ${item.file.name}`}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                      </div>

                      {/* Progress bar */}
                      {(item.status === 'uploading' ||
                        item.status === 'saving' ||
                        item.status === 'done') && (
                        <div className="mt-2 h-1.5 w-full rounded-full bg-slate-100 overflow-hidden">
                          <div
                            className={`h-full transition-all duration-200 ${
                              item.status === 'done' ? 'bg-emerald-600' : 'bg-primary'
                            }`}
                            style={{ width: `${item.progress}%` }}
                          />
                        </div>
                      )}

                      {item.error && (
                        <p className="mt-1.5 text-xs text-red-700">{item.error}</p>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Sticky Modal Footer */}
          <div className="sticky bottom-0 shrink-0 px-6 py-4 border-t border-slate-200 bg-white flex items-center justify-end gap-3">
            <button
              type="button"
              onClick={onClose}
              disabled={uploading}
              className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 transition-colors cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={uploading || readyOrRetryCount === 0}
              className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-white hover:bg-primary-hover disabled:opacity-50 transition-colors shadow-xs cursor-pointer"
            >
              {uploading ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  <span>Uploading...</span>
                </>
              ) : (
                <>
                  <Upload className="h-4 w-4" aria-hidden="true" />
                  <span>
                    Upload{' '}
                    {readyOrRetryCount > 0
                      ? `${readyOrRetryCount} ${readyOrRetryCount === 1 ? 'File' : 'Files'}`
                      : 'Files'}
                  </span>
                </>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
