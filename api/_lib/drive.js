import { google } from 'googleapis';

const ROOT_FOLDER_NAME = 'Global Ties Files';
const FOLDER_MIME_TYPE = 'application/vnd.google-apps.folder';
const VALID_CLIENT_ID_REGEX = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_FOLDER_CACHE = 1000;
const MAX_NAME_LENGTH = 80;

const EXTENSION_BY_MIME = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'application/pdf': '.pdf',
};

let cachedRootFolderId = null;
let pendingRootFolderPromise = null;

// Cache folder IDs keyed by `${parentId}::${folderName}` and deduplicate concurrent lookups
const folderIdCache = new Map();
const pendingFolderPromises = new Map();

// Serialize name-check + upload per target category folder to prevent race-condition duplicates
const folderUploadQueues = new Map();

function escapeDriveQueryValue(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/**
 * Removes forbidden file/folder characters (/ \ : * ? " < > |) and control characters,
 * collapses whitespace, and trims to at most `maxLen` characters (default 80).
 */
export function sanitizeDriveName(rawValue, maxLen = MAX_NAME_LENGTH) {
  const cleaned = String(rawValue || '')
    .replace(/[\/\\:*?"<>|\x00-\x1F\x7F]+/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^\.+/, '')
    .trim();

  if (!cleaned) return '';
  return cleaned.slice(0, maxLen).trim();
}

/**
 * Resolves the category subfolder name inside a client folder.
 * "CNIC - Front" and "CNIC - Back" both map to the "CNIC" subfolder.
 */
export function resolveCategoryFolderName(rawCategory) {
  const cleaned = sanitizeDriveName(rawCategory, MAX_NAME_LENGTH);
  if (!cleaned) return 'Other';

  const lower = cleaned.toLowerCase();
  if (
    lower === 'cnic - front' ||
    lower === 'cnic - back' ||
    lower === 'cnic front' ||
    lower === 'cnic back' ||
    lower === 'cnic'
  ) {
    return 'CNIC';
  }

  return cleaned;
}

/**
 * Resolves the base file name (without extension) from the category.
 * e.g. "CNIC - Front" -> "CNIC Front", "Passport" -> "Passport".
 */
export function resolveCategoryFileStem(rawCategory) {
  const cleaned = sanitizeDriveName(rawCategory, MAX_NAME_LENGTH);
  if (!cleaned) return 'Document';

  const lower = cleaned.toLowerCase();
  if (lower === 'cnic - front' || lower === 'cnic front') {
    return 'CNIC Front';
  }
  if (lower === 'cnic - back' || lower === 'cnic back') {
    return 'CNIC Back';
  }

  return cleaned;
}

/**
 * Builds the client folder name "<Client Name> - <first 6 chars of clientId>", trimmed to 80 chars.
 */
export function buildClientFolderName(clientName, clientId) {
  const shortId = String(clientId || '').slice(0, 6);
  const suffix = ` - ${shortId}`;
  const maxClientNameLen = Math.max(1, MAX_NAME_LENGTH - suffix.length);
  const safeClientName = sanitizeDriveName(clientName, maxClientNameLen) || 'Client';
  return `${safeClientName}${suffix}`;
}

/**
 * Returns an authenticated Google Drive v3 client using the configured OAuth2 refresh token.
 * Files created with drive.file scope are private to this app and never shared publicly.
 */
export function getDriveClient() {
  const clientId = (process.env.GOOGLE_CLIENT_ID || '').trim();
  const clientSecret = (process.env.GOOGLE_CLIENT_SECRET || '').trim();
  const refreshToken = (process.env.GOOGLE_REFRESH_TOKEN || '').trim();

  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error('Missing Google Drive OAuth server configuration.');
  }

  const oauth2Client = new google.auth.OAuth2(clientId, clientSecret);
  oauth2Client.setCredentials({ refresh_token: refreshToken });

  return google.drive({ version: 'v3', auth: oauth2Client });
}

export function clearDriveFolderCache() {
  cachedRootFolderId = null;
  folderIdCache.clear();
}

/**
 * Finds the app-owned "Global Ties Files" root folder or creates it if none exists.
 * Cached in memory across warm invocations and deduplicated across concurrent calls.
 */
export async function getRootFolderId() {
  if (cachedRootFolderId) {
    return cachedRootFolderId;
  }

  if (pendingRootFolderPromise) {
    return pendingRootFolderPromise;
  }

  pendingRootFolderPromise = (async () => {
    const drive = getDriveClient();
    const listRes = await drive.files.list({
      q: `name = '${escapeDriveQueryValue(
        ROOT_FOLDER_NAME
      )}' and mimeType = '${FOLDER_MIME_TYPE}' and trashed = false`,
      fields: 'files(id, name)',
      pageSize: 1,
      spaces: 'drive',
    });

    const existingId = listRes.data?.files?.[0]?.id;
    if (existingId) {
      cachedRootFolderId = existingId;
      return existingId;
    }

    const createRes = await drive.files.create({
      requestBody: {
        name: ROOT_FOLDER_NAME,
        mimeType: FOLDER_MIME_TYPE,
      },
      fields: 'id',
    });

    const createdId = createRes.data?.id;
    if (!createdId) {
      throw new Error('Failed to create root Drive folder.');
    }

    cachedRootFolderId = createdId;
    return createdId;
  })();

  try {
    return await pendingRootFolderPromise;
  } finally {
    pendingRootFolderPromise = null;
  }
}

/**
 * Finds or creates a subfolder with `folderName` directly under `parentId`.
 * Deduplicates concurrent lookups and caches folder IDs in memory.
 */
async function findOrCreateSubfolder(parentId, folderName) {
  const cacheKey = `${parentId}::${folderName}`;
  const cached = folderIdCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const pending = pendingFolderPromises.get(cacheKey);
  if (pending) {
    return pending;
  }

  const task = (async () => {
    const drive = getDriveClient();
    const listRes = await drive.files.list({
      q: `name = '${escapeDriveQueryValue(
        folderName
      )}' and mimeType = '${FOLDER_MIME_TYPE}' and '${escapeDriveQueryValue(
        parentId
      )}' in parents and trashed = false`,
      fields: 'files(id, name)',
      pageSize: 1,
      spaces: 'drive',
    });

    const existingId = listRes.data?.files?.[0]?.id;
    if (existingId) {
      if (folderIdCache.size >= MAX_FOLDER_CACHE) {
        folderIdCache.clear();
      }
      folderIdCache.set(cacheKey, existingId);
      return existingId;
    }

    const createRes = await drive.files.create({
      requestBody: {
        name: folderName,
        mimeType: FOLDER_MIME_TYPE,
        parents: [parentId],
      },
      fields: 'id',
    });

    const createdId = createRes.data?.id;
    if (!createdId) {
      throw new Error('Failed to create Drive subfolder.');
    }

    if (folderIdCache.size >= MAX_FOLDER_CACHE) {
      folderIdCache.clear();
    }
    folderIdCache.set(cacheKey, createdId);
    return createdId;
  })();

  pendingFolderPromises.set(cacheKey, task);
  try {
    return await task;
  } finally {
    pendingFolderPromises.delete(cacheKey);
  }
}

/**
 * Finds or creates the client folder ("<Client Name> - <first 6 of clientId>")
 * and the category subfolder inside it under "Global Ties Files".
 */
export async function getCategoryFolderId(clientId, clientName, category) {
  if (typeof clientId !== 'string' || !VALID_CLIENT_ID_REGEX.test(clientId)) {
    throw new Error('Invalid client identifier.');
  }

  const rootFolderId = await getRootFolderId();
  const clientFolderName = buildClientFolderName(clientName, clientId);
  const clientFolderId = await findOrCreateSubfolder(rootFolderId, clientFolderName);

  const categoryFolderName = resolveCategoryFolderName(category);
  return findOrCreateSubfolder(clientFolderId, categoryFolderName);
}

/**
 * Lists existing non-trashed file names inside `folderId` and returns a unique
 * category-based filename such as "Passport.pdf" or "Passport (2).pdf".
 */
export async function resolveUniqueCategoryFileName(folderId, category, mimeType) {
  const drive = getDriveClient();
  const ext = EXTENSION_BY_MIME[mimeType] || '';
  const rawStem = resolveCategoryFileStem(category);
  const maxStemLen = Math.max(1, MAX_NAME_LENGTH - ext.length);
  const baseStem = sanitizeDriveName(rawStem, maxStemLen) || 'Document';

  const existingLower = new Set();
  let pageToken;

  do {
    const res = await drive.files.list({
      q: `'${escapeDriveQueryValue(
        folderId
      )}' in parents and mimeType != '${FOLDER_MIME_TYPE}' and trashed = false`,
      fields: 'nextPageToken, files(name)',
      pageSize: 1000,
      pageToken,
      spaces: 'drive',
    });

    const files = res.data?.files;
    if (Array.isArray(files)) {
      for (const f of files) {
        if (typeof f?.name === 'string' && f.name) {
          existingLower.add(f.name.toLowerCase());
        }
      }
    }

    pageToken = res.data?.nextPageToken || undefined;
  } while (pageToken);

  const primaryName = `${baseStem}${ext}`;
  if (!existingLower.has(primaryName.toLowerCase())) {
    return primaryName;
  }

  let counter = 2;
  while (true) {
    const suffix = ` (${counter})`;
    const trimmedStem =
      baseStem.slice(0, Math.max(1, MAX_NAME_LENGTH - ext.length - suffix.length)).trim() ||
      'Doc';
    const candidate = `${trimmedStem}${suffix}${ext}`;
    if (!existingLower.has(candidate.toLowerCase())) {
      return candidate;
    }
    counter += 1;
  }
}

/**
 * Runs a folder-scoped async operation sequentially per `folderId` so concurrent
 * uploads to the same folder always check existing names in order without collisions.
 */
export async function runWithFolderLock(folderId, taskFn) {
  const previous = folderUploadQueues.get(folderId) || Promise.resolve();
  const next = previous.catch(() => undefined).then(taskFn);
  folderUploadQueues.set(folderId, next);

  try {
    return await next;
  } finally {
    if (folderUploadQueues.get(folderId) === next) {
      folderUploadQueues.delete(folderId);
    }
  }
}
