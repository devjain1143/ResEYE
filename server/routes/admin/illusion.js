import { Router } from 'express';
import { getByScholarNo } from '../../core/query.js';
import { illusionService } from '../../services/illusionService.js';
import { audit } from '../../services/auditService.js';
import { authenticate } from '../../middleware/authenticate.js';
import { requireRole } from '../../middleware/requireRole.js';
import { originCheck } from '../../middleware/originCheck.js';

const router = Router();

router.use(originCheck);
router.use(authenticate);
router.use(requireRole('ADMIN'));

router.get('/', async (req, res, next) => {
  try {
    const entries = await illusionService.listEntries();
    res.json({
      success: true,
      data: {
        entries,
        botUsers: illusionService.listBotUsers()
      }
    });
  } catch (err) {
    next(err);
  }
});

router.get('/lookup/:scholarNo', async (req, res, next) => {
  try {
    const cleanNo = req.params.scholarNo.trim().toUpperCase();
    const student = await getByScholarNo(cleanNo);
    const existingEntry = await illusionService.getEntry(cleanNo);
    res.json({
      success: true,
      data: {
        student: student || null,
        illusionEntry: existingEntry || null
      }
    });
  } catch (err) {
    next(err);
  }
});

router.post('/', async (req, res, next) => {
  try {
    const { scholarNo } = req.body;
    if (!scholarNo || typeof scholarNo !== 'string' || !scholarNo.trim()) {
      return res.status(400).json({ success: false, message: 'Valid scholar number is required.' });
    }

    const saved = await illusionService.upsertEntry(req.body, req.user.id);
    await audit(req, 'ILLUSION_UPSERT', saved.scholar_no, {
      fakeName: saved.fake_name,
      cpiFinal: saved.cpi_final,
      note: saved.note
    });

    res.json({
      success: true,
      data: saved,
      message: `Illusion entry for ${saved.scholar_no} saved to DB & RAM.`
    });
  } catch (err) {
    next(err);
  }
});

router.delete('/:scholarNo', async (req, res, next) => {
  try {
    const cleanNo = req.params.scholarNo.trim().toUpperCase();
    await illusionService.removeEntry(cleanNo);
    await audit(req, 'ILLUSION_DELETE', cleanNo);
    res.json({ success: true, message: `Illusion entry for ${cleanNo} removed.` });
  } catch (err) {
    next(err);
  }
});

router.post('/bot-users', async (req, res, next) => {
  try {
    const { userId } = req.body;
    const savedId = await illusionService.addBotUser(userId);
    await audit(req, 'ILLUSION_BOT_USER_ADD', savedId);
    res.json({ success: true, data: { userId: savedId }, message: `Bot user ${savedId} marked as illusioned.` });
  } catch (err) {
    if (err.message?.includes('numeric Telegram')) {
      return res.status(400).json({ success: false, message: err.message });
    }
    next(err);
  }
});

router.delete('/bot-users/:userId', async (req, res, next) => {
  try {
    const { userId } = req.params;
    await illusionService.removeBotUser(userId);
    await audit(req, 'ILLUSION_BOT_USER_REMOVE', userId);
    res.json({ success: true, message: `Bot user ${userId} removed from illusion list.` });
  } catch (err) {
    next(err);
  }
});

export default router;
