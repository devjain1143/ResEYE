import crypto from 'crypto';
import { getDb } from '../core/db.js';
import { isSpecialScholar, getHistoryByScholarNo } from '../core/query.js';
import { getRegistrationDetails } from './identityService.js';
import prisma from '../kit/lib/prisma.js';
import { googleDriveService } from './googleDriveService.js';
import { settingsService } from './settingsService.js';
import { alertService } from './alertService.js';

const RANDOM_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const DEFAULT_DAILY_LIMIT = parseInt(process.env.PDF_DAILY_DOWNLOAD_LIMIT || '5', 10);
const TOKEN_TTL_MINUTES = 10;
const SCHOLAR_REGEX = /^\d{2}[A-Z0-9]{4,12}$/;
const REQUEST_COOLDOWN_MS = 5000;
const MAX_PENDING_TOKENS = 2;

const pdfProbeTracker = new Map();
const lastRequestAt = new Map();

async function trackPdfProbe(userId, scholarNo, found, role = 'USER') {
  if (role === 'ADMIN') return;
  const now = Date.now();
  const windowMs = 10 * 60 * 1000;
  const entries = (pdfProbeTracker.get(userId) || []).filter(e => now - e.timestamp < windowMs);
  entries.push({ scholarNo, timestamp: now, found });
  pdfProbeTracker.set(userId, entries);

  let revokeReason = null;
  if (entries.length >= 10) {
    const notFoundCount = entries.filter(e => !e.found).length;
    if (notFoundCount / entries.length > 0.5) {
      revokeReason = `PDF enumeration: ${notFoundCount}/${entries.length} missing scholar probes in 10m`;
    }
  }
  if (!revokeReason && entries.length >= 15) {
    const nums = entries
      .map(e => {
        const m = e.scholarNo.match(/\d+$/);
        return m ? parseInt(m[0], 10) : null;
      })
      .filter(n => n !== null);
    let seq = 0;
    for (let i = 1; i < nums.length; i++) {
      if (Math.abs(nums[i] - nums[i - 1]) <= 20) seq++;
    }
    if (seq >= 8) {
      revokeReason = `PDF sequential scanning: ${seq} near-sequential probes in 10m`;
    }
  }

  if (revokeReason) {
    await prisma.user.update({
      where: { id: userId },
      data: { status: 'BLOCKED', blockedReason: 'Access revoked due to automated scraping.', blockedAt: new Date() },
    }).catch(() => {});
    await prisma.session.deleteMany({ where: { userId } }).catch(() => {});
    alertService.create('ENUMERATION', userId, {
      actionTaken: 'ACCOUNT BLOCKED & SESSIONS REVOKED',
      reason: revokeReason,
      recentQueries: entries.map(e => e.scholarNo),
    }).catch(() => {});
    const err = new Error('Access revoked due to automated scraping.');
    err.status = 403;
    err.code = 'ACCOUNT_REVOKED';
    throw err;
  }
}

setInterval(() => {
  const now = Date.now();
  for (const [k, list] of pdfProbeTracker.entries()) {
    const fresh = list.filter(e => now - e.timestamp < 10 * 60 * 1000);
    if (fresh.length === 0) pdfProbeTracker.delete(k);
    else pdfProbeTracker.set(k, fresh);
  }
  for (const [k, ts] of lastRequestAt.entries()) {
    if (now - ts > REQUEST_COOLDOWN_MS * 2) lastRequestAt.delete(k);
  }
}, 5 * 60 * 1000).unref();

export function generateRandomPdfName(length = 16) {
  let out = '';
  for (let i = 0; i < length; i++) {
    out += RANDOM_CHARS[crypto.randomInt(0, RANDOM_CHARS.length)];
  }
  return out;
}

export const pdfService = {
  async getDailyLimit() {
    const val = await settingsService.get('pdf_daily_limit', DEFAULT_DAILY_LIMIT);
    const parsed = parseInt(val, 10);
    return isNaN(parsed) || parsed < 1 ? DEFAULT_DAILY_LIMIT : parsed;
  },

  async getDailyDownloadCount(userId) {
    const db = getDb();
    const res = await db.query(
      `SELECT COUNT(*) AS count
       FROM pdf_downloads
       WHERE web_user_id = $1
         AND downloaded_at IS NOT NULL
         AND downloaded_at >= NOW() - INTERVAL '24 hours'`,
      [userId]
    );
    return parseInt(res.rows[0]?.count || '0', 10);
  },

  async getQuota(userId) {
    const [limit, usedToday] = await Promise.all([
      this.getDailyLimit(),
      this.getDailyDownloadCount(userId),
    ]);
    return {
      usedToday,
      limit,
      remaining: Math.max(0, limit - usedToday),
    };
  },

  async getAvailability(scholarNo, userId, role = 'USER') {
    const cleanNo = (scholarNo || '').trim().toUpperCase();
    if (!SCHOLAR_REGEX.test(cleanNo)) {
      const err = new Error('Valid scholar number is required.');
      err.status = 400;
      throw err;
    }

    const quota = await this.getQuota(userId);
    if (!googleDriveService.isConfigured()) {
      return {
        scholarNo: cleanNo,
        availableSemesters: [],
        quota,
      };
    }

    const [availablePdfs, availableSemesters] = await Promise.all([
      googleDriveService.getAvailablePdfs(cleanNo),
      googleDriveService.getAvailableSemesters(cleanNo),
    ]);
    await trackPdfProbe(userId, cleanNo, availableSemesters.length > 0, role);
    return {
      scholarNo: cleanNo,
      availableSemesters,
      availablePdfs,
      quota,
    };
  },

  async searchStudentsForPdf(queryText, page = 1) {
    const q = (queryText || '').trim();
    if (q.length < 2) {
      const err = new Error('Search query must be at least 2 characters.');
      err.status = 400;
      throw err;
    }
    const db = getDb();
    const limit = 10;
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const offset = (pageNum - 1) * limit;
    const cleaned = q.toUpperCase();

    const countRes = await db.query(
      `SELECT COUNT(*) AS count FROM students
       WHERE UPPER(name) LIKE '%' || $1 || '%' OR UPPER(scholar_no) LIKE '%' || $1 || '%'`,
      [cleaned]
    );
    const total = parseInt(countRes.rows[0]?.count || '0', 10);

    const rowsRes = await db.query(
      `SELECT scholar_no, name, degree, specialization
       FROM students
       WHERE UPPER(name) LIKE '%' || $1 || '%' OR UPPER(scholar_no) LIKE '%' || $1 || '%'
       ORDER BY id
       LIMIT $2 OFFSET $3`,
      [cleaned, limit, offset]
    );

    return {
      results: rowsRes.rows.map((r) => ({
        scholarNo: r.scholar_no,
        name: r.name,
        degree: r.degree || 'B.Tech',
        branch: r.specialization || 'N/A',
      })),
      total,
      page: pageNum,
    };
  },

  async requestPdf(scholarNo, semester, userId, role = 'USER', fileIndex = 0) {
    const cleanNo = (scholarNo || '').trim().toUpperCase();
    const semNum = parseInt(semester, 10);

    if (!SCHOLAR_REGEX.test(cleanNo)) {
      const err = new Error('Valid scholar number is required.');
      err.status = 400;
      throw err;
    }
    if (isNaN(semNum) || semNum < 1 || semNum > 8) {
      const err = new Error('Semester must be between 1 and 8.');
      err.status = 400;
      throw err;
    }

    if (role !== 'ADMIN') {
      const prevTs = lastRequestAt.get(userId) || 0;
      if (Date.now() - prevTs < REQUEST_COOLDOWN_MS) {
        const err = new Error('Please wait a few seconds before requesting another PDF.');
        err.status = 429;
        err.code = 'PDF_COOLDOWN';
        throw err;
      }
      lastRequestAt.set(userId, Date.now());
    }

    const quota = await this.getQuota(userId);
    if (quota.remaining <= 0) {
      const err = new Error(`Daily PDF download limit (${quota.limit} per day) reached. Try again later.`);
      err.status = 429;
      err.code = 'PDF_QUOTA_EXCEEDED';
      throw err;
    }

    const db = getDb();
    const pendingRes = await db.query(
      `SELECT COUNT(*) AS count
       FROM pdf_downloads
       WHERE web_user_id = $1 AND downloaded_at IS NULL AND expires_at > NOW()`,
      [userId]
    );
    if (parseInt(pendingRes.rows[0]?.count || '0', 10) >= MAX_PENDING_TOKENS) {
      const err = new Error('Too many pending PDF downloads. Complete or wait for existing requests to expire.');
      err.status = 429;
      err.code = 'PDF_PENDING_LIMIT';
      throw err;
    }

    const driveFile = await googleDriveService.findPdf(cleanNo, semNum, fileIndex);
    await trackPdfProbe(userId, cleanNo, Boolean(driveFile), role);
    if (!driveFile) {
      const err = new Error(`Result PDF not found for ${cleanNo} (Semester ${semNum}).`);
      err.status = 404;
      err.code = 'PDF_NOT_FOUND';
      throw err;
    }

    const stuRes = await db.query(
      `SELECT name FROM students WHERE UPPER(scholar_no) = UPPER($1) LIMIT 1`,
      [cleanNo]
    );
    const studentName = stuRes.rows[0]?.name || null;

    const token = crypto.randomBytes(32).toString('hex');
    const randomName = generateRandomPdfName(16);
    const expiresAt = new Date(Date.now() + TOKEN_TTL_MINUTES * 60 * 1000);

    await db.query(
      `INSERT INTO pdf_downloads (token, web_user_id, scholar_no, student_name, semester, status, drive_file_id, random_name, source, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'WEB', $9)`,
      [token, userId, cleanNo, studentName, semNum, driveFile.status || null, driveFile.id, randomName, expiresAt]
    );

    return {
      token,
      randomName,
      fileName: `${randomName}.pdf`,
      scholarNo: cleanNo,
      semester: semNum,
      expiresAt: expiresAt.toISOString(),
      quota,
    };
  },

  async streamPdfByToken(token, user, res) {
    const userId = user?.id;
    if (!token || typeof token !== 'string') {
      const err = new Error('Invalid download token.');
      err.status = 400;
      throw err;
    }

    const db = getDb();
    const lookup = await db.query(
      `SELECT id, web_user_id, scholar_no, student_name, semester, drive_file_id, random_name, expires_at, downloaded_at
       FROM pdf_downloads
       WHERE token = $1 AND web_user_id = $2`,
      [token, userId]
    );

    const record = lookup.rows[0];
    if (!record) {
      const err = new Error('Download token not found.');
      err.status = 404;
      throw err;
    }
    if (record.downloaded_at) {
      const err = new Error('This download link has already been used. Request a new PDF.');
      err.status = 410;
      throw err;
    }
    if (new Date(record.expires_at) <= new Date()) {
      const err = new Error('Download token expired. Request a new PDF.');
      err.status = 410;
      throw err;
    }

    const quota = await this.getQuota(userId);
    if (quota.remaining <= 0) {
      const err = new Error(`Daily PDF download limit (${quota.limit} per day) reached. Try again later.`);
      err.status = 429;
      err.code = 'PDF_QUOTA_EXCEEDED';
      throw err;
    }

    // Download PDF buffer (cached or from Drive) before marking consumed so Drive errors don't burn user quota
    const pdfBuffer = await googleDriveService.downloadPdfBuffer(record.drive_file_id);

    const claim = await db.query(
      `UPDATE pdf_downloads
       SET downloaded_at = NOW()
       WHERE id = $1 AND downloaded_at IS NULL
       RETURNING id`,
      [record.id]
    );

    if (claim.rowCount === 0) {
      const err = new Error('This download link has already been used.');
      err.status = 410;
      throw err;
    }

    // Notify admin if a non-admin downloads a special scholar's result PDF
    isSpecialScholar(record.scholar_no)
      .then(async (isSpecial) => {
        if (!isSpecial || user?.role === 'ADMIN') return;
        const pastSearches = await getHistoryByScholarNo(record.scholar_no).catch(() => []);
        await alertService.create('SPECIAL_HIT', userId, {
          action: 'PDF_DOWNLOAD',
          searcher: {
            id: user.id,
            username: user.username,
            email: user.email,
          },
          student: {
            scholarNo: record.scholar_no,
            name: record.student_name || record.scholar_no,
          },
          semester: record.semester,
          randomFileName: `${record.random_name}.pdf`,
          at: new Date().toISOString(),
          timelineOfPastSearches: pastSearches,
        });
      })
      .catch(() => {});

    const fileName = `${record.random_name}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Length', String(pdfBuffer.length));
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.setHeader('X-PDF-Filename', fileName);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'none'");
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');

    res.end(pdfBuffer);
  },

  async getTelegramDailyCount(tgUserId) {
    const db = getDb();
    const res = await db.query(
      `SELECT COUNT(*) AS count
       FROM pdf_downloads
       WHERE tg_user_id = $1
         AND downloaded_at IS NOT NULL
         AND downloaded_at >= NOW() - INTERVAL '24 hours'`,
      [tgUserId]
    );
    return parseInt(res.rows[0]?.count || '0', 10);
  },

  async getTelegramQuota(tgUserId) {
    const [limit, usedToday] = await Promise.all([
      this.getDailyLimit(),
      this.getTelegramDailyCount(tgUserId),
    ]);
    return { usedToday, limit, remaining: Math.max(0, limit - usedToday) };
  },

  async downloadPdfForTelegram({ scholarNo, semester, fileIndex = 0, tgUser }) {
    const cleanNo = (scholarNo || '').trim().toUpperCase();
    const semNum = parseInt(semester, 10);
    if (!SCHOLAR_REGEX.test(cleanNo) || isNaN(semNum) || semNum < 1 || semNum > 8) {
      const err = new Error('Invalid scholar number or semester.');
      err.status = 400;
      throw err;
    }

    const quota = await this.getTelegramQuota(tgUser.id);
    if (quota.remaining <= 0) {
      const err = new Error(`Daily PDF download limit (${quota.limit} per day) reached. Try again in 24 hours.`);
      err.status = 429;
      err.code = 'PDF_QUOTA_EXCEEDED';
      throw err;
    }

    const driveFile = await googleDriveService.findPdf(cleanNo, semNum, fileIndex);
    if (!driveFile) {
      const err = new Error(`Result PDF not found for ${cleanNo} (Sem ${semNum}).`);
      err.status = 404;
      throw err;
    }

    const buffer = await googleDriveService.downloadPdfBuffer(driveFile.id);

    const db = getDb();
    const stuRes = await db.query(
      `SELECT name FROM students WHERE UPPER(scholar_no) = UPPER($1) LIMIT 1`,
      [cleanNo]
    );
    const studentName = stuRes.rows[0]?.name || null;

    const token = crypto.randomBytes(32).toString('hex');
    const randomName = generateRandomPdfName(16);

    await db.query(
      `INSERT INTO pdf_downloads
        (token, web_user_id, tg_user_id, tg_username, tg_first_name, scholar_no, student_name, semester, status, drive_file_id, random_name, source, expires_at, downloaded_at)
       VALUES ($1, NULL, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'BOT', NOW(), NOW())`,
      [
        token,
        tgUser.id,
        tgUser.username || null,
        tgUser.first_name || null,
        cleanNo,
        studentName,
        semNum,
        driveFile.status || null,
        driveFile.id,
        randomName,
      ]
    );

    const isSpecial = await isSpecialScholar(cleanNo).catch(() => false);
    const updatedQuota = {
      usedToday: quota.usedToday + 1,
      limit: quota.limit,
      remaining: Math.max(0, quota.remaining - 1),
    };

    return {
      buffer,
      fileName: `${randomName}.pdf`,
      randomName,
      scholarNo: cleanNo,
      studentName,
      semester: semNum,
      status: driveFile.status || 'RESULT',
      isSpecial,
      quota: updatedQuota,
    };
  },

  async getDownloadHistory({ range = 'all', source = 'all', search = '', page = 1, pageSize = 30 } = {}) {
    const db = getDb();
    const limit = Math.min(100, Math.max(1, parseInt(pageSize, 10) || 30));
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const offset = (pageNum - 1) * limit;

    const conditions = ['p.downloaded_at IS NOT NULL'];
    const params = [];

    if (range === 'today') {
      conditions.push(`p.downloaded_at >= NOW() - INTERVAL '24 hours'`);
    } else if (range === 'week') {
      conditions.push(`p.downloaded_at >= NOW() - INTERVAL '7 days'`);
    } else if (range === 'month') {
      conditions.push(`p.downloaded_at >= NOW() - INTERVAL '30 days'`);
    }

    if (source === 'WEB' || source === 'BOT') {
      params.push(source);
      conditions.push(`p.source = $${params.length}`);
    }

    if (search && search.trim()) {
      params.push(`%${search.trim().toUpperCase()}%`);
      const pIdx = `$${params.length}`;
      conditions.push(
        `(UPPER(p.scholar_no) LIKE ${pIdx} OR UPPER(COALESCE(p.student_name, '')) LIKE ${pIdx} OR UPPER(COALESCE(u.username, '')) LIKE ${pIdx} OR UPPER(COALESCE(u.email, '')) LIKE ${pIdx} OR UPPER(COALESCE(p.tg_username, '')) LIKE ${pIdx} OR UPPER(COALESCE(p.tg_first_name, '')) LIKE ${pIdx} OR CAST(COALESCE(p.tg_user_id, 0) AS TEXT) LIKE ${pIdx})`
      );
    }

    const whereClause = `WHERE ${conditions.join(' AND ')}`;

    const countRes = await db.query(
      `SELECT COUNT(*) AS count
       FROM pdf_downloads p
       LEFT JOIN auth."User" u ON u.id = p.web_user_id
       ${whereClause}`,
      params
    );
    const total = parseInt(countRes.rows[0]?.count || '0', 10);

    params.push(limit, offset);
    const rowsRes = await db.query(
      `SELECT p.id, p.source, p.web_user_id, p.tg_user_id, p.tg_username, p.tg_first_name,
              p.scholar_no, p.student_name, p.semester, p.status, p.random_name, p.downloaded_at,
              u.username AS web_username, u.email AS web_email
       FROM pdf_downloads p
       LEFT JOIN auth."User" u ON u.id = p.web_user_id
       ${whereClause}
       ORDER BY p.downloaded_at DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    const enrichedResults = await Promise.all(rowsRes.rows.map(async (row) => {
      if (row.source === 'BOT') {
        return {
          ...row,
          operator_name: row.tg_first_name || row.tg_username || 'Bot User',
          operator_identifier: row.tg_username ? `@${row.tg_username}` : (row.tg_user_id ? String(row.tg_user_id) : null),
          operator_scholar_no: null,
        };
      }
      const email = row.web_email || '';
      const m = email.toLowerCase().match(/^([a-z0-9._-]+)@(?:[a-z0-9.-]+\.)?iiitbhopal\.ac\.in$/);
      const local = m ? m[1].split('+')[0] : '';
      const sMatch = local.match(/^(\d{2}[a-z0-9]+)$/i);
      const scholarNo = sMatch ? sMatch[1].toUpperCase() : null;
      const reg = scholarNo ? await getRegistrationDetails(scholarNo).catch(() => null) : null;
      return {
        ...row,
        operator_name: reg?.name || row.web_username || 'ResEYE User',
        operator_identifier: scholarNo || row.web_username || row.web_user_id,
        operator_scholar_no: scholarNo,
      };
    }));

    return {
      results: enrichedResults,
      total,
      page: pageNum,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  },
};
