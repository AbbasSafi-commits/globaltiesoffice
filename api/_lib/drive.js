import { google } from 'googleapis';

const ROOT_FOLDER_NAME = 'Global Ties Files';
const FOLDER_MIME_TYPE = 'application/vnd.google-apps.folder';
const VALID_ID_REGEX = /^[A-Za-z0-9_-]{1,128}$/;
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
 * Builds the family folder name "<Family Name> - <first 6 chars of familyId>", trimmed to 80 chars.
 */
export function buildFamilyFolderName(familyName, familyId) {
  const shortId = String(familyId || '').slice(0, 6);
  const suffix = ` - ${shortId}`;
  const maxFamilyNameLen = Math.max(1, MAX_NAME_LENGTH - suffix.length);
  const safeFamilyName = sanitizeDriveName(familyName, maxFamilyNameLen) || 'Family';
  return `${safeFamilyName}${suffix}`;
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
 * Finds the app-owned "Global Ties Files" root folder without creating it.
 */
async function findExistingRootFolderId() {
  if (cachedRootFolderId) {
    return cachedRootFolderId;
  }

  const drive = getDriveClient();
  const listRes = await drive.files.list({
    q: `name = '${escapeDriveQueryValue(
      ROOT_FOLDER_NAME
    )}' and mimeType = '${FOLDER_MIME_TYPE}' and trashed = false`,
    fields: 'files(id, name)',
    pageSize: 1,
    spaces: 'drive',
  });

  const existingId = listRes.data?.files?.[0]?.id || null;
  if (existingId) {
    cachedRootFolderId = existingId;
  }
  return existingId;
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
    const existingId = await findExistingRootFolderId();
    if (existingId) {
      return existingId;
    }

    const drive = getDriveClient();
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
 * Resolves the parent folder for a client folder:
 * Root ("Global Ties Files") -> optional Branch Folder -> optional Family Folder.
 */
async function getClientParentFolderId(familyId, familyName, branchFolderName = '') {
  const rootFolderId = await getRootFolderId();
  const cleanBranchName = sanitizeDriveName(branchFolderName, MAX_NAME_LENGTH);
  const baseFolderId = cleanBranchName
    ? await findOrCreateSubfolder(rootFolderId, cleanBranchName)
    : rootFolderId;

  if (familyId && familyName) {
    if (!VALID_ID_REGEX.test(familyId)) {
      throw new Error('Invalid family identifier.');
    }
    const familyFolderName = buildFamilyFolderName(familyName, familyId);
    return findOrCreateSubfolder(baseFolderId, familyFolderName);
  }
  return baseFolderId;
}

/**
 * Finds or creates:
 * - Root: "Global Ties Files"
 * - Optional Branch Folder: "<branchDriveFolderName>"
 * - Optional Family Folder: "<Family Name> - <first 6 of familyId>"
 * - Client Folder: "<Client Name> - <first 6 of clientId>"
 * - Category Subfolder: "<Category>"
 */
export async function getCategoryFolderId(
  clientId,
  clientName,
  category,
  familyId = '',
  familyName = '',
  branchFolderName = ''
) {
  if (typeof clientId !== 'string' || !VALID_ID_REGEX.test(clientId)) {
    throw new Error('Invalid client identifier.');
  }

  const parentFolderId = await getClientParentFolderId(
    familyId,
    familyName,
    branchFolderName
  );
  const clientFolderName = buildClientFolderName(clientName, clientId);
  const clientFolderId = await findOrCreateSubfolder(parentFolderId, clientFolderName);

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
 * Checks whether any parent in `parents` descends from `rootFolderId` (up to 4 hops),
 * handling root -> client, root -> branch/family -> client, and root -> branch -> family -> client.
 */
async function isDescendantOfRoot(drive, parents, rootFolderId, parentCache) {
  const visited = new Set();
  const queue = Array.isArray(parents) ? parents.map((id) => ({ id, depth: 1 })) : [];

  while (queue.length > 0) {
    const { id, depth } = queue.shift();
    if (!id || visited.has(id)) continue;
    visited.add(id);

    if (id === rootFolderId) {
      return true;
    }
    if (depth >= 4) {
      continue;
    }

    let nextParents = parentCache.get(id);
    if (nextParents === undefined) {
      try {
        const meta = await drive.files.get({
          fileId: id,
          fields: 'id, parents, trashed',
        });
        nextParents =
          meta.data?.trashed === true || !Array.isArray(meta.data?.parents)
            ? []
            : meta.data.parents;
      } catch {
        nextParents = [];
      }
      parentCache.set(id, nextParents);
    }

    for (const nextId of nextParents) {
      if (nextId === rootFolderId) {
        return true;
      }
      if (!visited.has(nextId)) {
        queue.push({ id: nextId, depth: depth + 1 });
      }
    }
  }

  return false;
}

/**
 * Moves a Drive folder `folderId` named `folderName` cleanly under `targetParentId`
 * via `files.update` (`addParents` / `removeParents`) without copying or deleting.
 */
async function reparentDriveFolder(
  drive,
  folder,
  folderName,
  targetParentId
) {
  const currentParents = Array.isArray(folder.parents) ? folder.parents : [];

  if (currentParents.includes(targetParentId) && currentParents.length === 1) {
    folderIdCache.set(`${targetParentId}::${folderName}`, folder.id);
    return {
      moved: false,
      reason: 'already_in_target',
      folderId: folder.id,
      targetParentId,
    };
  }

  const parentsToRemove = currentParents.filter((id) => id !== targetParentId);
  const updateParams = {
    fileId: folder.id,
    fields: 'id, parents',
  };
  if (!currentParents.includes(targetParentId)) {
    updateParams.addParents = targetParentId;
  }
  if (parentsToRemove.length > 0) {
    updateParams.removeParents = parentsToRemove.join(',');
  }

  await drive.files.update(updateParams);

  // Refresh cached Drive folder IDs in memory
  for (const oldParentId of parentsToRemove) {
    folderIdCache.delete(`${oldParentId}::${folderName}`);
  }
  if (folderIdCache.size >= MAX_FOLDER_CACHE) {
    folderIdCache.clear();
  }
  folderIdCache.set(`${targetParentId}::${folderName}`, folder.id);

  return {
    moved: true,
    folderId: folder.id,
    targetParentId,
  };
}

/**
 * Finds existing Drive folders matching `folderName` whose ancestor chain reaches
 * `rootFolderId` (including legacy folders placed directly under "Global Ties Files").
 */
async function findRootDescendantFoldersByName(drive, rootFolderId, folderName) {
  const candidatesRes = await drive.files.list({
    q: `name = '${escapeDriveQueryValue(
      folderName
    )}' and mimeType = '${FOLDER_MIME_TYPE}' and trashed = false`,
    fields: 'files(id, name, parents)',
    pageSize: 50,
    spaces: 'drive',
  });

  const candidates = Array.isArray(candidatesRes.data?.files)
    ? candidatesRes.data.files
    : [];

  if (candidates.length === 0) {
    return [];
  }

  const parentCache = new Map();
  const matchingFolders = [];
  for (const folder of candidates) {
    const parents = Array.isArray(folder.parents) ? folder.parents : [];
    if (await isDescendantOfRoot(drive, parents, rootFolderId, parentCache)) {
      matchingFolders.push(folder);
    }
  }
  return matchingFolders;
}

/**
 * Moves an existing family folder ("<Family Name> - <first 6 of familyId>") under a target branch
 * folder inside "Global Ties Files" using `files.update` (`addParents` / `removeParents`),
 * preserving all nested client folders and documents without copying or deleting.
 */
export async function moveFamilyFolderInDrive({
  familyId,
  familyName,
  branchFolderName = '',
}) {
  if (typeof familyId !== 'string' || !VALID_ID_REGEX.test(familyId)) {
    throw new Error('Invalid family identifier.');
  }

  const rootFolderId = await findExistingRootFolderId();
  if (!rootFolderId) {
    return { moved: false, reason: 'no_folder' };
  }

  const drive = getDriveClient();
  const familyFolderName = buildFamilyFolderName(familyName, familyId);
  const matchingFolders = await findRootDescendantFoldersByName(
    drive,
    rootFolderId,
    familyFolderName
  );

  if (matchingFolders.length === 0) {
    return { moved: false, reason: 'no_folder' };
  }

  const cleanBranchName = sanitizeDriveName(branchFolderName, MAX_NAME_LENGTH);
  const targetParentId = cleanBranchName
    ? await findOrCreateSubfolder(rootFolderId, cleanBranchName)
    : rootFolderId;

  const existingFolder =
    matchingFolders.find((f) => {
      const parents = Array.isArray(f.parents) ? f.parents : [];
      return !parents.includes(targetParentId);
    }) || matchingFolders[0];

  return reparentDriveFolder(
    drive,
    existingFolder,
    familyFolderName,
    targetParentId
  );
}

/**
 * Moves an existing client folder ("<Client Name> - <first 6 of clientId>") between
 * branch folders, family folders, or legacy root placement under "Global Ties Files"
 * using `files.update` (`addParents` / `removeParents`) without copying or deleting files.
 */
export async function moveClientFolderInDrive({
  clientId,
  clientName,
  familyId = '',
  familyName = '',
  branchFolderName = '',
}) {
  if (typeof clientId !== 'string' || !VALID_ID_REGEX.test(clientId)) {
    throw new Error('Invalid client identifier.');
  }
  if (familyId && !VALID_ID_REGEX.test(familyId)) {
    throw new Error('Invalid family identifier.');
  }

  const rootFolderId = await findExistingRootFolderId();
  if (!rootFolderId) {
    return { moved: false, reason: 'no_folder' };
  }

  const drive = getDriveClient();
  const clientFolderName = buildClientFolderName(clientName, clientId);
  const matchingFolders = await findRootDescendantFoldersByName(
    drive,
    rootFolderId,
    clientFolderName
  );

  if (matchingFolders.length === 0) {
    return { moved: false, reason: 'no_folder' };
  }

  const cleanBranchName = sanitizeDriveName(branchFolderName, MAX_NAME_LENGTH);
  const baseFolderId = cleanBranchName
    ? await findOrCreateSubfolder(rootFolderId, cleanBranchName)
    : rootFolderId;

  const targetParentId =
    familyId && familyName
      ? await findOrCreateSubfolder(
          baseFolderId,
          buildFamilyFolderName(familyName, familyId)
        )
      : baseFolderId;

  // Prefer a folder not already under targetParentId if multiple existed
  const existingFolder =
    matchingFolders.find((f) => {
      const parents = Array.isArray(f.parents) ? f.parents : [];
      return !parents.includes(targetParentId);
    }) || matchingFolders[0];

  return reparentDriveFolder(
    drive,
    existingFolder,
    clientFolderName,
    targetParentId
  );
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
