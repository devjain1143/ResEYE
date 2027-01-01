import { Router } from 'express';
import { authenticate } from '../middleware/authenticate.js';
import { requireHuman, requireHumanForPdf } from '../middleware/humanSession.js';
import { requireRole } from '../middleware/requireRole.js';
import { apiLimiter, pdfRequestLimiter, pdfIpDailyLimiter } from '../middleware/rateLimits.js';
import { originCheck } from '../middleware/originCheck.js';
import { pdfService } from '../services/pdfService.js';
import { googleDriveService } from '../services/googleDriveService.js';

const router = Router();

router.use(originCheck);
router.use(authenticate);

router.get('/quota', apiLimiter, requireHuman, async (req, res, next) => {
  try {
    const quota = await pdfService.getQuota(req.user.id);
    res.json({ success: true, data: quota });
  } catch (err) {
    next(err);
  }
});

router.get('/search', apiLimiter, pdfRequestLimiter, requireHuman, async (req, res, next) => {
  try {
    const data = await pdfService.searchStudentsForPdf(req.query.q, req.query.page);
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

router.get('/availability/:scholarNo', apiLimiter, pdfRequestLimiter, requireHuman, async (req, res, next) => {
  try {
    const data = await pdfService.getAvailability(req.params.scholarNo, req.user.id, req.user.role);
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

router.post('/request', pdfIpDailyLimiter, pdfRequestLimiter, requireHumanForPdf, async (req, res, next) => {
  try {
    const { scholarNo, semester, fileIndex } = req.body || {};
    const data = await pdfService.requestPdf(scholarNo, semester, req.user.id, req.user.role, fileIndex);
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

router.get('/download/:token', pdfIpDailyLimiter, requireHuman, async (req, res, next) => {
  try {
    if (req.get('sec-fetch-site') === 'cross-site') {
      return res.status(403).json({ success: false, message: 'Cross-site download rejected.' });
    }
    await pdfService.streamPdfByToken(req.params.token, req.user, res);
  } catch (err) {
    next(err);
  }
});

router.post('/refresh', requireRole('ADMIN'), async (req, res, next) => {
  try {
    const index = await googleDriveService.getIndex(true);
    res.json({
      success: true,
      data: { indexedScholars: index.size },
      message: `Google Drive index refreshed (${index.size} scholars).`,
    });
  } catch (err) {
    next(err);
  }
});

export default router;
