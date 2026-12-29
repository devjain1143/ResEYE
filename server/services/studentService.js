import { getByScholarNo, searchUnifiedStudents, logSearch, isSpecialScholar, getHistoryByScholarNo, extractFailedSubjects } from '../core/query.js';
import { getDb } from '../core/db.js';
import { prisma } from '../core/prisma.js';
import { getRegistrationDetails } from './identityService.js';

const SCRAPING_REVOKE_MSG = 'Access to the use of service has been revoked due to scrapping. It is strictly against policy. If you think this is a mistake dm adminstrator on telegram or insta. Username is @bru_fu02';

export function serializeStudent(student, user) {
  if (!student) return null;
  const { registration, regData, ...publicFields } = student;
  return user?.role === 'ADMIN' ? { ...publicFields, registration } : publicFields;
}
import { settingsService } from './settingsService.js';
import { alertService } from './alertService.js';
import { illusionService } from './illusionService.js';

// In-memory sliding tracker for enumeration detection
// userId -> Array<{ scholarNo: string, timestamp: number, found: boolean }>
const enumerationTracker = new Map();

async function revokeForScraping(userId, reason, recentQueries) {
  await prisma.user.update({
    where: { id: userId },
    data: {
      status: 'BLOCKED',
      blockedReason: SCRAPING_REVOKE_MSG,
      blockedAt: new Date()
    }
  }).catch(() => {});
  await prisma.session.deleteMany({ where: { userId } }).catch(() => {});
  alertService.create('ENUMERATION', userId, {
    actionTaken: 'ACCOUNT BLOCKED & SESSIONS REVOKED',
    reason,
    recentQueries
  }).catch(() => {});
  const err = new Error(SCRAPING_REVOKE_MSG);
  err.statusCode = 403;
  err.code = 'ACCOUNT_REVOKED';
  throw err;
}

async function trackLookup(userId, scholarNo, found, role = 'USER') {
  if (role === 'ADMIN') return;
  const now = Date.now();
  const windowMs = 10 * 60 * 1000; // 10 minutes

  if (!enumerationTracker.has(userId)) {
    enumerationTracker.set(userId, []);
  }

  const entries = enumerationTracker.get(userId).filter(e => now - e.timestamp < windowMs);
  entries.push({ scholarNo: scholarNo.toUpperCase(), timestamp: now, found });
  enumerationTracker.set(userId, entries);

  // Check enumeration rules
  if (entries.length >= 10) {
    // 1. High not-found ratio (>50% over >= 10 lookups)
    const notFoundCount = entries.filter(e => !e.found).length;
    if (notFoundCount / entries.length > 0.5) {
      await revokeForScraping(
        userId,
        `High failure ratio: ${notFoundCount}/${entries.length} lookups not found in 10 minutes`,
        entries.map(e => e.scholarNo)
      );
    }
  }

  if (entries.length >= 15) {
    // 2. Sequential / near-sequential numbers
    const numericParts = entries
      .map(e => {
        const match = e.scholarNo.match(/\d+$/);
        return match ? parseInt(match[0], 10) : null;
      })
      .filter(n => n !== null);

    let nearSequentialCount = 0;
    for (let i = 1; i < numericParts.length; i++) {
      if (Math.abs(numericParts[i] - numericParts[i - 1]) <= 20) {
        nearSequentialCount++;
      }
    }

    if (nearSequentialCount >= 8) {
      await revokeForScraping(
        userId,
        `Sequential scanning detected: ${nearSequentialCount} near-sequential lookups in 10 minutes`,
        entries.map(e => e.scholarNo)
      );
    }
  }
}

// Cleanup tracker every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const [userId, list] of enumerationTracker.entries()) {
    const fresh = list.filter(e => now - e.timestamp < 10 * 60 * 1000);
    if (fresh.length === 0) enumerationTracker.delete(userId);
    else enumerationTracker.set(userId, fresh);
  }
}, 5 * 60 * 1000).unref();

export const studentService = {
  async getDailyLookupCount(userId) {
    const db = getDb();
    const res = await db.query(
      `SELECT COUNT(*) as count FROM search_history
       WHERE web_user_id = $1 AND timestamp >= NOW() - INTERVAL '24 hours'`,
      [userId]
    );
    return parseInt(res.rows[0]?.count || '0', 10);
  },

  async getByScholar(scholarNo, user) {
    const cleanNo = (scholarNo || '').trim().toUpperCase();

    // 1. Check daily lookup quota for non-admins
    if (user.role !== 'ADMIN') {
      const dailyLimit = await settingsService.get('lookup_daily_limit', 60);
      const usedToday = await this.getDailyLookupCount(user.id);
      if (usedToday >= dailyLimit) {
        const error = new Error('Daily student lookup quota exceeded.');
        error.status = 429;
        error.code = 'LOOKUP_QUOTA';
        error.retryAfterSeconds = 3600;
        throw error;
      }
    }

    // 2. Fetch student record
    const student = await getByScholarNo(cleanNo);

    if (!student) {
      await trackLookup(user.id, cleanNo, false, user.role);

      // Fallback: Check registration data for ADMIN
      if (user.role === 'ADMIN') {
        const reg = await getRegistrationDetails(cleanNo);
        if (reg) {
          return {
            scholarNo: cleanNo,
            name: reg.name || 'REGISTERED STUDENT',
            degree: 'N/A',
            branch: reg.course || 'N/A',
            semesters: [],
            cpi: null,
            registration: {
              name: reg.name,
              fatherName: reg.fatherName || reg.guardian || null,
              guardian: reg.guardian || reg.fatherName || null,
              category: reg.category || null,
              phones: reg.phones || [],
              phoneNumbers: reg.phones || [],
              emails: reg.emails || [],
              addresses: reg.addresses || []
            }
          };
        }
      }

      const notFoundErr = new Error(`Student with scholar number ${cleanNo} not found.`);
      notFoundErr.status = 404;
      throw notFoundErr;
    }

    await trackLookup(user.id, cleanNo, true, user.role);

    // 3. Special scholar surveillance check
    const isSpecial = await isSpecialScholar(cleanNo);
    if (isSpecial && user.role !== 'ADMIN') {
      const pastSearches = await getHistoryByScholarNo(cleanNo);
      alertService.create('SPECIAL_HIT', user.id, {
        searcher: {
          id: user.id,
          username: user.username,
          email: user.email
        },
        student: {
          scholarNo: cleanNo,
          name: student.name
        },
        at: new Date().toISOString(),
        timelineOfPastSearches: pastSearches
      }).catch(() => {});
    }

    // 4. Log search history
    await logSearch({ user, webUserId: user.id, student });

    // Apply illusion overlay if user is an illusioned user and scholar is in RAM list
    const effectiveStudent = await illusionService.applyToStudentRow(student, user);

    // 5. Structure student scorecard
    const semesters = [];
    for (let i = 1; i <= 8; i++) {
      const spi = effectiveStudent[`spi_sem_${i}`];
      const rawResult = effectiveStudent[`result_sem_${i}`];
      if (spi !== null && spi !== undefined || rawResult) {
        const cleanResult = (rawResult || '').replace(/\r?\n|\r/g, ' ').replace(/\s+/g, ' ').trim();
        const failedSubjects = extractFailedSubjects(cleanResult);
        semesters.push({
          sem: i,
          spi: spi !== null && spi !== undefined ? parseFloat(spi) : null,
          result: cleanResult || 'N/A',
          failedSubjects,
          isFail: cleanResult.toUpperCase().includes('FAIL'),
          isPass: cleanResult.toUpperCase().includes('PASS'),
          isWithheld: cleanResult.toUpperCase().includes('WH') || cleanResult.toUpperCase().includes('WITHHELD')
        });
      }
    }

    let registrationData = null;
    if (user.role === 'ADMIN') {
      const reg = await getRegistrationDetails(cleanNo);
      if (reg) {
        registrationData = {
          name: reg.name,
          fatherName: reg.fatherName || reg.guardian || null,
          guardian: reg.guardian || reg.fatherName || null,
          category: reg.category || null,
          phones: reg.phones || [],
          phoneNumbers: reg.phones || [],
          emails: reg.emails || [],
          addresses: reg.addresses || []
        };
      }
    }

    return serializeStudent({
      scholarNo: effectiveStudent.scholar_no,
      name: effectiveStudent.name,
      degree: effectiveStudent.degree || 'B.Tech',
      branch: effectiveStudent.specialization || 'N/A',
      semesters,
      cpi: effectiveStudent.cpi_final !== null && effectiveStudent.cpi_final !== undefined ? parseFloat(effectiveStudent.cpi_final) : null,
      registration: registrationData
    }, user);
  },

  async search(queryText, page = 1, user, filters = {}) {
    const q = (queryText || '').trim();
    if (q.length < 2) {
      const err = new Error('Search query must be at least 2 characters.');
      err.status = 400;
      throw err;
    }

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    if (pageNum > 5 && user.role !== 'ADMIN') {
      const err = new Error('Search results are capped at 5 pages (50 records).');
      err.status = 400;
      throw err;
    }

    const limit = 10;
    const isUserAdmin = user.role === 'ADMIN';
    const result = await searchUnifiedStudents(q, pageNum, limit, isUserAdmin, filters);

    // If admin, enrich each search result with full registration data
    if (isUserAdmin && result.results && result.results.length > 0) {
      await Promise.all(result.results.map(async (item) => {
        try {
          const reg = await getRegistrationDetails(item.scholar_no);
          if (reg) {
            item.registration = {
              name: reg.name,
              fatherName: reg.fatherName || reg.guardian || null,
              guardian: reg.guardian || reg.fatherName || null,
              category: reg.category || null,
              phones: reg.phones || [],
              phoneNumbers: reg.phones || [],
              emails: reg.emails || [],
              addresses: reg.addresses || []
            };
          }
        } catch {}
      }));
    } else if (!isUserAdmin && result.results) {
      // Guarantee zero registration data leaks for non-admins
      result.results.forEach((item) => {
        delete item.registration;
        delete item.regData;
      });
    }

    let studentCard = null;
    if (result.total === 1 && result.results.length === 1 && (!result.results[0].isRegistrationOnly || user.role === 'ADMIN')) {
      try {
        studentCard = await this.getByScholar(result.results[0].scholar_no, user);
      } catch {}
    }

    return {
      page: pageNum,
      pageSize: limit,
      total: result.total,
      results: await illusionService.applyToSearchResults(result.results, user),
      studentCard
    };
  }
};
