import React, { useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  FileSpreadsheet,
  Lock,
  Upload,
  X,
} from 'lucide-react';
import type * as XLSX from 'xlsx';
import { useBranch } from '../../context/BranchContext';
import {
  buildImportPlan,
  DuplicateHandlingMode,
  executeClientImportBatch,
  ExistingClientMatchSnapshot,
  ExistingFamilyMatchSnapshot,
  fetchExistingClientsForDuplicateCheck,
  fetchExistingFamiliesForImport,
  IMPORT_FIELD_OPTIONS,
  ImportExecutionPlan,
  ImportFieldKey,
  ImportRollbackRecord,
  ParsedSheetColumn,
  ParsedWorksheetData,
  parseWorksheet,
  readSpreadsheetWorkbook,
} from './clientImportUtils';

interface ClientImportModalProps {
  currentUserEmail: string;
  canEdit: boolean;
  canAddLogins: boolean;
  onClose: () => void;
  onImportComplete: (
    plan: ImportExecutionPlan,
    rollback: ImportRollbackRecord,
    fileName: string
  ) => void;
  onError: (message: string) => void;
}

type ImportStep = 'upload' | 'mapping' | 'preview';

const PREVIEW_ROW_CAP = 250;

export function ClientImportModal({
  currentUserEmail,
  canEdit,
  canAddLogins,
  onClose,
  onImportComplete,
  onError,
}: ClientImportModalProps) {
  const { currentBranch } = useBranch();
  const branchId = currentBranch?.id || '';
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [step, setStep] = useState<ImportStep>('upload');
  const [dragging, setDragging] = useState(false);
  const [parsingFile, setParsingFile] = useState(false);
  const [fileError, setFileError] = useState('');

  const [fileName, setFileName] = useState('');
  const [workbook, setWorkbook] = useState<XLSX.WorkBook | null>(null);
  const [sheetNames, setSheetNames] = useState<string[]>([]);
  const [selectedSheet, setSelectedSheet] = useState('');
  const [parsedSheet, setParsedSheet] = useState<ParsedWorksheetData | null>(null);
  const [columns, setColumns] = useState<ParsedSheetColumn[]>([]);

  const [checkingDuplicates, setCheckingDuplicates] = useState(false);
  const [existingClients, setExistingClients] = useState<ExistingClientMatchSnapshot[]>([]);
  const [existingFamilies, setExistingFamilies] = useState<ExistingFamilyMatchSnapshot[]>([]);
  const [duplicateMode, setDuplicateMode] = useState<DuplicateHandlingMode>('skip');

  const [importing, setImporting] = useState(false);
  const [progress, setProgress] = useState<{ completed: number; total: number } | null>(
    null
  );

  const hasNameMapping = useMemo(
    () => columns.some((col) => col.mappedField === 'name'),
    [columns]
  );

  const hasAnyLoginMapping = useMemo(
    () =>
      columns.some((col) =>
        [
          'loginDepartment',
          'loginLink',
          'loginId',
          'loginPassword',
          'loginPin',
        ].includes(col.mappedField)
      ),
    [columns]
  );

  const plan = useMemo<ImportExecutionPlan | null>(() => {
    if (step !== 'preview' || !parsedSheet) return null;
    return buildImportPlan({
      columns,
      rows: parsedSheet.rows,
      existingClients,
      existingFamilies,
      duplicateMode,
      canAddLogins,
    });
  }, [step, parsedSheet, columns, existingClients, existingFamilies, duplicateMode, canAddLogins]);

  const loadSheetIntoMapping = (wb: XLSX.WorkBook, targetSheet: string) => {
    const parsed = parseWorksheet(wb, targetSheet);
    setSelectedSheet(targetSheet);
    setParsedSheet(parsed);
    setColumns(parsed.columns);

    if (parsed.columns.length === 0 || parsed.rows.length === 0) {
      setFileError(
        `Sheet "${targetSheet}" does not contain a header row and data rows to import.`
      );
      return false;
    }

    setFileError('');
    return true;
  };

  const handleFileSelected = async (file: File) => {
    const lowerName = file.name.toLowerCase();
    if (
      !lowerName.endsWith('.xlsx') &&
      !lowerName.endsWith('.xls') &&
      !lowerName.endsWith('.csv')
    ) {
      setFileError('Please select an .xlsx, .xls, or .csv file.');
      return;
    }

    setParsingFile(true);
    setFileError('');

    try {
      const wb = await readSpreadsheetWorkbook(file);
      if (!wb.SheetNames || wb.SheetNames.length === 0) {
        setFileError('This spreadsheet does not contain any worksheets.');
        return;
      }

      setFileName(file.name);
      setWorkbook(wb);
      setSheetNames(wb.SheetNames);

      const firstSheet = wb.SheetNames[0];
      const ok = loadSheetIntoMapping(wb, firstSheet);
      if (ok || wb.SheetNames.length > 1) {
        setStep('mapping');
      }
    } catch (err) {
      console.error('Failed to read spreadsheet:', err);
      setFileError('Could not read this file. Please ensure it is a valid Excel or CSV file.');
    } finally {
      setParsingFile(false);
    }
  };

  const handleSheetChange = (nextSheet: string) => {
    if (!workbook) return;
    loadSheetIntoMapping(workbook, nextSheet);
  };

  const handleColumnMappingChange = (colIndex: number, nextField: ImportFieldKey) => {
    setColumns((prev) =>
      prev.map((col) => (col.colIndex === colIndex ? { ...col, mappedField: nextField } : col))
    );
  };

  const handleContinueToPreview = async () => {
    if (!hasNameMapping || !parsedSheet || !branchId) return;
    setCheckingDuplicates(true);
    setFileError('');

    try {
      const [existing, families] = await Promise.all([
        fetchExistingClientsForDuplicateCheck(branchId),
        fetchExistingFamiliesForImport(branchId),
      ]);
      setExistingClients(existing);
      setExistingFamilies(families);
      setStep('preview');
    } catch (err) {
      console.error('Failed to check existing clients for duplicates:', err);
      onError('Could not check existing clients for duplicates. Please try again.');
    } finally {
      setCheckingDuplicates(false);
    }
  };

  const handleExecuteImport = async () => {
    if (!plan || !branchId || (plan.createCount === 0 && plan.updateCount === 0)) return;
    setImporting(true);
    const totalActive = plan.createCount + plan.updateCount;
    setProgress({ completed: 0, total: totalActive });

    try {
      const rollback = await executeClientImportBatch({
        plan,
        fileName,
        branchId,
        currentUserEmail,
        onProgress: (completed, total) => setProgress({ completed, total }),
      });
      onImportComplete(plan, rollback, fileName);
      onClose();
    } catch (err) {
      console.error('Client Excel import failed:', err);
      onError('Import failed while writing records. Some batches may not have saved.');
    } finally {
      setImporting(false);
      setProgress(null);
    }
  };

  const stepIndex = step === 'upload' ? 1 : step === 'mapping' ? 2 : 3;

  const groupedOptions = useMemo(
    () => ({
      special: IMPORT_FIELD_OPTIONS.filter((o) => o.group === 'special'),
      client: IMPORT_FIELD_OPTIONS.filter((o) => o.group === 'client'),
      login: IMPORT_FIELD_OPTIONS.filter((o) => o.group === 'login'),
    }),
    []
  );

  const visiblePreviewRows = plan
    ? plan.plannedRows.slice(0, PREVIEW_ROW_CAP)
    : [];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-[1px] p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="import-clients-title"
    >
      <div className="w-full max-w-5xl max-h-[90vh] flex flex-col bg-white border border-slate-200 rounded-xl shadow-xl overflow-hidden">
        {/* Modal Header */}
        <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between gap-4 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-blue-50 text-primary shrink-0">
              <FileSpreadsheet className="h-5 w-5" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h2
                id="import-clients-title"
                className="text-base font-semibold text-slate-900 truncate"
              >
                Import Clients from Excel
              </h2>
              <p className="text-xs text-slate-500 truncate">
                Step {stepIndex} of 3:{' '}
                {step === 'upload'
                  ? 'Upload Spreadsheet (.xlsx, .xls, .csv)'
                  : step === 'mapping'
                    ? `Map Columns (${fileName})`
                    : `Preview & Confirm (${fileName})`}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            disabled={importing}
            aria-label="Close import modal"
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 disabled:opacity-50 transition-colors cursor-pointer"
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>

        {/* Stepper Bar */}
        <div className="px-6 py-2.5 bg-slate-50 border-b border-slate-200 flex items-center gap-4 text-xs font-medium shrink-0">
          {[
            { id: 1, label: '1. Upload File' },
            { id: 2, label: '2. Map Columns' },
            { id: 3, label: '3. Preview & Import' },
          ].map((item) => {
            const isActive = stepIndex === item.id;
            const isDone = stepIndex > item.id;
            return (
              <div
                key={item.id}
                className={`flex items-center gap-1.5 ${
                  isActive
                    ? 'text-primary font-semibold'
                    : isDone
                      ? 'text-emerald-700'
                      : 'text-slate-400'
                }`}
              >
                {isDone && (
                  <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
                )}
                <span>{item.label}</span>
              </div>
            );
          })}
        </div>

        {/* Modal Body */}
        <div className="flex-1 overflow-y-auto p-6 space-y-5">
          {fileError && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 flex items-start gap-2.5">
              <AlertCircle className="h-4 w-4 text-red-600 shrink-0 mt-0.5" aria-hidden="true" />
              <span>{fileError}</span>
            </div>
          )}

          {/* STEP 1: UPLOAD */}
          {step === 'upload' && (
            <div className="space-y-5">
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragging(true);
                }}
                onDragLeave={() => setDragging(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragging(false);
                  const dropped = e.dataTransfer.files?.[0];
                  if (dropped) void handleFileSelected(dropped);
                }}
                className={`rounded-xl border-2 border-dashed px-6 py-12 text-center transition-colors ${
                  dragging
                    ? 'border-primary bg-blue-50/60'
                    : 'border-slate-300 bg-slate-50/50 hover:border-slate-400'
                }`}
              >
                <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-white border border-slate-200 text-primary shadow-xs">
                  <Upload className="h-5 w-5" aria-hidden="true" />
                </div>
                <p className="text-sm font-medium text-slate-900">
                  {parsingFile
                    ? 'Reading spreadsheet...'
                    : 'Drop your Excel or CSV file here, or click to browse'}
                </p>
                <p className="mt-1 text-xs text-slate-500">
                  Supports .xlsx, .xls, and .csv files. Row 1 must contain headers; every non-empty row with a Name creates a separate client profile.
                </p>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".xlsx,.xls,.csv"
                  onChange={(e) => {
                    const selected = e.target.files?.[0];
                    if (selected) void handleFileSelected(selected);
                    e.target.value = '';
                  }}
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={parsingFile}
                  className="mt-4 inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-white hover:bg-primary-hover disabled:opacity-60 transition-colors cursor-pointer"
                >
                  <FileSpreadsheet className="h-4 w-4" aria-hidden="true" />
                  <span>{parsingFile ? 'Reading File...' : 'Choose Spreadsheet'}</span>
                </button>
              </div>

              <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-4 text-xs text-slate-600 space-y-1.5">
                <p className="font-semibold text-slate-800">Import Layout Rules</p>
                <p>
                  • Each row after row 1 is imported as its own separate client profile (rows are never merged together).
                </p>
                <p>
                  • Leading zeros in mobile numbers, CNICs, passwords, and PINs are preserved as text.
                </p>
                <p>
                  • Unrecognized columns are preserved and can be mapped or appended to Client Notes.
                </p>
              </div>
            </div>
          )}

          {/* STEP 2: MAP COLUMNS */}
          {step === 'mapping' && (
            <div className="space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                <div className="text-sm text-slate-600">
                  Review automatic column matches below. Unrecognized columns default to{' '}
                  <span className="font-medium text-slate-900">Add to Notes</span> so no data is lost.
                </div>

                {sheetNames.length > 1 && (
                  <div className="flex items-center gap-2 shrink-0">
                    <label
                      htmlFor="import-sheet-select"
                      className="text-xs font-medium text-slate-700"
                    >
                      Worksheet:
                    </label>
                    <select
                      id="import-sheet-select"
                      value={selectedSheet}
                      onChange={(e) => handleSheetChange(e.target.value)}
                      className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-800 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
                    >
                      {sheetNames.map((name) => (
                        <option key={name} value={name}>
                          {name}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </div>

              {!hasNameMapping && (
                <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-2.5 text-xs text-amber-900 flex items-center gap-2">
                  <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0" aria-hidden="true" />
                  <span>
                    Please map at least one column to <strong>Name (Required)</strong> to continue.
                  </span>
                </div>
              )}

              {parsedSheet && (
                <div className="border border-slate-200 rounded-xl overflow-hidden">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="bg-slate-50 border-b border-slate-200 text-xs font-semibold text-slate-600">
                        <th className="px-4 py-2.5">Sheet Header</th>
                        <th className="px-4 py-2.5">Sample Value</th>
                        <th className="px-4 py-2.5 w-72">App Field</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 text-sm">
                      {columns.map((col) => {
                        const isSensitive =
                          col.mappedField === 'loginPassword' ||
                          col.mappedField === 'loginPin';
                        const displaySample = col.sampleValue
                          ? isSensitive
                            ? '••••••'
                            : col.sampleValue
                          : '—';

                        return (
                          <tr key={col.colIndex} className="hover:bg-slate-50/70">
                            <td className="px-4 py-2.5 font-medium text-slate-900">
                              {col.header}
                            </td>
                            <td className="px-4 py-2.5 text-xs font-mono text-slate-600 max-w-[240px] truncate">
                              {isSensitive && col.sampleValue ? (
                                <span className="inline-flex items-center gap-1 text-slate-500">
                                  <Lock className="h-3 w-3" aria-hidden="true" />
                                  <span>{displaySample}</span>
                                </span>
                              ) : (
                                <span title={col.sampleValue}>{displaySample}</span>
                              )}
                            </td>
                            <td className="px-4 py-2">
                              <select
                                value={col.mappedField}
                                onChange={(e) =>
                                  handleColumnMappingChange(
                                    col.colIndex,
                                    e.target.value as ImportFieldKey
                                  )
                                }
                                aria-label={`Map column ${col.header}`}
                                className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-sm text-slate-800 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
                              >
                                <optgroup label="General">
                                  {groupedOptions.special.map((opt) => (
                                    <option key={opt.key} value={opt.key}>
                                      {opt.label}
                                    </option>
                                  ))}
                                </optgroup>
                                <optgroup label="Client Profile Fields">
                                  {groupedOptions.client.map((opt) => (
                                    <option key={opt.key} value={opt.key}>
                                      {opt.label}
                                    </option>
                                  ))}
                                </optgroup>
                                <optgroup label="Portal Login Fields">
                                  {groupedOptions.login.map((opt) => (
                                    <option key={opt.key} value={opt.key}>
                                      {opt.label}
                                    </option>
                                  ))}
                                </optgroup>
                              </select>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}

              {parsedSheet && (
                <p className="text-xs text-slate-500">
                  Detected {parsedSheet.rows.length} data{' '}
                  {parsedSheet.rows.length === 1 ? 'row' : 'rows'} in worksheet "{selectedSheet}".
                </p>
              )}
            </div>
          )}

          {/* STEP 3: PREVIEW & CONFIRM */}
          {step === 'preview' && plan && (
            <div className="space-y-4">
              {/* Summary Banner */}
              <div className="rounded-xl border border-blue-200 bg-blue-50/70 px-4 py-3.5 flex flex-wrap items-center justify-between gap-3">
                <div>
                  <p className="text-sm font-semibold text-slate-900">
                    {plan.createCount}{' '}
                    {plan.createCount === 1 ? 'client' : 'clients'} will be created,{' '}
                    {plan.loginCount} {plan.loginCount === 1 ? 'login' : 'logins'}
                    {plan.newFamilyCount > 0 &&
                      `, ${plan.newFamilyCount} new ${
                        plan.newFamilyCount === 1 ? 'family' : 'families'
                      }`}
                  </p>
                  <p className="text-xs text-slate-600 mt-0.5">
                    {plan.updateCount > 0 && `${plan.updateCount} existing updated • `}
                    {plan.skipDuplicateCount > 0 &&
                      `${plan.skipDuplicateCount} duplicate skipped • `}
                    {plan.skippedErrors.length > 0 &&
                      `${plan.skippedErrors.length} empty/missing Name skipped • `}
                    Every valid row creates its own separate client profile.
                  </p>
                </div>
              </div>

              {/* Duplicate Handling Selector */}
              <div className="rounded-xl border border-slate-200 p-4 space-y-2.5">
                <div>
                  <p className="text-xs font-semibold uppercase tracking-wide text-slate-600">
                    Duplicate Check Against Existing Clients
                  </p>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Matches existing clients only when CNIC matches OR both Mobile and Name match. Rows inside this sheet are never merged together.
                  </p>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 pt-1">
                  <label
                    className={`rounded-lg border p-2.5 cursor-pointer transition-colors ${
                      duplicateMode === 'skip'
                        ? 'border-primary bg-blue-50/50'
                        : 'border-slate-200 hover:bg-slate-50'
                    }`}
                  >
                    <div className="flex items-center gap-2">
                      <input
                        type="radio"
                        name="duplicateMode"
                        value="skip"
                        checked={duplicateMode === 'skip'}
                        onChange={() => setDuplicateMode('skip')}
                        className="accent-primary"
                      />
                      <span className="text-xs font-semibold text-slate-900">
                        Skip duplicates (Default)
                      </span>
                    </div>
                    <p className="text-[11px] text-slate-500 mt-1 pl-5">
                      Leave matching existing clients untouched.
                    </p>
                  </label>

                  <label
                    className={`rounded-lg border p-2.5 transition-colors ${
                      !canEdit
                        ? 'border-slate-200 bg-slate-50 opacity-55 cursor-not-allowed'
                        : duplicateMode === 'update_empty'
                          ? 'border-primary bg-blue-50/50 cursor-pointer'
                          : 'border-slate-200 hover:bg-slate-50 cursor-pointer'
                    }`}
                  >
                    <div className="flex items-center gap-2">
                      <input
                        type="radio"
                        name="duplicateMode"
                        value="update_empty"
                        checked={duplicateMode === 'update_empty'}
                        disabled={!canEdit}
                        onChange={() => setDuplicateMode('update_empty')}
                        className="accent-primary"
                      />
                      <span className="text-xs font-semibold text-slate-900">
                        Update empty fields only
                      </span>
                    </div>
                    <p className="text-[11px] text-slate-500 mt-1 pl-5">
                      Fill only blank fields on matching clients.
                    </p>
                  </label>

                  <label
                    className={`rounded-lg border p-2.5 cursor-pointer transition-colors ${
                      duplicateMode === 'create_anyway'
                        ? 'border-primary bg-blue-50/50'
                        : 'border-slate-200 hover:bg-slate-50'
                    }`}
                  >
                    <div className="flex items-center gap-2">
                      <input
                        type="radio"
                        name="duplicateMode"
                        value="create_anyway"
                        checked={duplicateMode === 'create_anyway'}
                        onChange={() => setDuplicateMode('create_anyway')}
                        className="accent-primary"
                      />
                      <span className="text-xs font-semibold text-slate-900">
                        Create anyway
                      </span>
                    </div>
                    <p className="text-[11px] text-slate-500 mt-1 pl-5">
                      Always create a separate new client profile.
                    </p>
                  </label>
                </div>
              </div>

              {/* Login Permission Warning */}
              {!canAddLogins && hasAnyLoginMapping && (
                <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-2.5 text-xs text-amber-900 flex items-center gap-2">
                  <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0" aria-hidden="true" />
                  <span>
                    Your role does not have permission to add Portal Logins. Login fields will not be saved.
                  </span>
                </div>
              )}

              {/* Skipped / Error Row Report */}
              {plan.skippedErrors.length > 0 && (
                <div className="rounded-xl border border-amber-200 bg-amber-50/70 p-3.5 space-y-1.5">
                  <p className="text-xs font-semibold text-amber-900">
                    Skipped Rows Report ({plan.skippedErrors.length})
                  </p>
                  <div className="max-h-28 overflow-y-auto text-xs text-amber-800 space-y-0.5">
                    {plan.skippedErrors.map((err) => (
                      <div key={err.rowNumber}>
                        Row {err.rowNumber}: {err.reason}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Preview Table (Passwords & PINs stay strictly masked) */}
              <div className="border border-slate-200 rounded-xl overflow-hidden">
                <div className="max-h-72 overflow-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead className="sticky top-0 bg-slate-50 border-b border-slate-200 text-slate-600 font-semibold z-10">
                      <tr>
                        <th className="px-3 py-2 whitespace-nowrap">Row</th>
                        <th className="px-3 py-2 whitespace-nowrap">Action</th>
                        <th className="px-3 py-2 whitespace-nowrap">Name</th>
                        <th className="px-3 py-2 whitespace-nowrap">Father Name</th>
                        <th className="px-3 py-2 whitespace-nowrap">Mobile</th>
                        <th className="px-3 py-2 whitespace-nowrap">CNIC</th>
                        <th className="px-3 py-2 whitespace-nowrap">Family</th>
                        <th className="px-3 py-2 whitespace-nowrap">Relation</th>
                        <th className="px-3 py-2 whitespace-nowrap">Portal</th>
                        <th className="px-3 py-2 whitespace-nowrap">Login ID</th>
                        <th className="px-3 py-2 whitespace-nowrap">Password</th>
                        <th className="px-3 py-2 whitespace-nowrap">PIN</th>
                        <th className="px-3 py-2 whitespace-nowrap">Notes</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {visiblePreviewRows.length === 0 ? (
                        <tr>
                          <td
                            colSpan={13}
                            className="px-4 py-8 text-center text-slate-500"
                          >
                            No valid client rows found to preview.
                          </td>
                        </tr>
                      ) : (
                        visiblePreviewRows.map((row) => (
                          <tr
                            key={row.rowNumber}
                            className={
                              row.action === 'skip'
                                ? 'bg-slate-50/70 text-slate-400'
                                : 'hover:bg-slate-50/80 text-slate-700'
                            }
                          >
                            <td className="px-3 py-2 font-mono tabular-nums text-slate-500">
                              {row.rowNumber}
                            </td>
                            <td className="px-3 py-2 whitespace-nowrap">
                              {row.action === 'create' && (
                                <span className="inline-flex rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700">
                                  Create
                                </span>
                              )}
                              {row.action === 'update' && (
                                <span
                                  title={row.reason}
                                  className="inline-flex rounded-full bg-blue-50 px-2 py-0.5 text-[11px] font-medium text-primary"
                                >
                                  Update
                                </span>
                              )}
                              {row.action === 'skip' && (
                                <span
                                  title={row.reason}
                                  className="inline-flex rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600"
                                >
                                  Skip
                                </span>
                              )}
                            </td>
                            <td className="px-3 py-2 font-medium text-slate-900 max-w-[160px] truncate">
                              {row.clientFields.name}
                            </td>
                            <td className="px-3 py-2 max-w-[130px] truncate">
                              {row.clientFields.fatherName || '—'}
                            </td>
                            <td className="px-3 py-2 font-mono tabular-nums whitespace-nowrap">
                              {row.clientFields.mobile || '—'}
                            </td>
                            <td className="px-3 py-2 font-mono tabular-nums whitespace-nowrap">
                              {row.clientFields.cnic || '—'}
                            </td>
                            <td className="px-3 py-2 max-w-[140px] truncate">
                              {row.clientFields.familyName || '—'}
                            </td>
                            <td className="px-3 py-2 max-w-[100px] truncate">
                              {row.clientFields.familyRole || '—'}
                            </td>
                            <td className="px-3 py-2 max-w-[120px] truncate">
                              {row.loginDraft?.departmentName || '—'}
                            </td>
                            <td className="px-3 py-2 font-mono max-w-[120px] truncate">
                              {row.loginDraft?.loginId || '—'}
                            </td>
                            <td className="px-3 py-2 font-mono text-slate-500 whitespace-nowrap">
                              {row.loginDraft?.password ? '••••••' : '—'}
                            </td>
                            <td className="px-3 py-2 font-mono text-slate-500 whitespace-nowrap">
                              {row.loginDraft?.pinCode ? '••••' : '—'}
                            </td>
                            <td
                              title={row.clientFields.notes}
                              className="px-3 py-2 max-w-[160px] truncate text-slate-500"
                            >
                              {row.clientFields.notes || '—'}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>

                {plan.plannedRows.length > PREVIEW_ROW_CAP && (
                  <div className="px-3 py-2 bg-slate-50 border-t border-slate-200 text-xs text-slate-500">
                    Showing first {PREVIEW_ROW_CAP} of {plan.plannedRows.length} rows in preview. All valid rows will be imported.
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Modal Footer */}
        <div className="px-6 py-4 bg-slate-50/80 border-t border-slate-200 flex items-center justify-between gap-3 shrink-0">
          <div>
            {step === 'mapping' && (
              <button
                type="button"
                onClick={() => {
                  setFileError('');
                  setStep('upload');
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 transition-colors cursor-pointer"
              >
                <ArrowLeft className="h-4 w-4" aria-hidden="true" />
                <span>Choose Another File</span>
              </button>
            )}
            {step === 'preview' && (
              <button
                type="button"
                onClick={() => setStep('mapping')}
                disabled={importing}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 transition-colors cursor-pointer"
              >
                <ArrowLeft className="h-4 w-4" aria-hidden="true" />
                <span>Back to Mapping</span>
              </button>
            )}
          </div>

          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={onClose}
              disabled={importing}
              className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 transition-colors cursor-pointer"
            >
              Cancel
            </button>

            {step === 'mapping' && (
              <button
                type="button"
                onClick={handleContinueToPreview}
                disabled={
                  !hasNameMapping ||
                  checkingDuplicates ||
                  !parsedSheet ||
                  parsedSheet.rows.length === 0
                }
                className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-white hover:bg-primary-hover disabled:opacity-50 transition-colors cursor-pointer"
              >
                <span>
                  {checkingDuplicates ? 'Checking Duplicates...' : 'Continue to Preview'}
                </span>
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
              </button>
            )}

            {step === 'preview' && plan && (
              <button
                type="button"
                onClick={handleExecuteImport}
                disabled={
                  importing || (plan.createCount === 0 && plan.updateCount === 0)
                }
                className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-white hover:bg-primary-hover disabled:opacity-50 transition-colors cursor-pointer"
              >
                <Upload className="h-4 w-4" aria-hidden="true" />
                <span>
                  {importing && progress
                    ? `Importing ${progress.completed}/${progress.total}...`
                    : `Import ${plan.createCount + plan.updateCount} ${
                        plan.createCount + plan.updateCount === 1 ? 'Client' : 'Clients'
                      }`}
                </span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
