import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, ChevronRight, Users } from 'lucide-react';
import { collection, onSnapshot, query, where } from 'firebase/firestore';
import { useBranch } from '../../context/BranchContext';
import { db } from '../../lib/firebase';
import { ClientAvatar } from './ClientAvatar';
import { ClientRecord, formatClientDate, getExpiryWarning } from './clientTypes';

interface ClientDetailsTabProps {
  client: ClientRecord;
  familyName?: string;
}

function ReadOnlyField({
  label,
  value,
  mono = false,
  badge,
}: {
  label: string;
  value?: string;
  mono?: boolean;
  badge?: { level: 'expired' | 'soon' | null; label: string };
}) {
  return (
    <div>
      <div className="text-xs font-medium text-slate-500">{label}</div>
      <div className="mt-1 flex flex-wrap items-center gap-2">
        <span
          className={`text-sm text-slate-900 break-words ${
            mono ? 'font-mono tabular-nums' : ''
          }`}
        >
          {value && value.trim().length > 0 ? value : '—'}
        </span>

        {badge && badge.level && (
          <span
            className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-medium ${
              badge.level === 'expired'
                ? 'bg-red-50 text-red-700'
                : 'bg-amber-50 text-amber-800'
            }`}
          >
            <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>{badge.label}</span>
          </span>
        )}
      </div>
    </div>
  );
}

/**
 * Read-only cards displaying client personal, identity (with CNIC/Passport expiry warnings),
 * Family members card (when assigned to a family), and notes metadata.
 */
export function ClientDetailsTab({ client, familyName }: ClientDetailsTabProps) {
  const { currentBranch } = useBranch();
  const branchId = client.branchId || currentBranch?.id || '';
  const cnicWarning = getExpiryWarning(client.cnicExpiryDate);
  const passportWarning = getExpiryWarning(client.passportExpiryDate);
  const [familyMembers, setFamilyMembers] = useState<ClientRecord[]>([]);
  const [loadingMembers, setLoadingMembers] = useState(false);

  useEffect(() => {
    const famId = (client.familyId || '').trim();
    if (!famId) {
      setFamilyMembers([]);
      setLoadingMembers(false);
      return;
    }

    setLoadingMembers(true);
    const membersQuery = branchId
      ? query(collection(db, 'clients'), where('branchId', '==', branchId))
      : query(collection(db, 'clients'), where('familyId', '==', famId));

    const unsubscribe = onSnapshot(
      membersQuery,
      (snapshot) => {
        const others: ClientRecord[] = [];
        for (const docSnap of snapshot.docs) {
          if (docSnap.id === client.id) continue;
          const data = docSnap.data() as Omit<ClientRecord, 'id'>;
          if (branchId && (data.familyId || '').trim() !== famId) continue;
          others.push({
            id: docSnap.id,
            ...data,
          });
        }
        others.sort((a, b) => a.name.localeCompare(b.name));
        setFamilyMembers(others);
        setLoadingMembers(false);
      },
      () => {
        setFamilyMembers([]);
        setLoadingMembers(false);
      }
    );

    return () => unsubscribe();
  }, [client.familyId, client.id, branchId]);

  return (
    <div className="space-y-6">
      {/* Personal Card */}
      <section className="bg-white border border-slate-200 rounded-xl p-6 shadow-xs">
        <h2 className="text-sm font-semibold text-slate-900 border-b border-slate-100 pb-3">
          Personal Information
        </h2>
        <div className="mt-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
          <ReadOnlyField label="Full Name" value={client.name} />
          <ReadOnlyField label="Father Name" value={client.fatherName} />
          <ReadOnlyField label="Mobile No" value={client.mobile} mono />
          <ReadOnlyField label="Email Address" value={client.email} />
          <ReadOnlyField label="Client Type" value={client.clientType} />
          <ReadOnlyField label="Status" value={client.status} />
          <div className="sm:col-span-2 lg:col-span-3">
            <ReadOnlyField label="Address" value={client.address} />
          </div>
        </div>
      </section>

      {/* Family Members Card (shown only when client belongs to a family) */}
      {client.familyId && (
        <section className="bg-white border border-slate-200 rounded-xl p-6 shadow-xs">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
            <div className="flex items-center gap-2">
              <Users className="h-4 w-4 text-primary" aria-hidden="true" />
              <h2 className="text-sm font-semibold text-slate-900">Family</h2>
            </div>
            <div className="flex items-center gap-2 text-xs">
              {familyName && (
                <span className="inline-flex items-center rounded-full bg-blue-50 px-2.5 py-0.5 font-medium text-primary">
                  {familyName}
                </span>
              )}
              {client.familyRole && (
                <span className="inline-flex items-center rounded-full bg-slate-100 px-2.5 py-0.5 font-medium text-slate-700">
                  {client.familyRole}
                </span>
              )}
            </div>
          </div>

          <div className="mt-4">
            {loadingMembers ? (
              <div className="h-12 w-full rounded-lg bg-slate-100 animate-pulse" />
            ) : familyMembers.length === 0 ? (
              <p className="text-sm text-slate-500">
                No other members are linked to this family yet.
              </p>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                {familyMembers.map((member) => (
                  <Link
                    key={member.id}
                    to={`/clients/${member.id}`}
                    className="group flex items-center justify-between gap-3 rounded-lg border border-slate-200 bg-page/50 px-3.5 py-2.5 hover:border-primary/40 hover:bg-blue-50/40 transition-colors"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <ClientAvatar
                        name={member.name}
                        photoData={member.photoData}
                        size="sm"
                      />
                      <div className="min-w-0">
                        <div className="text-sm font-medium text-slate-900 group-hover:text-primary truncate">
                          {member.name}
                        </div>
                        <div className="text-xs text-slate-500 truncate">
                          {member.familyRole || 'Family member'}
                        </div>
                      </div>
                    </div>
                    <ChevronRight
                      className="h-4 w-4 text-slate-400 group-hover:text-primary shrink-0"
                      aria-hidden="true"
                    />
                  </Link>
                ))}
              </div>
            )}
          </div>
        </section>
      )}

      {/* Identity Card */}
      <section className="bg-white border border-slate-200 rounded-xl p-6 shadow-xs">
        <h2 className="text-sm font-semibold text-slate-900 border-b border-slate-100 pb-3">
          Identity &amp; Tax Information
        </h2>
        <div className="mt-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
          <ReadOnlyField label="CNIC Number" value={client.cnic} mono />
          <ReadOnlyField label="CNIC Issue Date" value={client.cnicIssueDate} mono />
          <ReadOnlyField
            label="CNIC Expiry Date"
            value={client.cnicExpiryDate}
            mono
            badge={cnicWarning}
          />
          <ReadOnlyField label="Passport Number" value={client.passportNumber} mono />
          <ReadOnlyField label="Passport Issue Date" value={client.passportIssueDate} mono />
          <ReadOnlyField
            label="Passport Expiry Date"
            value={client.passportExpiryDate}
            mono
            badge={passportWarning}
          />
          <ReadOnlyField label="NTN" value={client.ntn} mono />
          <ReadOnlyField label="INC No" value={client.incNo} mono />
          <ReadOnlyField label="Tax Year" value={client.taxYear} mono />
          <ReadOnlyField label="INC Date" value={client.incDate} mono />
          <ReadOnlyField label="Registration Date" value={client.registrationDate} mono />
          <ReadOnlyField label="Tax Filing Date" value={client.taxFilingDate} mono />
        </div>
      </section>

      {/* Notes & Audit Card */}
      <section className="bg-white border border-slate-200 rounded-xl p-6 shadow-xs">
        <h2 className="text-sm font-semibold text-slate-900 border-b border-slate-100 pb-3">
          Notes &amp; Record Info
        </h2>
        <div className="mt-4 space-y-4">
          <p className="text-sm text-slate-700 whitespace-pre-wrap leading-relaxed">
            {client.notes?.trim() ? client.notes : 'No notes recorded for this client.'}
          </p>
          <div className="pt-4 border-t border-slate-100 flex flex-wrap gap-x-8 gap-y-2 text-xs text-slate-500">
            <div>
              Added:{' '}
              <span className="font-mono text-slate-700">
                {formatClientDate(client.createdAt)}
              </span>
              {client.createdBy ? ` (${client.createdBy})` : ''}
            </div>
            <div>
              Last Updated:{' '}
              <span className="font-mono text-slate-700">
                {formatClientDate(client.updatedAt)}
              </span>
              {client.updatedBy ? ` (${client.updatedBy})` : ''}
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
