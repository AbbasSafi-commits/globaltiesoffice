import fs from 'fs';
import path from 'path';
import { createRemoteJWKSet, jwtVerify } from 'jose';

const FIREBASE_JWKS = createRemoteJWKSet(
  new URL(
    'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'
  )
);

const FIRESTORE_ID_REGEX = /^[A-Za-z0-9_-]{1,128}$/;

let cachedAppletConfig;

function readAppletConfig() {
  if (cachedAppletConfig !== undefined) return cachedAppletConfig;
  const candidates = [
    new URL('../../firebase-applet-config.json', import.meta.url),
    path.resolve(process.cwd(), 'firebase-applet-config.json'),
  ];
  for (const candidate of candidates) {
    try {
      const raw = fs.readFileSync(candidate, 'utf8');
      cachedAppletConfig = JSON.parse(raw);
      return cachedAppletConfig;
    } catch {
      // Try next path candidate
    }
  }
  cachedAppletConfig = null;
  return null;
}

export function getFirebaseServerConfig() {
  const projectId = (process.env.FIREBASE_PROJECT_ID || '').trim();
  if (!projectId) {
    throw new Error('Missing FIREBASE_PROJECT_ID environment variable.');
  }

  let databaseId = (process.env.FIREBASE_DATABASE_ID || '').trim();
  if (!databaseId) {
    const appletConfig = readAppletConfig();
    if (
      appletConfig &&
      appletConfig.projectId === projectId &&
      typeof appletConfig.firestoreDatabaseId === 'string' &&
      appletConfig.firestoreDatabaseId.trim()
    ) {
      databaseId = appletConfig.firestoreDatabaseId.trim();
    } else {
      databaseId = '(default)';
    }
  }

  return { projectId, databaseId };
}

export function getFirestoreDocumentsBaseUrl(projectId, databaseId) {
  return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
    projectId
  )}/databases/${encodeURIComponent(databaseId)}/documents`;
}

export function isValidFirestoreId(value) {
  return typeof value === 'string' && FIRESTORE_ID_REGEX.test(value);
}

export function sendJson(res, statusCode, payload) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(JSON.stringify(payload));
}

/**
 * Enforces same-origin requests and blocks wildcard CORS or cross-site invocations.
 * Returns true if the request is allowed to proceed, or false after sending 403/405.
 */
export function enforceSameOrigin(req, res) {
  res.setHeader('Vary', 'Origin');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (req.method === 'OPTIONS') {
    sendJson(res, 405, { error: 'Method not allowed.' });
    return false;
  }

  const fetchSite = String(req.headers['sec-fetch-site'] || '')
    .trim()
    .toLowerCase();
  if (fetchSite === 'cross-site') {
    sendJson(res, 403, { error: 'Cross-origin requests are not allowed.' });
    return false;
  }

  const originHeader = req.headers.origin;
  if (originHeader) {
    const rawHost = String(
      req.headers['x-forwarded-host'] || req.headers.host || ''
    )
      .split(',')[0]
      .trim()
      .toLowerCase();

    if (!rawHost) {
      sendJson(res, 403, { error: 'Cross-origin requests are not allowed.' });
      return false;
    }

    let parsedOrigin;
    try {
      parsedOrigin = new URL(String(originHeader));
    } catch {
      sendJson(res, 403, { error: 'Invalid request origin.' });
      return false;
    }

    if (
      (parsedOrigin.protocol !== 'https:' && parsedOrigin.protocol !== 'http:') ||
      parsedOrigin.host.toLowerCase() !== rawHost
    ) {
      sendJson(res, 403, { error: 'Cross-origin requests are not allowed.' });
      return false;
    }

    const forwardedProto = String(req.headers['x-forwarded-proto'] || '')
      .split(',')[0]
      .trim()
      .toLowerCase();
    if (
      forwardedProto &&
      (forwardedProto === 'https' || forwardedProto === 'http') &&
      parsedOrigin.protocol !== `${forwardedProto}:`
    ) {
      sendJson(res, 403, { error: 'Cross-origin requests are not allowed.' });
      return false;
    }
  }

  return true;
}

function decodeFirestoreValue(val) {
  if (!val || typeof val !== 'object') return undefined;
  if ('stringValue' in val) return val.stringValue;
  if ('booleanValue' in val) return val.booleanValue;
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('nullValue' in val) return null;
  if ('timestampValue' in val) return val.timestampValue;
  if ('arrayValue' in val) {
    const values = val.arrayValue?.values;
    return Array.isArray(values) ? values.map(decodeFirestoreValue) : [];
  }
  if ('mapValue' in val) {
    return decodeFirestoreFields(val.mapValue?.fields);
  }
  return undefined;
}

export function decodeFirestoreFields(fields) {
  const out = {};
  if (!fields || typeof fields !== 'object') return out;
  for (const [key, val] of Object.entries(fields)) {
    out[key] = decodeFirestoreValue(val);
  }
  return out;
}

function extractBearerToken(req) {
  const authHeader = req.headers.authorization || req.headers.Authorization;
  if (typeof authHeader !== 'string') return '';
  const match = authHeader.match(/^Bearer\s+([^\s]+)$/i);
  return match ? match[1].trim() : '';
}

/**
 * Reads a single Firestore document via REST API using the caller's Firebase ID token,
 * so Firestore security rules apply to the read.
 */
export async function readFirestoreDocWithToken({
  projectId,
  databaseId,
  collectionName,
  docId,
  token,
}) {
  const url = `${getFirestoreDocumentsBaseUrl(
    projectId,
    databaseId
  )}/${collectionName}/${encodeURIComponent(docId)}`;

  const res = await fetch(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });

  if (!res.ok) {
    return { ok: false, status: res.status, data: null };
  }

  const payload = await res.json();
  return {
    ok: true,
    status: res.status,
    data: decodeFirestoreFields(payload?.fields),
  };
}

/**
 * Verifies the caller's Firebase ID token using Google's public JWKS and enforces
 * OWNER_EMAIL or active Firestore profile permissions for `documents[action]`.
 * Returns { email, token, projectId, databaseId, isOwner, isSuperAdmin, profile }
 * or null (after writing 401/403/500).
 */
export async function authorizeDocumentAction(req, res, action) {
  const token = extractBearerToken(req);
  if (!token) {
    sendJson(res, 401, { error: 'Authentication required.' });
    return null;
  }

  let config;
  try {
    config = getFirebaseServerConfig();
  } catch {
    sendJson(res, 500, { error: 'Server configuration error.' });
    return null;
  }

  const { projectId, databaseId } = config;

  let payload;
  try {
    const verified = await jwtVerify(token, FIREBASE_JWKS, {
      issuer: `https://securetoken.google.com/${projectId}`,
      audience: projectId,
    });
    payload = verified.payload;
  } catch {
    sendJson(res, 401, { error: 'Invalid or expired authentication token.' });
    return null;
  }

  const sub = typeof payload?.sub === 'string' ? payload.sub.trim() : '';
  const rawEmail = typeof payload?.email === 'string' ? payload.email.trim() : '';
  const emailVerified = payload?.email_verified === true;

  if (!sub || !rawEmail || !emailVerified) {
    sendJson(res, 401, {
      error: 'A verified email account is required.',
    });
    return null;
  }

  const email = rawEmail.toLowerCase();
  const ownerEmail = (process.env.OWNER_EMAIL || '').trim().toLowerCase();
  const isOwner = Boolean(ownerEmail && email === ownerEmail);

  let profile = null;
  try {
    const profileResult = await readFirestoreDocWithToken({
      projectId,
      databaseId,
      collectionName: 'profiles',
      docId: email,
      token,
    });

    if (profileResult.status === 401) {
      sendJson(res, 401, { error: 'Invalid or expired authentication token.' });
      return null;
    }

    if (profileResult.ok) {
      profile = profileResult.data;
    } else if (!isOwner) {
      if (profileResult.status === 403 || profileResult.status === 404) {
        sendJson(res, 403, { error: 'Access denied.' });
        return null;
      }
      sendJson(res, 502, { error: 'Unable to verify staff permissions.' });
      return null;
    }
  } catch {
    if (!isOwner) {
      sendJson(res, 502, { error: 'Unable to verify staff permissions.' });
      return null;
    }
  }

  const allowedActions = Array.isArray(action) ? action : [action];
  const isActive = profile?.isActive === true;
  const isSuperAdmin = isOwner || (isActive && profile?.role === 'super_admin');
  const hasDocAction = allowedActions.some(
    (act) => profile?.permissions?.documents?.[act] === true
  );

  if (!isOwner && (!isActive || (!isSuperAdmin && !hasDocAction))) {
    sendJson(res, 403, { error: 'Permission denied.' });
    return null;
  }

  return {
    email,
    token,
    projectId,
    databaseId,
    isOwner,
    isSuperAdmin,
    profile,
  };
}

/**
 * Verifies that the authenticated caller can access `branchId` and loads the
 * branch document from Firestore via REST API using the user's token (so rules apply).
 * Rejects missing, disabled, or unauthorized branches and returns `{ branchId, branchData, rawDriveFolderName }`.
 */
export async function authorizeBranchAccess({
  auth,
  branchId,
  requireSuperAdmin = false,
  res,
}) {
  if (!isValidFirestoreId(branchId)) {
    sendJson(res, 400, { error: 'Invalid or missing branch identifier.' });
    return null;
  }

  if (requireSuperAdmin) {
    if (!auth.isOwner && !auth.isSuperAdmin) {
      sendJson(res, 403, {
        error: 'Only super admins can move folders between branches.',
      });
      return null;
    }
  } else {
    const profileBranches = Array.isArray(auth.profile?.branches)
      ? auth.profile.branches
      : [];
    const hasBranchAccess =
      auth.isOwner || auth.isSuperAdmin || profileBranches.includes(branchId);

    if (!hasBranchAccess) {
      sendJson(res, 403, { error: 'You do not have access to this branch.' });
      return null;
    }
  }

  let branchResult;
  try {
    branchResult = await readFirestoreDocWithToken({
      projectId: auth.projectId,
      databaseId: auth.databaseId,
      collectionName: 'branches',
      docId: branchId,
      token: auth.token,
    });
  } catch {
    sendJson(res, 502, { error: 'Unable to verify selected branch.' });
    return null;
  }

  if (branchResult.status === 401) {
    sendJson(res, 401, { error: 'Invalid or expired authentication token.' });
    return null;
  }
  if (branchResult.status === 403) {
    sendJson(res, 403, { error: 'You do not have access to this branch.' });
    return null;
  }
  if (branchResult.status === 404 || !branchResult.data) {
    sendJson(res, 404, { error: 'Selected branch was not found.' });
    return null;
  }
  if (!branchResult.ok) {
    sendJson(res, 502, { error: 'Unable to verify selected branch.' });
    return null;
  }

  if (branchResult.data.isActive !== true) {
    sendJson(res, 403, { error: 'Selected branch is disabled.' });
    return null;
  }

  const rawDriveFolderName =
    typeof branchResult.data.driveFolderName === 'string' &&
    branchResult.data.driveFolderName.trim()
      ? branchResult.data.driveFolderName.trim()
      : typeof branchResult.data.name === 'string'
        ? branchResult.data.name.trim()
        : '';

  if (!rawDriveFolderName) {
    sendJson(res, 400, {
      error: 'Selected branch is missing a Google Drive folder name.',
    });
    return null;
  }

  return {
    branchId,
    branchData: branchResult.data,
    rawDriveFolderName,
  };
}
