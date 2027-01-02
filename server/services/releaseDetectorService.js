import { getDb } from '../core/db.js';
import { pipelineTriggerService } from './pipelineTriggerService.js';
import { pushAdminTelegram } from './alertService.js';

const DEFAULT_UPSTREAM_BASE_URL =
  'https://academic.iiitbhopal.ac.in/api/StudentPortal/GetMarkSheetPdf';
const DEFAULT_UPSTREAM_AUTH_URL =
  'https://academic.iiitbhopal.ac.in/abctdefoghikjklemnoncba';
const DEFAULT_INTERVAL_MS = 60 * 60 * 1000; // 1 hour (also keeps bearer token active)
const PROBE_TIMEOUT_MS = 45_000;
const WATERMARK_SETTING_KEY = 'pipeline_last_id';

let timer = null;
let isChecking = false;
let cachedToken = null;
let tokenExpiresAt = 0;

async function fetchUpstreamToken() {
  const username = process.env.UPSTREAM_USERNAME?.trim();
  const password = process.env.UPSTREAM_PASSWORD?.trim();
  if (!username || !password) {
    return null;
  }

  const authUrl = (process.env.UPSTREAM_AUTH_URL || DEFAULT_UPSTREAM_AUTH_URL).trim();
  const body = new URLSearchParams({
    grant_type: 'password',
    username,
    password,
    usertype: 'Student',
  });

  const res = await fetch(authUrl, {
    method: 'POST',
    headers: {
      Accept: 'application/json, text/plain, */*',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: body.toString(),
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  });

  if (!res.ok) {
    let detail = '';
    try {
      const errBody = await res.json();
      detail = errBody?.error_description || errBody?.error || errBody?.message || '';
    } catch {
      // ignore non-JSON error body
    }
    throw new Error(`Upstream login failed with HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
  }
  const data = await res.json();
  if (!data?.access_token) {
    throw new Error('Upstream login response missing access_token');
  }

  const expiresInMs = (Number(data.expires_in) || 3600) * 1000;
  cachedToken = data.access_token;
  tokenExpiresAt = Date.now() + Math.max(60_000, expiresInMs - 120_000);
  return cachedToken;
}

async function getUpstreamToken(forceRefresh = false) {
  if (!forceRefresh && cachedToken && Date.now() < tokenExpiresAt) {
    return cachedToken;
  }
  const refreshed = await fetchUpstreamToken();
  if (refreshed) return refreshed;
  return process.env.UPSTREAM_BEARER_TOKEN?.trim() || null;
}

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

  async checkForNewRelease(arg1 = {}, arg2 = {}) {
    const isOptsObj = arg1 !== null && typeof arg1 === 'object';
    const probeIdOverride = isOptsObj ? (arg1.probeId ?? null) : (arg1 ?? null);
    const autoDispatch = isOptsObj ? (arg1.autoDispatch ?? true) : (arg2?.autoDispatch ?? true);
    const seriesCountOpt = isOptsObj ? arg1.seriesCount : arg2?.seriesCount;

    if (isChecking) {
      return { skipped: true, reason: 'check_in_progress' };
    }

    let token = await getUpstreamToken(false);
    const formNo = process.env.UPSTREAM_FORM_NO?.trim();
    const baseUrl = (process.env.UPSTREAM_BASE_URL || DEFAULT_UPSTREAM_BASE_URL).trim();

    if (!token) {
      throw new Error('Missing upstream credentials (UPSTREAM_USERNAME/UPSTREAM_PASSWORD or UPSTREAM_BEARER_TOKEN)');
    }
    if (!formNo) {
      throw new Error('UPSTREAM_FORM_NO is not configured');
    }

    isChecking = true;
    try {
      const baseProbeId =
        probeIdOverride !== null && probeIdOverride !== undefined
          ? Number(probeIdOverride)
          : (await getLastKnownId()) + 1;
      if (!Number.isInteger(baseProbeId) || baseProbeId <= 0) {
        throw new Error('probeId must be a positive integer');
      }

      const seriesCount =
        probeIdOverride !== null && probeIdOverride !== undefined
          ? 1
          : Number(seriesCountOpt) || 10;

      let lastStatus = 500;
      for (let offset = 0; offset < seriesCount; offset++) {
        const probeId = baseProbeId + offset;
        const url = `${baseUrl}?FormNo=${encodeURIComponent(formNo)}&id=${probeId}`;

        let res = await fetch(url, {
          method: 'GET',
          headers: {
            Accept: 'application/json, text/plain, */*',
            'Accept-Language': 'en-US,en;q=0.5',
            Authorization: `bearer ${token}`,
          },
          signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        });

        if (res.status === 401) {
          await res.body?.cancel();
          const freshToken = await getUpstreamToken(true);
          if (freshToken && freshToken !== token) {
            token = freshToken;
            res = await fetch(url, {
              method: 'GET',
              headers: {
                Accept: 'application/json, text/plain, */*',
                'Accept-Language': 'en-US,en;q=0.5',
                Authorization: `bearer ${token}`,
              },
              signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
            });
          }
        }

        lastStatus = res.status;
        if (res.status === 200) {
          await res.body?.cancel();

          const releaseId = `release_${formNo}_${probeId}`;
          if (!autoDispatch) {
            return {
              detected: true,
              probeId,
              releaseId,
              httpStatus: 200,
              dispatched: false,
            };
          }

          const existing = await pipelineTriggerService.getRelease(releaseId);
          const dispatchResult = await pipelineTriggerService.dispatchWorkflow(releaseId, {
            sourceReleaseId: String(probeId),
          });

          if (!existing) {
            await pushAdminTelegram(
              `<b>Results are announced</b>\nRelease: <code>${releaseId}</code>\nStart ID: <code>${probeId}</code>\nWorkflow dispatched: <code>${Boolean(dispatchResult.dispatched)}</code>`,
              'HTML'
            );

            const botToken = process.env.BOT_TOKEN || process.env.TELEGRAM_ALERT_BOT_TOKEN;
            if (botToken) {
              const db = getDb();
              const wl = await db.query('SELECT user_id FROM whitelist');
              const announcement =
                'results of this semester are officially published on the official iiit bhopal website and will soon be reflected on the bot and the reseye.onrender.com';
              for (const row of wl.rows) {
                fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ chat_id: row.user_id, text: announcement }),
                }).catch(() => {});
              }
            }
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
          await pushAdminTelegram(
            `<b>ReleaseDetector Auth Error</b>\nUpstream rejected bearer token (HTTP <code>${res.status}</code>) at id=<code>${probeId}</code>.`,
            'HTML'
          );
          return { detected: false, probeId, httpStatus: res.status };
        }
      }

      const endProbeId = baseProbeId + seriesCount - 1;
      const rangeLabel = seriesCount === 1 ? `${baseProbeId}` : `${baseProbeId}..${endProbeId} (${seriesCount} IDs)`;
      await pushAdminTelegram(
        `<b>ReleaseDetector Check</b>\nProbed: <code>${rangeLabel}</code>\nLast Status: <code>HTTP ${lastStatus}</code>\nDetected: <code>false</code>`,
        'HTML'
      );

      return {
        detected: false,
        probeId: baseProbeId,
        endProbeId,
        seriesCount,
        httpStatus: lastStatus,
      };
    } finally {
      isChecking = false;
    }
  },

  isActive() {
    return Boolean(timer);
  },

  startReleaseDetector(force = false) {
    if (timer) return true;
    if (!force && process.env.RELEASE_DETECTOR_ENABLED !== 'true') {
      return false;
    }

    const intervalMs = Math.max(
      60_000,
      Number(process.env.RELEASE_CHECK_INTERVAL_MS) || DEFAULT_INTERVAL_MS
    );

    let checkCount = 0;
    const runCheck = async () => {
      const istHour = new Date(Date.now() + 5.5 * 3600_000).getUTCHours();
      if (istHour < 7 || istHour >= 19) {
        return;
      }
      checkCount += 1;
      const seriesCount = checkCount % 5 === 0 ? 100 : 10;
      try {
        const result = await this.checkForNewRelease(null, { seriesCount });
        if (result.detected) {
          console.log(
            `[ReleaseDetector] New release detected: ${result.releaseId} (dispatched=${result.dispatched})`
          );
        }
      } catch (err) {
        console.error('[ReleaseDetector] Check failed:', err.message);
        await pushAdminTelegram(
          `<b>ReleaseDetector Check Failed</b>\nError: <code>${err.message}</code>`,
          'HTML'
        );
      }
    };

    const bootTimer = setTimeout(runCheck, 30_000);
    if (bootTimer.unref) bootTimer.unref();

    timer = setInterval(runCheck, intervalMs);
    if (timer.unref) timer.unref();

    console.log(`[ReleaseDetector] Active (interval=${Math.round(intervalMs / 1000)}s, window=07:00-19:00 IST)`);
    return true;
  },

  stopReleaseDetector() {
    if (timer) {
      clearInterval(timer);
      timer = null;
      return true;
    }
    return false;
  },
};
