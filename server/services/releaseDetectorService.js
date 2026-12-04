import { getDb } from '../core/db.js';
import { pipelineTriggerService } from './pipelineTriggerService.js';
import { pushAdminTelegram } from './alertService.js';

const DEFAULT_UPSTREAM_BASE_URL =
  'https://academic.iiitbhopal.ac.in/api/StudentPortal/GetMarkSheetPdf';
const DEFAULT_INTERVAL_MS = 60 * 60 * 1000; // 1 hour (also keeps bearer token active)
const PROBE_TIMEOUT_MS = 15_000;
const WATERMARK_SETTING_KEY = 'pipeline_last_id';

let timer = null;
let isChecking = false;

async function getLastKnownId() {
  const db = getDb();
  const res = await db.query(
    'SELECT value FROM app_settings WHERE key = $1',
    [WATERMARK_SETTING_KEY]
  );

  if (res.rows.length > 0) {
    const val = Number(res.rows[0].value);
    if (Number.isInteger(val) && val >= 0) {
      return val;
    }
  }

  const startId = Number(process.env.UPSTREAM_START_ID);
  if (Number.isInteger(startId) && startId > 0) {
    return startId - 1;
  }

  throw new Error('Missing watermark: set pipeline_last_id in app_settings or UPSTREAM_START_ID');
}

export const releaseDetectorService = {
  async setLastKnownId(lastId, updatedBy = 'system') {
    const num = Number(lastId);
    if (!Number.isInteger(num) || num < 0) {
      throw new Error('lastId must be a non-negative integer');
    }
    const db = getDb();
    await db.query(
      `INSERT INTO app_settings (key, value, updated_by, updated_at)
       VALUES ($1, $2::jsonb, $3, now())
       ON CONFLICT (key) DO UPDATE
         SET value = EXCLUDED.value,
             updated_by = EXCLUDED.updated_by,
             updated_at = now()`,
      [WATERMARK_SETTING_KEY, JSON.stringify(num), updatedBy]
    );
    return num;
  },

  async checkForNewRelease() {
    if (isChecking) {
      return { skipped: true, reason: 'check_in_progress' };
    }

    const token = process.env.UPSTREAM_BEARER_TOKEN?.trim();
    const formNo = process.env.UPSTREAM_FORM_NO?.trim();
    const baseUrl = (process.env.UPSTREAM_BASE_URL || DEFAULT_UPSTREAM_BASE_URL).trim();

    if (!token) {
      throw new Error('UPSTREAM_BEARER_TOKEN is not configured');
    }
    if (!formNo) {
      throw new Error('UPSTREAM_FORM_NO is not configured');
    }

    isChecking = true;
    try {
      const lastId = await getLastKnownId();
      const probeId = lastId + 1;
      const url = `${baseUrl}?FormNo=${encodeURIComponent(formNo)}&id=${probeId}`;

      const res = await fetch(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json, text/plain, */*',
          'Accept-Language': 'en-US,en;q=0.5',
          Authorization: `bearer ${token}`,
        },
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });

      if (res.status === 200) {
        // Consume/cancel body to release socket cleanly without buffering large PDFs
        await res.body?.cancel();

        const releaseId = `release_${formNo}_${probeId}`;
        const existing = await pipelineTriggerService.getRelease(releaseId);
        const dispatchResult = await pipelineTriggerService.dispatchWorkflow(releaseId, {
          sourceReleaseId: String(probeId),
        });

        if (!existing) {
          await pushAdminTelegram(
            `<b>Results are announced</b>\nRelease: <code>${releaseId}</code>\nStart ID: <code>${probeId}</code>\nWorkflow dispatched: <code>${Boolean(dispatchResult.dispatched)}</code>`,
            'HTML'
          );
        }

        return {
          detected: true,
          probeId,
          releaseId,
          ...dispatchResult,
        };
      }

      await res.body?.cancel();

      if (res.status === 401 || res.status === 403) {
        console.warn(`[ReleaseDetector] Upstream auth rejected (HTTP ${res.status}) at id=${probeId}`);
      }

      return {
        detected: false,
        probeId,
        httpStatus: res.status,
      };
    } finally {
      isChecking = false;
    }
  },

  startReleaseDetector() {
    if (timer) return;
    if (process.env.RELEASE_DETECTOR_ENABLED !== 'true') {
      return;
    }

    const intervalMs = Math.max(
      60_000,
      Number(process.env.RELEASE_CHECK_INTERVAL_MS) || DEFAULT_INTERVAL_MS
    );

    const runCheck = async () => {
      try {
        const result = await this.checkForNewRelease();
        if (result.detected) {
          console.log(
            `[ReleaseDetector] New release detected: ${result.releaseId} (dispatched=${result.dispatched})`
          );
        }
      } catch (err) {
        console.error('[ReleaseDetector] Check failed:', err.message);
      }
    };

    // Initial check 30s after boot, then every intervalMs (default 1h)
    const bootTimer = setTimeout(runCheck, 30_000);
    if (bootTimer.unref) bootTimer.unref();

    timer = setInterval(runCheck, intervalMs);
    if (timer.unref) timer.unref();

    console.log(`[ReleaseDetector] Active (interval=${Math.round(intervalMs / 1000)}s)`);
  },

  stopReleaseDetector() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  },
};
