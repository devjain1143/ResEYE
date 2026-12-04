import { Router } from 'express';
import { z } from 'zod';
import { pipelineTriggerService } from '../../services/pipelineTriggerService.js';
import { releaseDetectorService } from '../../services/releaseDetectorService.js';

const router = Router();

const dispatchSchema = z.object({
  release_id: z.string().trim().min(1).max(128).regex(/^[a-zA-Z0-9._-]+$/),
  mode: z.enum(['process', 'recovery']).optional().default('process'),
  ref: z.string().trim().min(1).max(128).optional(),
  source_release_id: z.string().trim().min(1).max(128).optional(),
  expected_file_count: z.number().int().min(0).max(100000).optional(),
});

const requeueSchema = z.object({
  stage: z.enum(['download', 'processing', 'publication']).optional().default('download'),
  pdf_ids: z.array(z.string().trim().min(1)).max(1000).optional(),
  dispatch: z.boolean().optional().default(false),
});

router.get('/active', async (req, res, next) => {
  try {
    const state = await pipelineTriggerService.getActiveState();
    res.json(state);
  } catch (err) {
    next(err);
  }
});

router.get('/releases', async (req, res, next) => {
  try {
    const releases = await pipelineTriggerService.listReleases(req.query.limit);
    res.json({ releases });
  } catch (err) {
    next(err);
  }
});

router.get('/releases/:releaseId', async (req, res, next) => {
  try {
    const release = await pipelineTriggerService.getRelease(req.params.releaseId);
    if (!release) {
      return res.status(404).json({ error: 'Release not found' });
    }
    res.json({ release });
  } catch (err) {
    next(err);
  }
});

router.post('/dispatch', async (req, res, next) => {
  try {
    const parsed = dispatchSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid dispatch payload', details: parsed.error.flatten() });
    }

    const { release_id, mode, ref, source_release_id, expected_file_count } = parsed.data;
    const result = await pipelineTriggerService.dispatchWorkflow(release_id, {
      mode,
      ref,
      sourceReleaseId: source_release_id,
      expectedFileCount: expected_file_count,
    });

    const statusCode = result.dispatched ? 202 : result.uncertain ? 202 : 200;
    res.status(statusCode).json(result);
  } catch (err) {
    next(err);
  }
});

router.post('/releases/:releaseId/requeue', async (req, res, next) => {
  try {
    const parsed = requeueSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid requeue payload', details: parsed.error.flatten() });
    }

    const result = await pipelineTriggerService.requeueRelease(req.params.releaseId, {
      stage: parsed.data.stage,
      pdfIds: parsed.data.pdf_ids,
      dispatch: parsed.data.dispatch,
    });
    if (!result) {
      return res.status(404).json({ error: 'Release not found' });
    }
    res.json(result);
  } catch (err) {
    next(err);
  }
});

router.post('/check', async (req, res, next) => {
  try {
    const result = await releaseDetectorService.checkForNewRelease();
    res.json(result);
  } catch (err) {
    next(err);
  }
});

export default router;
