import crypto from 'crypto';
import fs from 'fs';

const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const CACHE_TTL_MS = parseInt(process.env.PDF_INDEX_CACHE_TTL_MS || String(30 * 60 * 1000), 10);
const MAX_CACHED_PDFS = parseInt(process.env.PDF_BUFFER_CACHE_MAX || '100', 10);

const ROMAN_SEM_MAP = {
  I: 1,
  II: 2,
  III: 3,
  IV: 4,
  V: 5,
  VI: 6,
  VII: 7,
  VIII: 8,
};

let cachedAccessToken = null;
let accessTokenExpiresAt = 0;

let cachedIndex = null; // Map<string, Map<number, Array<{ id: string, status: string, size: number | null }>>>
let indexFetchedAt = 0;
let refreshPromise = null;
const pdfBufferCache = new Map(); // fileId -> Buffer (LRU via Map insertion order)

function extractFolderId(raw) {
  const val = (raw || '').trim();
  if (!val) return '';
  const match = val.match(/\/folders\/([a-zA-Z0-9_-]+)/);
  if (match) return match[1];
  const idParam = val.match(/[?&]id=([a-zA-Z0-9_-]+)/);
  if (idParam) return idParam[1];
  return val;
}

function loadServiceAccountCredentials() {
  const rawJson = (process.env.GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON || '').trim();
  if (rawJson) {
    if (rawJson.startsWith('{')) {
      return JSON.parse(rawJson);
    }
    if (fs.existsSync(rawJson)) {
      return JSON.parse(fs.readFileSync(rawJson, 'utf-8'));
    }
    try {
      const decoded = Buffer.from(rawJson, 'base64').toString('utf-8');
      if (decoded.trim().startsWith('{')) {
        return JSON.parse(decoded);
      }
    } catch {}
  }

  const clientEmail = (process.env.GOOGLE_DRIVE_CLIENT_EMAIL || '').trim();
  const privateKey = (process.env.GOOGLE_DRIVE_PRIVATE_KEY || '').replace(/\\n/g, '\n').trim();
  if (clientEmail && privateKey) {
    return { client_email: clientEmail, private_key: privateKey };
  }

  return null;
}

function base64UrlEncode(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

async function getServiceAccountToken(creds) {
  const now = Math.floor(Date.now() / 1000);
  if (cachedAccessToken && now < accessTokenExpiresAt - 60) {
    return cachedAccessToken;
  }

  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = base64UrlEncode(
    JSON.stringify({
      iss: creds.client_email,
      scope: 'https://www.googleapis.com/auth/drive.readonly',
      aud: TOKEN_URL,
      exp: now + 3600,
      iat: now,
    })
  );

  const signInput = `${header}.${claim}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signInput);
  signer.end();
  const signature = signer
    .sign(creds.private_key, 'base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');

  const assertion = `${signInput}.${signature}`;
  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion,
  });

  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(`Google Drive authentication failed (${res.status}).`);
  }

  cachedAccessToken = data.access_token;
  accessTokenExpiresAt = now + (data.expires_in || 3600);
  return cachedAccessToken;
}

async function getDriveAuth() {
  const folderId = extractFolderId(process.env.GOOGLE_DRIVE_FOLDER_ID);
  if (!folderId) {
    const err = new Error('Google Drive folder is not configured on the server.');
    err.status = 503;
    err.code = 'DRIVE_NOT_CONFIGURED';
    throw err;
  }

  const creds = loadServiceAccountCredentials();
  if (creds) {
    const token = await getServiceAccountToken(creds);
    return { folderId, headers: { Authorization: `Bearer ${token}` }, apiKey: null };
  }

  const apiKey = (process.env.GOOGLE_DRIVE_API_KEY || '').trim();
  if (apiKey) {
    return { folderId, headers: {}, apiKey };
  }

  const err = new Error('Google Drive credentials (service account or API key) are not configured.');
  err.status = 503;
  err.code = 'DRIVE_NOT_CONFIGURED';
  throw err;
}

export function parseSemesterToken(rawToken) {
  if (!rawToken) return null;
  const cleaned = rawToken.trim().toUpperCase();
  if (ROMAN_SEM_MAP[cleaned]) return ROMAN_SEM_MAP[cleaned];

  const stripped = cleaned.replace(/^(?:SEMESTER|SEM)[-_]?/, '');
  if (ROMAN_SEM_MAP[stripped]) return ROMAN_SEM_MAP[stripped];

  const numMatch = stripped.match(/^0?([1-8])(?:ST|ND|RD|TH)?$/);
  if (numMatch) return parseInt(numMatch[1], 10);

  return null;
}

/**
 * Parses filenames formatted as "<scholar_no.>_<semester>_<status>.pdf"
 * (and handles variants like "<scholar_no>_SEM_1_<status>.pdf" or trailing "_2.pdf").
 */
export function parsePdfFilename(filename) {
  if (!filename || typeof filename !== 'string') return null;
  const withoutExt = filename.replace(/\.pdf$/i, '').trim();
  if (!withoutExt) return null;

  const parts = withoutExt.split('_').filter(Boolean);
  if (parts.length < 2) return null;

  const scholarNo = parts[0].trim().toUpperCase();
  if (!scholarNo) return null;

  let semester = parseSemesterToken(parts[1]);
  let statusStartIdx = 2;
  if (!semester && parts.length >= 3 && /^(?:SEM|SEMESTER)$/i.test(parts[1])) {
    semester = parseSemesterToken(parts[2]);
    statusStartIdx = 3;
  }
  if (!semester) return null;

  const statusParts = parts.slice(statusStartIdx);
  if (statusParts.length > 1 && /^\d+$/.test(statusParts[statusParts.length - 1])) {
    statusParts.pop();
  }
  const status = statusParts.join(' ').replace(/\s+/g, ' ').trim() || 'RESULT';

  return { scholarNo, semester, status };
}

async function listFolderItems(folderId, auth) {
  const items = [];
  let pageToken = null;

  do {
    const params = new URLSearchParams({
      q: `'${folderId}' in parents and trashed = false`,
      fields: 'nextPageToken,files(id,name,mimeType,size)',
      pageSize: '1000',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
    });
    if (auth.apiKey) params.set('key', auth.apiKey);
    if (pageToken) params.set('pageToken', pageToken);

    const res = await fetch(`${DRIVE_API_BASE}/files?${params.toString()}`, {
      headers: auth.headers,
    });

    if (!res.ok) {
      const err = new Error(`Unable to read PDF archive (${res.status}).`);
      err.status = res.status === 401 || res.status === 403 ? 502 : 500;
      throw err;
    }

    const data = await res.json();
    if (Array.isArray(data.files)) {
      items.push(...data.files);
    }
    pageToken = data.nextPageToken || null;
  } while (pageToken);

  return items;
}

async function buildDriveIndex() {
  const auth = await getDriveAuth();
  const index = new Map();
  const queue = [auth.folderId];
  const visited = new Set();

  while (queue.length > 0) {
    const currentFolder = queue.shift();
    if (visited.has(currentFolder)) continue;
    visited.add(currentFolder);

    const items = await listFolderItems(currentFolder, auth);
    for (const item of items) {
      if (item.mimeType === 'application/vnd.google-apps.folder') {
        queue.push(item.id);
        continue;
      }

      const isPdf = item.mimeType === 'application/pdf' || /\.pdf$/i.test(item.name || '');
      if (!isPdf) continue;

      const parsed = parsePdfFilename(item.name);
      if (!parsed) continue;

      if (!index.has(parsed.scholarNo)) {
        index.set(parsed.scholarNo, new Map());
      }
      const semMap = index.get(parsed.scholarNo);
      if (!semMap.has(parsed.semester)) {
        semMap.set(parsed.semester, []);
      }
      semMap.get(parsed.semester).push({
        id: item.id,
        status: parsed.status,
        size: item.size ? parseInt(item.size, 10) : null,
      });
    }
  }

  cachedIndex = index;
  indexFetchedAt = Date.now();
  return index;
}

export const googleDriveService = {
  isConfigured() {
    const folderId = extractFolderId(process.env.GOOGLE_DRIVE_FOLDER_ID);
    const hasCreds = Boolean(loadServiceAccountCredentials() || (process.env.GOOGLE_DRIVE_API_KEY || '').trim());
    return Boolean(folderId && hasCreds);
  },

  async getIndex(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && cachedIndex) {
      if (now - indexFetchedAt >= CACHE_TTL_MS && !refreshPromise) {
        refreshPromise = buildDriveIndex().finally(() => {
          refreshPromise = null;
        });
      }
      return cachedIndex;
    }
    if (!refreshPromise) {
      refreshPromise = buildDriveIndex().finally(() => {
        refreshPromise = null;
      });
    }
    return refreshPromise;
  },

  async getAvailableSemesters(scholarNo) {
    const cleanNo = (scholarNo || '').trim().toUpperCase();
    if (!cleanNo) return [];
    const index = await this.getIndex();
    const semMap = index.get(cleanNo);
    if (!semMap) return [];
    return Array.from(semMap.keys()).sort((a, b) => a - b);
  },

  async getAvailablePdfs(scholarNo) {
    const cleanNo = (scholarNo || '').trim().toUpperCase();
    if (!cleanNo) return [];
    const index = await this.getIndex();
    const semMap = index.get(cleanNo);
    if (!semMap) return [];
    const out = [];
    for (const sem of Array.from(semMap.keys()).sort((a, b) => a - b)) {
      const files = semMap.get(sem) || [];
      files.forEach((f, idx) => {
        out.push({
          semester: sem,
          status: f.status || 'RESULT',
          index: idx,
        });
      });
    }
    return out;
  },

  async findPdf(scholarNo, semester, fileIndex = 0) {
    const cleanNo = (scholarNo || '').trim().toUpperCase();
    const semNum = parseInt(semester, 10);
    const idx = Math.max(0, parseInt(fileIndex, 10) || 0);
    if (!cleanNo || isNaN(semNum)) return null;

    const index = await this.getIndex();
    const semMap = index.get(cleanNo);
    if (!semMap) return null;

    const files = semMap.get(semNum);
    if (!files || files.length === 0) return null;
    return files[idx] || files[0];
  },

  async downloadFileStream(fileId) {
    const auth = await getDriveAuth();
    const params = new URLSearchParams({
      alt: 'media',
      supportsAllDrives: 'true',
    });
    if (auth.apiKey) params.set('key', auth.apiKey);

    const res = await fetch(`${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?${params.toString()}`, {
      headers: auth.headers,
    });

    if (!res.ok || !res.body) {
      const err = new Error(`Failed to fetch PDF from archive (${res.status}).`);
      err.status = res.status === 404 ? 404 : 502;
      throw err;
    }

    return res;
  },

  async downloadPdfBuffer(fileId) {
    if (pdfBufferCache.has(fileId)) {
      const hit = pdfBufferCache.get(fileId);
      pdfBufferCache.delete(fileId);
      pdfBufferCache.set(fileId, hit);
      return hit;
    }

    const res = await this.downloadFileStream(fileId);
    const buf = Buffer.from(await res.arrayBuffer());

    if (MAX_CACHED_PDFS > 0) {
      if (pdfBufferCache.size >= MAX_CACHED_PDFS) {
        const oldestKey = pdfBufferCache.keys().next().value;
        if (oldestKey) pdfBufferCache.delete(oldestKey);
      }
      pdfBufferCache.set(fileId, buf);
    }

    return buf;
  },
};
