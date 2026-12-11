import { useEffect, useState } from 'react';
import { Upload } from 'lucide-react';
import { collection, doc, getDoc, onSnapshot, query, where } from 'firebase/firestore';
import { useAuth } from '../../context/AuthContext';
import { useBranch } from '../../context/BranchContext';
import { db, handleFirestoreError, OperationType } from '../../lib/firebase';
import { DocumentListSection } from './DocumentListSection';
import { DocumentUploadModal } from './DocumentUploadModal';
import { DocumentRecord } from './documentTypes';

interface ClientDocumentsTabProps {
  clientId: string;
  clientName: string;
  familyId?: string;
  familyName?: string;
  onSuccess: (msg: string) => void;
  onError: (msg: string) => void;
}

/**
 * Client Documents tab inside /clients/:id displaying uploaded documents
 * and multi-file upload controls gated by can('documents', action).
 */
export function ClientDocumentsTab({
  clientId,
  clientName,
  familyId,
  familyName,
  onSuccess,
  onError,
}: ClientDocumentsTabProps) {
  const { profile, can } = useAuth();
  const { currentBranch } = useBranch();
  const branchId = currentBranch?.id || '';
  const currentUserEmail = (profile?.email || '').toLowerCase();

  const canAdd = can('documents', 'add');
  const canDelete = can('documents', 'delete');

  const [documents, setDocuments] = useState<DocumentRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [showUploadModal, setShowUploadModal] = useState(false);
  const [resolvedFamilyName, setResolvedFamilyName] = useState(familyName || '');

  useEffect(() => {
    if (familyName) {
      setResolvedFamilyName(familyName);
      return;
    }
    if (!familyId) {
      setResolvedFamilyName('');
      return;
    }
    let cancelled = false;
    getDoc(doc(db, 'familyGroups', familyId))
      .then((snap) => {
        if (!cancelled && snap.exists()) {
          const data = snap.data() as { familyName?: unknown };
          if (typeof data.familyName === 'string') {
            setResolvedFamilyName(data.familyName);
          }
        }
      })
      .catch(() => {
        // Non-blocking if familyGroups read is unavailable
      });
    return () => {
      cancelled = true;
    };
  }, [familyId, familyName]);

  useEffect(() => {
    setDocuments([]);
    if (!branchId) {
      setLoading(false);
      return;
    }

    setLoading(true);
    const docsQuery = query(
      collection(db, 'documents'),
      where('branchId', '==', branchId)
    );

    const unsubscribe = onSnapshot(
      docsQuery,
      (snapshot) => {
        const list: DocumentRecord[] = snapshot.docs
          .map((docSnap) => ({
            id: docSnap.id,
            ...(docSnap.data() as Omit<DocumentRecord, 'id'>),
          }))
          .filter((item) => item.clientId === clientId);
        setDocuments(list);
        setLoading(false);
      },
      (err) => {
        try {
          handleFirestoreError(err, OperationType.LIST, 'documents');
        } catch {
          onError('Unable to load client documents. Please check your permissions.');
          setLoading(false);
        }
      }
    );

    return () => unsubscribe();
  }, [clientId, branchId, onError]);

  return (
    <div className="space-y-4">
      {/* Section Header */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 shadow-xs flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-slate-900">Client Documents</h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Securely archived JPG, PNG, and PDF files for {clientName}. Files are loaded on demand.
          </p>
        </div>

        {canAdd && (
          <button
            type="button"
            onClick={() => setShowUploadModal(true)}
            className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-white hover:bg-primary-hover transition-colors whitespace-nowrap shrink-0 self-start sm:self-auto shadow-xs cursor-pointer"
          >
            <Upload className="h-4 w-4" aria-hidden="true" />
            <span>Upload Documents</span>
          </button>
        )}
      </div>

      {/* Document Archive Table / Grid */}
      <DocumentListSection
        documents={documents}
        loading={loading}
        currentUserEmail={currentUserEmail}
        canDelete={canDelete}
        emptyTitle="No documents uploaded for this client"
        emptySubtitle={
          canAdd
            ? 'Click "Upload Documents" to add CNIC scans, passports, photos, or PDF files.'
            : 'No documents have been uploaded for this client yet.'
        }
        onSuccess={onSuccess}
        onError={onError}
      />

      {/* Upload Modal */}
      {showUploadModal && canAdd && (
        <DocumentUploadModal
          clientId={clientId}
          clientName={clientName}
          familyId={familyId}
          familyName={resolvedFamilyName}
          currentUserEmail={currentUserEmail}
          onClose={() => setShowUploadModal(false)}
          onSuccess={onSuccess}
          onError={onError}
        />
      )}
    </div>
  );
}
