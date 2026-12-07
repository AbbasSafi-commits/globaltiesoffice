import * as XLSX from 'xlsx';
import {
  collection,
  doc,
  documentId,
  DocumentData,
  getDocs,
  limit,
  orderBy,
  Query,
  QueryDocumentSnapshot,
  QuerySnapshot,
  query,
  serverTimestamp,
  startAfter,
  writeBatch,
} from 'firebase/firestore';
import { db } from '../../lib/firebase';
import { normalizeSafeUrl } from '../logins/loginTypes';
import {
  CLIENT_STATUS_OPTIONS,
  ClientRecord,
  ClientStatus,
  FAMILY_ROLE_OPTIONS,
  FamilyGroupRecord,
  formatCnicInput,
  logClientActivity,
} from './clientTypes';
import { syncFamilyMemberCount } from './familyUtils';

export type ImportFieldKey =
  | 'ignore'
  | 'addToNotes'
  | 'name'
  | 'fatherName'
  | 'clientType'
  | 'mobile'
  | 'email'
  | 'cnic'
  | 'passportNumber'
  | 'ntn'
  | 'incNo'
  | 'taxYear'
  | 'address'
  | 'status'
  | 'notes'
  | 'familyName'
  | 'familyRole'
  | 'loginDepartment'
  | 'loginLink'
  | 'loginId'
  | 'loginPassword'
  | 'loginPin';

export type DuplicateHandlingMode = 'skip' | 'update_empty' | 'create_anyway';

export interface ImportFieldOption {
  key: ImportFieldKey;
  label: string;
  group: 'special' | 'client' | 'login';
}

export const IMPORT_FIELD_OPTIONS: ImportFieldOption[] = [
  { key: 'ignore', label: 'Ignore column', group: 'special' },
  { key: 'addToNotes', label: 'Add to Notes (Header: value)', group: 'special' },
  { key: 'name', label: 'Name (Required)', group: 'client' },
  { key: 'fatherName', label: 'Father Name', group: 'client' },
  { key: 'clientType', label: 'Client Type', group: 'client' },
  { key: 'mobile', label: 'Mobile', group: 'client' },
  { key: 'email', label: 'Email', group: 'client' },
  { key: 'cnic', label: 'CNIC', group: 'client' },
  { key: 'passportNumber', label: 'Passport No', group: 'client' },
  { key: 'ntn', label: 'NTN', group: 'client' },
  { key: 'incNo', label: 'INC No', group: 'client' },
  { key: 'taxYear', label: 'Tax Year', group: 'client' },
  { key: 'address', label: 'Address', group: 'client' },
  { key: 'status', label: 'Status', group: 'client' },
  { key: 'familyName', label: 'Family', group: 'client' },
  { key: 'familyRole', label: 'Relation (Family Role)', group: 'client' },
  { key: 'notes', label: 'Notes', group: 'client' },
  { key: 'loginDepartment', label: 'Login Department / Portal', group: 'login' },
  { key: 'loginLink', label: 'Login Link (URL)', group: 'login' },
  { key: 'loginId', label: 'Login ID', group: 'login' },
  { key: 'loginPassword', label: 'Login Password', group: 'login' },
  { key: 'loginPin', label: 'Login PIN', group: 'login' },
];

export interface ParsedSheetColumn {
  colIndex: number;
  header: string;
  sampleValue: string;
  mappedField: ImportFieldKey;
}

export interface ParsedSheetRow {
  rowNumber: number; // 1-based Excel row number (row 1 = header, rows 2+ = data)
  cells: string[];
}

export interface ParsedWorksheetData {
  sheetName: string;
  columns: ParsedSheetColumn[];
  rows: ParsedSheetRow[];
}

export interface SkippedImportRow {
  rowNumber: number;
  reason: string;
}

export interface ExistingClientMatchSnapshot {
  id: string;
  data: ClientRecord;
  normCnic: string;
  normMobile: string;
  normName: string;
}

export interface ExistingFamilyMatchSnapshot {
  id: string;
  familyName: string;
  normName: string;
}

export interface PreparedLoginDraft {
  departmentName: string;
  websiteUrl: string;
  loginId: string;
  password: string;
  pinCode: string;
}

export interface PlannedImportRow {
  rowNumber: number;
  action: 'create' | 'update' | 'skip';
  reason?: string;
  matchedClient?: ExistingClientMatchSnapshot;
  clientFields: {
    name: string;
    nameLower: string;
    fatherName: string;
    clientType: string;
    mobile: string;
    email: string;
    cnic: string;
    passportNumber: string;
    ntn: string;
    incNo: string;
    taxYear: string;
    address: string;
    status: ClientStatus;
    familyName: string;
    familyRole: string;
    notes: string;
  };
  resolvedExistingFamilyId?: string;
  updatePatch?: Record<string, unknown>;
  previousValues?: Record<string, unknown>;
  loginDraft: PreparedLoginDraft | null;
}

export interface ImportExecutionPlan {
  plannedRows: PlannedImportRow[];
  skippedErrors: SkippedImportRow[];
  createCount: number;
  updateCount: number;
  skipDuplicateCount: number;
  loginCount: number;
  newFamilyCount: number;
}

export interface ImportRollbackRecord {
  importBatchId: string;
  createdClientIds: string[];
  createdLoginIds: string[];
  createdFamilyIds: string[];
  affectedFamilyIds: string[];
  updatedClients: Array<{
    clientId: string;
    previousValues: Record<string, unknown>;
  }>;
}

const MAX_BATCH_OPERATIONS = 380; // Strictly below Firestore's 400-op safety threshold & 500 hard cap

/**
 * Strips spaces, dots, dashes, apostrophes, and symbols for typo-tolerant header matching.
 */
export function normalizeHeaderKey(header: string): string {
  return header.toLowerCase().replace(/[^a-z0-9]/g, '');
}

const HEADER_ALIAS_MAP: Record<string, Exclude<ImportFieldKey, 'ignore' | 'addToNotes'>> = {
  // Name
  name: 'name',
  clientname: 'name',
  fullname: 'name',

  // Father Name
  father: 'fatherName',
  fathername: 'fatherName',
  fathersname: 'fatherName',

  // Client Type
  type: 'clientType',
  clienttype: 'clientType',
  category: 'clientType',
  registrationtype: 'clientType',

  // Mobile
  mobile: 'mobile',
  mobileno: 'mobile',
  mobilenumber: 'mobile',
  phone: 'mobile',
  phonenumber: 'mobile',
  contact: 'mobile',
  contactno: 'mobile',
  cell: 'mobile',
  cellno: 'mobile',

  // Email
  email: 'email',
  emailaddress: 'email',

  // CNIC
  cnic: 'cnic',
  cnicno: 'cnic',
  cnicnumber: 'cnic',
  idcard: 'cnic',

  // Passport No
  passport: 'passportNumber',
  passportno: 'passportNumber',
  passportnumber: 'passportNumber',

  // NTN
  ntn: 'ntn',
  ntnno: 'ntn',
  ntnnumber: 'ntn',

  // INC No
  inc: 'incNo',
  incno: 'incNo',
  incnumber: 'incNo',
  incorporationno: 'incNo',

  // Tax Year
  taxyear: 'taxYear',

  // Address
  address: 'address',

  // Status
  status: 'status',

  // Family & Relation
  family: 'familyName',
  familyname: 'familyName',
  familygroup: 'familyName',
  relation: 'familyRole',
  familyrole: 'familyRole',
  relationship: 'familyRole',

  // Notes
  notes: 'notes',
  note: 'notes',
  remarks: 'notes',
  remark: 'notes',

  // Login Department / Website
  loginportalname: 'loginDepartment',
  portalname: 'loginDepartment',
  portal: 'loginDepartment',
  department: 'loginDepartment',
  departmentname: 'loginDepartment',
  websitename: 'loginDepartment',
  logindepartment: 'loginDepartment',
  loginportal: 'loginDepartment',
  deparment: 'loginDepartment',
  deartment: 'loginDepartment',
  deparmentname: 'loginDepartment',
  deartmentname: 'loginDepartment',

  // Login Link
  link: 'loginLink',
  portallink: 'loginLink',
  departmentlink: 'loginLink',
  deartmentlink: 'loginLink',
  deparmentlink: 'loginLink',
  websitelink: 'loginLink',
  url: 'loginLink',
  loginlink: 'loginLink',
  portalurl: 'loginLink',
  websiteurl: 'loginLink',

  // Login ID
  id: 'loginId',
  loginid: 'loginId',
  userid: 'loginId',
  username: 'loginId',

  // Login Password
  password: 'loginPassword',
  loginpassword: 'loginPassword',
  pass: 'loginPassword',
  pasword: 'loginPassword',
  passwrd: 'loginPassword',

  // Login PIN
  pin: 'loginPin',
  pincode: 'loginPin',
  loginpin: 'loginPin',
};

/**
 * Matches a spreadsheet header to an app field, defaulting unknown columns to "addToNotes"
 * so unrecognized data is never silently dropped.
 */
export function autoMatchHeader(
  header: string,
  takenFields: Set<ImportFieldKey>
): ImportFieldKey {
  const norm = normalizeHeaderKey(header);
  if (!norm) return 'addToNotes';

  const matched = HEADER_ALIAS_MAP[norm];
  if (!matched) {
    return 'addToNotes';
  }

  // Notes can combine multiple columns; all other fields claim first matching column
  if (matched === 'notes') {
    return 'notes';
  }
  if (takenFields.has(matched)) {
    return 'addToNotes';
  }
  takenFields.add(matched);
  return matched;
}

/**
 * Formats an integer/number cleanly as plain text without decimals or scientific notation.
 */
function numberToPlainText(num: number): string {
  if (!Number.isFinite(num)) return '';
  if (Number.isInteger(num)) {
    return num.toLocaleString('en-US', {
      useGrouping: false,
      maximumFractionDigits: 0,
    });
  }
  return num.toLocaleString('en-US', {
    useGrouping: false,
    maximumFractionDigits: 10,
  });
}

/**
 * Extracts any SheetJS cell strictly as plain text:
 * - Preserves leading zeros (e.g. mobile numbers & passwords like "0042")
 * - Converts integer numbers like 2424234 to "2424234" with no decimals or scientific notation
 */
export function extractCellAsText(cell: XLSX.CellObject | undefined): string {
  if (!cell || cell.t === 'z' || cell.t === 'e') return '';

  if (cell.t === 's') {
    return String(cell.v ?? '').trim();
  }

  if (cell.t === 'b') {
    return cell.v ? 'TRUE' : 'FALSE';
  }

  if (cell.t === 'd') {
    if (typeof cell.w === 'string' && cell.w.trim()) {
      return cell.w.trim();
    }
    if (cell.v instanceof Date && !Number.isNaN(cell.v.getTime())) {
      return cell.v.toISOString().slice(0, 10);
    }
    return String(cell.v ?? '').trim();
  }

  if (cell.t === 'n') {
    const formatted = typeof cell.w === 'string' ? cell.w.trim() : '';
    // Keep formatted string when Excel preserved leading zeros (e.g. "0042" or "03001234567")
    // or hyphenated IDs, as long as it is not scientific notation.
    if (
      formatted &&
      !/e[+-]?\d+$/i.test(formatted) &&
      (/^0\d+$/.test(formatted) || /^\d{5}-\d{7}-\d$/.test(formatted))
    ) {
      return formatted;
    }

    if (typeof cell.v === 'number') {
      return numberToPlainText(cell.v);
    }
    return formatted;
  }

  return String(cell.v ?? '').trim();
}

function columnIndexToLetter(idx: number): string {
  let n = idx;
  let result = '';
  while (n >= 0) {
    result = String.fromCharCode((n % 26) + 65) + result;
    n = Math.floor(n / 26) - 1;
  }
  return result;
}

/**
 * Reads an uploaded .xlsx, .xls, or .csv File into a SheetJS Workbook without
 * stripping leading zeros from text or numeric-looking strings.
 */
export async function readSpreadsheetWorkbook(file: File): Promise<XLSX.WorkBook> {
  const buffer = await file.arrayBuffer();
  return XLSX.read(buffer, {
    type: 'array',
    raw: true,
    cellNF: true,
    cellText: true,
  });
}

/**
 * Parses a single worksheet with horizontal headers in row 1 and vertical client rows in rows 2+.
 */
export function parseWorksheet(
  workbook: XLSX.WorkBook,
  sheetName: string
): ParsedWorksheetData {
  const ws = workbook.Sheets[sheetName];
  if (!ws || !ws['!ref']) {
    return { sheetName, columns: [], rows: [] };
  }

  const range = XLSX.utils.decode_range(ws['!ref']);
  const totalCols = range.e.c - range.s.c + 1;
  const rawRows: string[][] = [];

  for (let r = range.s.r; r <= range.e.r; r += 1) {
    const rowCells: string[] = [];
    for (let c = range.s.c; c <= range.e.c; c += 1) {
      const addr = XLSX.utils.encode_cell({ r, c });
      rowCells.push(extractCellAsText(ws[addr]));
    }
    rawRows.push(rowCells);
  }

  if (rawRows.length === 0) {
    return { sheetName, columns: [], rows: [] };
  }

  // Trim completely empty trailing rows at the end of the sheet
  let lastNonEmptyRowIndex = rawRows.length - 1;
  while (
    lastNonEmptyRowIndex > 0 &&
    rawRows[lastNonEmptyRowIndex].every((val) => val.trim() === '')
  ) {
    lastNonEmptyRowIndex -= 1;
  }

  const headerRow = rawRows[0];
  const dataRawRows = rawRows.slice(1, lastNonEmptyRowIndex + 1);

  // Keep every column that has either a header or at least one non-empty data cell
  const activeColIndices: number[] = [];
  for (let colIdx = 0; colIdx < totalCols; colIdx += 1) {
    const hasHeader = (headerRow[colIdx] || '').trim() !== '';
    const hasAnyValue = dataRawRows.some((r) => (r[colIdx] || '').trim() !== '');
    if (hasHeader || hasAnyValue) {
      activeColIndices.push(colIdx);
    }
  }

  const takenFields = new Set<ImportFieldKey>();
  const columns: ParsedSheetColumn[] = activeColIndices.map((colIdx) => {
    const rawHeader = (headerRow[colIdx] || '').trim();
    const header = rawHeader || `Column ${columnIndexToLetter(colIdx)}`;
    const sampleValue =
      dataRawRows.map((r) => (r[colIdx] || '').trim()).find((v) => v !== '') || '';
    const mappedField = rawHeader ? autoMatchHeader(rawHeader, takenFields) : 'addToNotes';

    return {
      colIndex: colIdx,
      header,
      sampleValue,
      mappedField,
    };
  });

  const rows: ParsedSheetRow[] = dataRawRows.map((rawCells, idx) => ({
    rowNumber: range.s.r + idx + 2, // 1-based Excel row index (Row 2 is first data row)
    cells: activeColIndices.map((colIdx) => rawCells[colIdx] || ''),
  }));

  return {
    sheetName,
    columns,
    rows,
  };
}

function normalizeCnicForMatch(value: string): string {
  return value.replace(/[\s-]/g, '').trim().toLowerCase();
}

function normalizeMobileForMatch(value: string): string {
  return value.replace(/[\s\-()]/g, '').trim().toLowerCase();
}

function normalizeNameForMatch(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, ' ');
}

function normalizeStatusValue(rawStatus: string): ClientStatus {
  const clean = rawStatus.trim().toLowerCase();
  const found = CLIENT_STATUS_OPTIONS.find((opt) => opt.toLowerCase() === clean);
  return found || 'Active';
}

function normalizeFamilyRoleValue(rawRole: string): string {
  const clean = rawRole.trim().slice(0, 40);
  if (!clean) return '';
  const lower = clean.toLowerCase();
  const matched = FAMILY_ROLE_OPTIONS.find((opt) => opt.toLowerCase() === lower);
  return matched || clean;
}

function normalizeImportedCnic(rawCnic: string): string {
  const clean = rawCnic.trim();
  if (!clean) return '';
  const digits = clean.replace(/\D/g, '');
  if (digits.length === 13) {
    return formatCnicInput(digits);
  }
  return clean;
}

/**
 * Fetches existing client records from Firestore in bounded paginated batches so
 * duplicate detection checks the full directory rather than only the first 25 rows.
 */
export async function fetchExistingClientsForDuplicateCheck(): Promise<
  ExistingClientMatchSnapshot[]
> {
  const results: ExistingClientMatchSnapshot[] = [];
  let lastDoc: QueryDocumentSnapshot<DocumentData> | null = null;
  const BATCH_LIMIT = 500;

  while (true) {
    const clientsQuery: Query<DocumentData> = lastDoc
      ? query(
          collection(db, 'clients'),
          orderBy(documentId()),
          startAfter(lastDoc),
          limit(BATCH_LIMIT)
        )
      : query(collection(db, 'clients'), orderBy(documentId()), limit(BATCH_LIMIT));

    const snap: QuerySnapshot<DocumentData> = await getDocs(clientsQuery);
    if (snap.empty) break;

    for (const docSnap of snap.docs) {
      const data = {
        id: docSnap.id,
        ...(docSnap.data() as Omit<ClientRecord, 'id'>),
      };
      results.push({
        id: docSnap.id,
        data,
        normCnic: normalizeCnicForMatch(data.cnic || ''),
        normMobile: normalizeMobileForMatch(data.mobile || ''),
        normName: normalizeNameForMatch(data.nameLower || data.name || ''),
      });
    }

    if (snap.docs.length < BATCH_LIMIT) break;
    lastDoc = snap.docs[snap.docs.length - 1];
  }

  return results;
}

/**
 * Fetches existing familyGroups so imported rows sharing a Family name link to the existing group.
 */
export async function fetchExistingFamiliesForImport(): Promise<
  ExistingFamilyMatchSnapshot[]
> {
  try {
    const snap = await getDocs(collection(db, 'familyGroups'));
    return snap.docs
      .map((docSnap) => {
        const data = docSnap.data() as Omit<FamilyGroupRecord, 'id'>;
        const familyName = String(data.familyName || '').trim();
        return {
          id: docSnap.id,
          familyName,
          normName: normalizeNameForMatch(familyName),
        };
      })
      .filter((f) => Boolean(f.normName));
  } catch {
    return [];
  }
}

/**
 * Builds the strict 1-row = 1-client import plan:
 * - Never merges or groups rows inside the Excel sheet
 * - Skips only fully empty rows or rows without a Name (recording row numbers)
 * - Duplicate match against existing Firestore clients requires CNIC match OR (Mobile AND Name) match
 * - Links rows sharing identical Family text into the same familyGroups document
 */
export function buildImportPlan(params: {
  columns: ParsedSheetColumn[];
  rows: ParsedSheetRow[];
  existingClients: ExistingClientMatchSnapshot[];
  existingFamilies?: ExistingFamilyMatchSnapshot[];
  duplicateMode: DuplicateHandlingMode;
  canAddLogins: boolean;
}): ImportExecutionPlan {
  const {
    columns,
    rows,
    existingClients,
    existingFamilies = [],
    duplicateMode,
    canAddLogins,
  } = params;

  const familyByNormName = new Map<string, ExistingFamilyMatchSnapshot>();
  for (const fam of existingFamilies) {
    if (fam.normName && !familyByNormName.has(fam.normName)) {
      familyByNormName.set(fam.normName, fam);
    }
  }
  const pendingNewFamilyNormNames = new Set<string>();

  const byCnic = new Map<string, ExistingClientMatchSnapshot>();
  const byMobileAndName = new Map<string, ExistingClientMatchSnapshot>();

  for (const existing of existingClients) {
    if (existing.normCnic && !byCnic.has(existing.normCnic)) {
      byCnic.set(existing.normCnic, existing);
    }
    if (existing.normMobile && existing.normName) {
      const composite = `${existing.normMobile}::${existing.normName}`;
      if (!byMobileAndName.has(composite)) {
        byMobileAndName.set(composite, existing);
      }
    }
  }

  const plannedRows: PlannedImportRow[] = [];
  const skippedErrors: SkippedImportRow[] = [];

  let createCount = 0;
  let updateCount = 0;
  let skipDuplicateCount = 0;
  let loginCount = 0;

  for (const row of rows) {
    const isCompletelyEmpty = row.cells.every((val) => val.trim() === '');
    if (isCompletelyEmpty) {
      skippedErrors.push({
        rowNumber: row.rowNumber,
        reason: 'Empty row skipped',
      });
      continue;
    }

    const mapped: Partial<Record<Exclude<ImportFieldKey, 'ignore' | 'addToNotes'>, string>> =
      {};
    const noteLines: string[] = [];

    columns.forEach((col, colPos) => {
      const cellVal = (row.cells[colPos] || '').trim();
      if (!cellVal || col.mappedField === 'ignore') return;

      if (col.mappedField === 'addToNotes') {
        noteLines.push(`${col.header}: ${cellVal}`);
        return;
      }

      if (col.mappedField === 'notes') {
        noteLines.unshift(cellVal);
        return;
      }

      if (!mapped[col.mappedField]) {
        mapped[col.mappedField] = cellVal;
      }
    });

    const cleanName = (mapped.name || '').trim().slice(0, 120);
    if (!cleanName) {
      skippedErrors.push({
        rowNumber: row.rowNumber,
        reason: 'Missing Name',
      });
      continue;
    }

    const cleanCnic = normalizeImportedCnic(mapped.cnic || '').slice(0, 20);
    const cleanMobile = (mapped.mobile || '').trim().slice(0, 30);
    const cleanEmail = (mapped.email || '').trim().toLowerCase().slice(0, 254);
    const cleanPassport = (mapped.passportNumber || '').trim().toUpperCase().slice(0, 40);
    const cleanFamilyName = (mapped.familyName || '').trim().slice(0, 100);
    const cleanFamilyRole = cleanFamilyName
      ? normalizeFamilyRoleValue(mapped.familyRole || '')
      : '';
    const cleanNotes = noteLines.join('\n').slice(0, 2000);

    const normFamilyKey = cleanFamilyName ? normalizeNameForMatch(cleanFamilyName) : '';
    const existingFamilyMatch = normFamilyKey
      ? familyByNormName.get(normFamilyKey)
      : undefined;

    const clientFields = {
      name: cleanName,
      nameLower: cleanName.toLowerCase(),
      fatherName: (mapped.fatherName || '').trim().slice(0, 120),
      clientType: (mapped.clientType || '').trim().slice(0, 80),
      mobile: cleanMobile,
      email: cleanEmail,
      cnic: cleanCnic,
      passportNumber: cleanPassport,
      ntn: (mapped.ntn || '').trim().slice(0, 40),
      incNo: (mapped.incNo || '').trim().slice(0, 60),
      taxYear: (mapped.taxYear || '').trim().slice(0, 30),
      address: (mapped.address || '').trim().slice(0, 500),
      status: normalizeStatusValue(mapped.status || ''),
      familyName: existingFamilyMatch ? existingFamilyMatch.familyName : cleanFamilyName,
      familyRole: cleanFamilyRole,
      notes: cleanNotes,
    };

    const rawDept = (mapped.loginDepartment || '').trim().slice(0, 120);
    const rawLink = (mapped.loginLink || '').trim().slice(0, 500);
    const rawLoginId = (mapped.loginId || '').trim().slice(0, 160);
    const rawPassword = (mapped.loginPassword || '').slice(0, 200);
    const rawPin = (mapped.loginPin || '').slice(0, 60);

    const hasLoginData = Boolean(rawDept || rawLoginId || rawPassword);
    let loginDraft: PreparedLoginDraft | null = null;

    if (hasLoginData && canAddLogins) {
      const safeLink = normalizeSafeUrl(rawLink);
      let derivedDept = rawDept;
      if (!derivedDept && safeLink) {
        try {
          derivedDept = new URL(safeLink).hostname;
        } catch {
          derivedDept = '';
        }
      }
      loginDraft = {
        departmentName: derivedDept || 'Portal Login',
        websiteUrl: safeLink,
        loginId: rawLoginId,
        password: rawPassword,
        pinCode: rawPin,
      };
    }

    // Duplicate check against existing Firestore clients ONLY:
    // Match by CNIC, or by Mobile AND Name together (Name alone is NOT a duplicate).
    const rowNormCnic = normalizeCnicForMatch(cleanCnic);
    const rowNormMobile = normalizeMobileForMatch(cleanMobile);
    const rowNormName = normalizeNameForMatch(cleanName);

    let matchedClient: ExistingClientMatchSnapshot | undefined;
    let duplicateReason = '';

    if (rowNormCnic && byCnic.has(rowNormCnic)) {
      matchedClient = byCnic.get(rowNormCnic);
      duplicateReason = 'Matches existing CNIC';
    } else if (rowNormMobile && rowNormName) {
      const composite = `${rowNormMobile}::${rowNormName}`;
      if (byMobileAndName.has(composite)) {
        matchedClient = byMobileAndName.get(composite);
        duplicateReason = 'Matches existing Mobile + Name';
      }
    }

    if (matchedClient && duplicateMode === 'skip') {
      skipDuplicateCount += 1;
      plannedRows.push({
        rowNumber: row.rowNumber,
        action: 'skip',
        reason: duplicateReason,
        matchedClient,
        clientFields,
        loginDraft,
      });
      continue;
    }

    if (matchedClient && duplicateMode === 'update_empty') {
      const patch: Record<string, unknown> = {};
      const previousValues: Record<string, unknown> = {};
      const existingData = matchedClient.data;

      const fillIfEmpty = (
        key: keyof ClientRecord & keyof typeof clientFields,
        value: string
      ) => {
        const current = String(existingData[key] ?? '').trim();
        if (!current && value) {
          patch[key] = value;
          previousValues[key] = existingData[key] ?? '';
        }
      };

      fillIfEmpty('fatherName', clientFields.fatherName);
      fillIfEmpty('clientType', clientFields.clientType);
      fillIfEmpty('mobile', clientFields.mobile);
      fillIfEmpty('email', clientFields.email);
      fillIfEmpty('cnic', clientFields.cnic);
      fillIfEmpty('passportNumber', clientFields.passportNumber);
      fillIfEmpty('ntn', clientFields.ntn);
      fillIfEmpty('incNo', clientFields.incNo);
      fillIfEmpty('taxYear', clientFields.taxYear);
      fillIfEmpty('address', clientFields.address);
      fillIfEmpty('notes', clientFields.notes);

      const wantsFamilyLink =
        !String(existingData.familyId || '').trim() && Boolean(clientFields.familyName);
      if (wantsFamilyLink) {
        previousValues.familyId = '';
        previousValues.familyRole = existingData.familyRole ?? '';
        patch.familyRole = clientFields.familyRole;
        if (normFamilyKey && !existingFamilyMatch) {
          pendingNewFamilyNormNames.add(normFamilyKey);
        }
      }

      if (loginDraft) {
        const prevCount =
          typeof existingData.loginCount === 'number' ? existingData.loginCount : 0;
        const prevDepts = Array.isArray(existingData.loginDepartments)
          ? [...existingData.loginDepartments]
          : [];
        const nextDepts = [...prevDepts];
        if (
          loginDraft.departmentName &&
          !nextDepts.includes(loginDraft.departmentName) &&
          nextDepts.length < 5
        ) {
          nextDepts.push(loginDraft.departmentName);
        }

        previousValues.loginCount = existingData.loginCount ?? 0;
        previousValues.loginDepartments = prevDepts;
        patch.loginCount = prevCount + 1;
        patch.loginDepartments = nextDepts;
      }

      if (Object.keys(patch).length === 0 && !wantsFamilyLink && !loginDraft) {
        skipDuplicateCount += 1;
        plannedRows.push({
          rowNumber: row.rowNumber,
          action: 'skip',
          reason: `${duplicateReason} (no empty fields to update)`,
          matchedClient,
          clientFields,
          loginDraft: null,
        });
        continue;
      }

      updateCount += 1;
      if (loginDraft) loginCount += 1;

      plannedRows.push({
        rowNumber: row.rowNumber,
        action: 'update',
        reason: duplicateReason,
        matchedClient,
        clientFields,
        resolvedExistingFamilyId: wantsFamilyLink ? existingFamilyMatch?.id : undefined,
        updatePatch: patch,
        previousValues,
        loginDraft,
      });
      continue;
    }

    // Default / Create anyway -> create a separate client profile (+ optional login)
    createCount += 1;
    if (loginDraft) loginCount += 1;
    if (normFamilyKey && !existingFamilyMatch) {
      pendingNewFamilyNormNames.add(normFamilyKey);
    }

    plannedRows.push({
      rowNumber: row.rowNumber,
      action: 'create',
      clientFields,
      resolvedExistingFamilyId: existingFamilyMatch?.id,
      loginDraft,
    });
  }

  return {
    plannedRows,
    skippedErrors,
    createCount,
    updateCount,
    skipDuplicateCount,
    loginCount,
    newFamilyCount: pendingNewFamilyNormNames.size,
  };
}

/**
 * Commits the import plan to Firestore in batches strictly under 400 operations,
 * stamps importBatchId on every created record, writes ONE activityLog summary,
 * and returns rollback metadata for the Undo action.
 */
export async function executeClientImportBatch(params: {
  plan: ImportExecutionPlan;
  fileName: string;
  currentUserEmail: string;
  onProgress?: (completed: number, total: number) => void;
}): Promise<ImportRollbackRecord> {
  const { plan, fileName, currentUserEmail, onProgress } = params;
  const emailLower = currentUserEmail.toLowerCase();
  const importBatchId = `imp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  const activeRows = plan.plannedRows.filter((r) => r.action !== 'skip');
  const createdClientIds: string[] = [];
  const createdLoginIds: string[] = [];
  const createdFamilyIds: string[] = [];
  const affectedFamilyIds = new Set<string>();
  const updatedClients: Array<{
    clientId: string;
    previousValues: Record<string, unknown>;
  }> = [];

  // Map normalized family name -> familyId (existing or newly generated)
  const resolvedFamilyIdByNorm = new Map<string, string>();
  const newFamiliesToCreate: Array<{ id: string; familyName: string }> = [];

  for (const row of activeRows) {
    const famName = row.clientFields.familyName.trim();
    if (!famName) continue;
    const normFam = normalizeNameForMatch(famName);
    if (row.resolvedExistingFamilyId) {
      resolvedFamilyIdByNorm.set(normFam, row.resolvedExistingFamilyId);
    } else if (!resolvedFamilyIdByNorm.has(normFam)) {
      const famRef = doc(collection(db, 'familyGroups'));
      resolvedFamilyIdByNorm.set(normFam, famRef.id);
      newFamiliesToCreate.push({ id: famRef.id, familyName: famName });
      createdFamilyIds.push(famRef.id);
    }
  }

  let batch = writeBatch(db);
  let opsInBatch = 0;

  const flushBatch = async () => {
    if (opsInBatch === 0) return;
    await batch.commit();
    batch = writeBatch(db);
    opsInBatch = 0;
  };

  // Create any new familyGroups documents first
  for (const fam of newFamiliesToCreate) {
    if (opsInBatch + 1 > MAX_BATCH_OPERATIONS) {
      await flushBatch();
    }
    batch.set(doc(db, 'familyGroups', fam.id), {
      familyName: fam.familyName,
      memberCount: 0,
      importBatchId,
      createdAt: serverTimestamp(),
      createdBy: emailLower,
      updatedAt: serverTimestamp(),
      updatedBy: emailLower,
    });
    opsInBatch += 1;
  }

  for (let idx = 0; idx < activeRows.length; idx += 1) {
    const row = activeRows[idx];
    const famName = row.clientFields.familyName.trim();
    const assignedFamilyId = famName
      ? resolvedFamilyIdByNorm.get(normalizeNameForMatch(famName)) || ''
      : '';

    const opsNeeded =
      (row.action === 'create' || (row.action === 'update' && row.updatePatch) ? 1 : 0) +
      (row.loginDraft ? 1 : 0);

    // Keep each row's client + login writes together and strictly under 400 ops/batch
    if (opsInBatch + opsNeeded > MAX_BATCH_OPERATIONS) {
      await flushBatch();
      onProgress?.(idx, activeRows.length);
    }

    let targetClientId = '';

    if (row.action === 'create') {
      const clientRef = doc(collection(db, 'clients'));
      targetClientId = clientRef.id;
      createdClientIds.push(targetClientId);
      if (assignedFamilyId) {
        affectedFamilyIds.add(assignedFamilyId);
      }

      batch.set(clientRef, {
        name: row.clientFields.name,
        nameLower: row.clientFields.nameLower,
        fatherName: row.clientFields.fatherName,
        mobile: row.clientFields.mobile,
        email: row.clientFields.email,
        address: row.clientFields.address,
        cnic: row.clientFields.cnic,
        cnicIssueDate: '',
        cnicExpiryDate: '',
        passportNumber: row.clientFields.passportNumber,
        passportIssueDate: '',
        passportExpiryDate: '',
        ntn: row.clientFields.ntn,
        incNo: row.clientFields.incNo,
        taxYear: row.clientFields.taxYear,
        incDate: '',
        registrationDate: '',
        taxFilingDate: '',
        photoData: '',
        clientType: row.clientFields.clientType,
        status: row.clientFields.status,
        familyId: assignedFamilyId,
        familyRole: assignedFamilyId ? row.clientFields.familyRole : '',
        notes: row.clientFields.notes,
        loginCount: row.loginDraft ? 1 : 0,
        loginDepartments: row.loginDraft ? [row.loginDraft.departmentName] : [],
        importBatchId,
        createdAt: serverTimestamp(),
        createdBy: emailLower,
        updatedAt: serverTimestamp(),
        updatedBy: emailLower,
      });
      opsInBatch += 1;
    } else if (row.action === 'update' && row.matchedClient) {
      targetClientId = row.matchedClient.id;
      const patchToWrite: Record<string, unknown> = { ...(row.updatePatch || {}) };
      if (
        !String(row.matchedClient.data.familyId || '').trim() &&
        assignedFamilyId
      ) {
        patchToWrite.familyId = assignedFamilyId;
        patchToWrite.familyRole = row.clientFields.familyRole;
        affectedFamilyIds.add(assignedFamilyId);
      }
      if (Object.keys(patchToWrite).length > 0) {
        batch.update(doc(db, 'clients', targetClientId), {
          ...patchToWrite,
          updatedAt: serverTimestamp(),
          updatedBy: emailLower,
        });
        opsInBatch += 1;
        updatedClients.push({
          clientId: targetClientId,
          previousValues: row.previousValues || {},
        });
      }
    }

    if (row.loginDraft && targetClientId) {
      const loginRef = doc(collection(db, 'portalLogins'));
      createdLoginIds.push(loginRef.id);

      batch.set(loginRef, {
        clientId: targetClientId,
        clientName: row.clientFields.name,
        departmentName: row.loginDraft.departmentName,
        websiteUrl: row.loginDraft.websiteUrl,
        loginId: row.loginDraft.loginId,
        password: row.loginDraft.password,
        pinCode: row.loginDraft.pinCode,
        notes: '',
        importBatchId,
        createdAt: serverTimestamp(),
        createdBy: emailLower,
        updatedAt: serverTimestamp(),
        updatedBy: emailLower,
      });
      opsInBatch += 1;
    }
  }

  await flushBatch();
  onProgress?.(activeRows.length, activeRows.length);

  // Sync memberCount on every created or touched family group
  const affectedFamilyIdList = Array.from(affectedFamilyIds);
  if (affectedFamilyIdList.length > 0) {
    await Promise.all(
      affectedFamilyIdList.map((famId) =>
        syncFamilyMemberCount(famId, emailLower).catch(() => undefined)
      )
    );
  }

  // Single audit entry for the entire import batch (never logs passwords or PINs)
  await logClientActivity({
    userEmail: emailLower,
    action: 'imported_clients',
    targetId: importBatchId,
    details: `Imported ${plan.createCount} created, ${plan.updateCount} updated clients, ${plan.loginCount} portal logins, and ${createdFamilyIds.length} family groups from "${fileName}" (batch ${importBatchId})`,
  });

  return {
    importBatchId,
    createdClientIds,
    createdLoginIds,
    createdFamilyIds,
    affectedFamilyIds: affectedFamilyIdList,
    updatedClients,
  };
}

/**
 * Reverts an Excel import batch by deleting all created portalLogins, clients,
 * and created familyGroups, restoring previous values on updated clients, and
 * re-syncing memberCount on pre-existing families.
 */
export async function undoClientImportBatch(params: {
  rollback: ImportRollbackRecord;
  currentUserEmail: string;
}): Promise<void> {
  const { rollback, currentUserEmail } = params;
  const emailLower = currentUserEmail.toLowerCase();

  let batch = writeBatch(db);
  let opsInBatch = 0;

  const commitIfFull = async () => {
    if (opsInBatch >= MAX_BATCH_OPERATIONS) {
      await batch.commit();
      batch = writeBatch(db);
      opsInBatch = 0;
    }
  };

  for (const loginId of rollback.createdLoginIds) {
    await commitIfFull();
    batch.delete(doc(db, 'portalLogins', loginId));
    opsInBatch += 1;
  }

  for (const clientId of rollback.createdClientIds) {
    await commitIfFull();
    batch.delete(doc(db, 'clients', clientId));
    opsInBatch += 1;
  }

  for (const famId of rollback.createdFamilyIds || []) {
    await commitIfFull();
    batch.delete(doc(db, 'familyGroups', famId));
    opsInBatch += 1;
  }

  for (const entry of rollback.updatedClients) {
    if (Object.keys(entry.previousValues).length === 0) continue;
    await commitIfFull();
    batch.update(doc(db, 'clients', entry.clientId), {
      ...entry.previousValues,
      updatedAt: serverTimestamp(),
      updatedBy: emailLower,
    });
    opsInBatch += 1;
  }

  if (opsInBatch > 0) {
    await batch.commit();
  }

  const createdFamilySet = new Set(rollback.createdFamilyIds || []);
  const remainingAffectedFamilies = (rollback.affectedFamilyIds || []).filter(
    (famId) => !createdFamilySet.has(famId)
  );
  if (remainingAffectedFamilies.length > 0) {
    await Promise.all(
      remainingAffectedFamilies.map((famId) =>
        syncFamilyMemberCount(famId, emailLower).catch(() => undefined)
      )
    );
  }

  await logClientActivity({
    userEmail: emailLower,
    action: 'undid_client_import',
    targetId: rollback.importBatchId,
    details: `Undid client import batch ${rollback.importBatchId} (${rollback.createdClientIds.length} clients, ${rollback.createdLoginIds.length} logins removed)`,
  });
}
