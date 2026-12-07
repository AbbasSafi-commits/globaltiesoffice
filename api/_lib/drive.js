import { google } from 'googleapis';

const ROOT_FOLDER_NAME = 'Global Ties Files';
const FOLDER_MIME_TYPE = 'application/vnd.google-apps.folder';
const VALID_CLIENT_ID_REGEX = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_CLIENT_FOLDER_CACHE = 500;

let cachedRootFolderId = null;
let pendingRootFolderPromise = null;
const clientFolderCache = new Map();

function escapeDriveQueryValue(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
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

export function clearDriveFolderCache(clientId) {
  if (clientId) {
    clientFolderCache.delete(clientId);
  } else {
    cachedRootFolderId = null;
    clientFolderCache.clear();
  }
}

/**
 * Finds the app-owned "Global Ties Files" root folder or creates it if none exists.
 * Result is cached in memory across warm serverless invocations.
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
 * Finds or creates a private subfolder named after `clientId` inside "Global Ties Files".
 */
export async function getClientFolderId(clientId) {
  if (typeof clientId !== 'string' || !VALID_CLIENT_ID_REGEX.test(clientId)) {
    throw new Error('Invalid client identifier.');
  }

  const cached = clientFolderCache.get(clientId);
  if (cached) {
    return cached;
  }

  const rootFolderId = await getRootFolderId();
  const drive = getDriveClient();

  const listRes = await drive.files.list({
    q: `name = '${escapeDriveQueryValue(
      clientId
    )}' and mimeType = '${FOLDER_MIME_TYPE}' and '${escapeDriveQueryValue(
      rootFolderId
    )}' in parents and trashed = false`,
    fields: 'files(id, name)',
    pageSize: 1,
    spaces: 'drive',
  });

  const existingId = listRes.data?.files?.[0]?.id;
  if (existingId) {
    if (clientFolderCache.size >= MAX_CLIENT_FOLDER_CACHE) {
      clientFolderCache.clear();
    }
    clientFolderCache.set(clientId, existingId);
    return existingId;
  }

  const createRes = await drive.files.create({
    requestBody: {
      name: clientId,
      mimeType: FOLDER_MIME_TYPE,
      parents: [rootFolderId],
    },
    fields: 'id',
  });

  const createdId = createRes.data?.id;
  if (!createdId) {
    throw new Error('Failed to create client Drive subfolder.');
  }

  if (clientFolderCache.size >= MAX_CLIENT_FOLDER_CACHE) {
    clientFolderCache.clear();
  }
  clientFolderCache.set(clientId, createdId);
  return createdId;
}
