import crypto from 'crypto';
import { getDb } from '../core/db.js';

const ACTIVE_STATUSES = new Set([
  'QUEUED',
  'FETCHING_URLS',
  'DOWNLOADING',
  'DOWNLOAD_VALIDATION',
  'PROCESSING',
  'OUTPUT_VALIDATION',
  'PUBLISHING',
]);

const GITHUB_API_BASE = 'https://api.github.com';
const DISPATCH_TIMEOUT_MS = 10_000;
const MAX_DISPATCH_ATTEMPTS = 3;

function base64Url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function createGitHubAppJwt(appId, privateKeyPem) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64Url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: String(appId) }));
  const signingInput = `${header}.${payload}`;
  const signature = crypto.sign('RSA-SHA256', Buffer.from(signingInput), privateKeyPem);
  return `${signingInput}.${base64Url(signature)}`;
}

async function getGitHubToken() {
  const appId = process.env.GITHUB_APP_ID;
  const installationId = process.env.GITHUB_APP_INSTALLATION_ID;
  const rawKey = process.env.GITHUB_APP_PRIVATE_KEY;

  if (appId && installationId && rawKey) {
    const privateKeyPem = rawKey.replace(/\\n/g, '\n');
    const jwt = createGitHubAppJwt(appId, privateKeyPem);
    const res = await fetch(
      `${GITHUB_API_BASE}/app/installations/${encodeURIComponent(installationId)}/access_tokens`,
      {
        method: 'POST',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${jwt}`,
          'X-GitHub-Api-Version': '2022-11-28',
        },
        signal: AbortSignal.timeout(DISPATCH_TIMEOUT_MS),
      }
    );

    if (!res.ok) {
      throw new Error(`GitHub App token exchange failed with HTTP ${res.status}`);
    }
    const data = await res.json();
    if (!data?.token) {
      throw new Error('GitHub App token exchange returned empty token');
    }
    return data.token;
  }

  if (process.env.GITHUB_ACTIONS_TOKEN) {
    return process.env.GITHUB_ACTIONS_TOKEN;
  }

  throw new Error('Missing GitHub dispatch credentials (GitHub App or GITHUB_ACTIONS_TOKEN)');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export const pipelineTriggerService = {
  async ensureRelease(releaseId, { sourceReleaseId = null, expectedFileCount = 0 } = {}) {
    const db = getDb();
    const res = await db.query(
      `INSERT INTO pipeline_releases (release_id, source_release_id, expected_file_count, status)
       VALUES ($1, $2, $3, 'DETECTED')
       ON CONFLICT (release_id) DO UPDATE
         SET source_release_id = COALESCE(pipeline_releases.source_release_id, EXCLUDED.source_release_id),
             expected_file_count = CASE
               WHEN pipeline_releases.expected_file_count = 0 THEN EXCLUDED.expected_file_count
               ELSE pipeline_releases.expected_file_count
             END,
             updated_at = now()
       RETURNING *`,
      [releaseId, sourceReleaseId, expectedFileCount]
    );
    return res.rows[0];
  },

  async getRelease(releaseId) {
    const db = getDb();
    const releaseRes = await db.query(
      'SELECT * FROM pipeline_releases WHERE release_id = $1',
      [releaseId]
    );
    if (releaseRes.rows.length === 0) return null;

    const [countsRes, httpRes, procRes, failedDownloadRes, failedProcRes] = await Promise.all([
      db.query(
        `SELECT status, COUNT(*)::int AS count
         FROM pipeline_pdf_manifest
         WHERE release_id = $1
         GROUP BY status`,
        [releaseId]
      ),
      db.query(
        `SELECT http_status, COUNT(*)::int AS count
         FROM pipeline_pdf_manifest
         WHERE release_id = $1 AND http_status IS NOT NULL
         GROUP BY http_status
         ORDER BY count DESC`,
        [releaseId]
      ),
      db.query(
        `SELECT status, COUNT(*)::int AS count
         FROM pipeline_pdf_processing
         WHERE release_id = $1
         GROUP BY status`,
        [releaseId]
      ),
      db.query(
        `SELECT pdf_id, attempt_count, http_status, last_error, updated_at
         FROM pipeline_pdf_manifest
         WHERE release_id = $1 AND status = 'FAILED'
         ORDER BY updated_at DESC
         LIMIT 100`,
        [releaseId]
      ),
      db.query(
        `SELECT pdf_id, last_error, updated_at
         FROM pipeline_pdf_processing
         WHERE release_id = $1 AND status = 'FAILED'
         ORDER BY updated_at DESC
         LIMIT 100`,
        [releaseId]
      ),
    ]);

    return {
      ...releaseRes.rows[0],
      manifest_counts: Object.fromEntries(countsRes.rows.map((r) => [r.status, r.count])),
      http_status_distribution: Object.fromEntries(httpRes.rows.map((r) => [String(r.http_status), r.count])),
      processing_counts: Object.fromEntries(procRes.rows.map((r) => [r.status, r.count])),
      failed_downloads: failedDownloadRes.rows,
      failed_processing: failedProcRes.rows,
    };
  },

  async getActiveState() {
    const db = getDb();
    const res = await db.query(
      `SELECT key, value FROM app_settings WHERE key IN ('active_release_id', 'pipeline_last_id')`
    );
    const settings = Object.fromEntries(res.rows.map((r) => [r.key, r.value]));
    const activeRelease = settings.active_release_id
      ? await this.getRelease(settings.active_release_id)
      : null;

    return {
      active_release_id: settings.active_release_id || null,
      pipeline_last_id: settings.pipeline_last_id ?? null,
      active_release: activeRelease,
    };
  },

  async requeueRelease(releaseId, { stage = 'download', pdfIds = null, dispatch = false } = {}) {
    const db = getDb();
    const release = await this.getRelease(releaseId);
    if (!release) return null;

    let updatedCount = 0;
    if (stage === 'download') {
      const res = pdfIds?.length
        ? await db.query(
            `UPDATE pipeline_pdf_manifest
             SET status = 'RETRY_WAIT', last_error = NULL, updated_at = now()
             WHERE release_id = $1 AND pdf_id = ANY($2::text[]) AND status != 'COMPLETED'`,
            [releaseId, pdfIds]
          )
        : await db.query(
            `UPDATE pipeline_pdf_manifest
             SET status = 'RETRY_WAIT', last_error = NULL, updated_at = now()
             WHERE release_id = $1 AND status = 'FAILED'`,
            [releaseId]
          );
      updatedCount = res.rowCount;
      await db.query(
        `UPDATE pipeline_releases SET status = 'DOWNLOADING', last_error = NULL, updated_at = now() WHERE release_id = $1`,
        [releaseId]
      );
    } else if (stage === 'processing') {
      const res = pdfIds?.length
        ? await db.query(
            `UPDATE pipeline_pdf_processing
             SET status = 'PENDING', last_error = NULL, updated_at = now()
             WHERE release_id = $1 AND pdf_id = ANY($2::text[])`,
            [releaseId, pdfIds]
          )
        : await db.query(
            `UPDATE pipeline_pdf_processing
             SET status = 'PENDING', last_error = NULL, updated_at = now()
             WHERE release_id = $1 AND status = 'FAILED'`,
            [releaseId]
          );
      updatedCount = res.rowCount;
      await db.query(
        `UPDATE pipeline_releases SET status = 'PROCESSING', last_error = NULL, updated_at = now() WHERE release_id = $1`,
        [releaseId]
      );
    } else if (stage === 'publication') {
      await db.query(
        `UPDATE pipeline_releases SET status = 'OUTPUT_VALIDATION', last_error = NULL, updated_at = now() WHERE release_id = $1`,
        [releaseId]
      );
      updatedCount = 1;
    }

    let dispatchResult = null;
    if (dispatch) {
      dispatchResult = await this.dispatchWorkflow(releaseId, { mode: 'recovery' });
    }

    return {
      release_id: releaseId,
      stage,
      requeued_count: updatedCount,
      dispatch: dispatchResult,
    };
  },

  async listReleases(limit = 20) {
    const db = getDb();
    const res = await db.query(
      `SELECT * FROM pipeline_releases ORDER BY created_at DESC LIMIT $1`,
      [Math.min(Math.max(1, Number(limit) || 20), 100)]
    );
    return res.rows;
  },

  async dispatchWorkflow(
    releaseId,
    {
      mode = 'process',
      ref = process.env.GITHUB_WORKFLOW_REF || 'main',
      sourceReleaseId = null,
      expectedFileCount = 0,
    } = {}
  ) {
    const owner = process.env.GITHUB_OWNER;
    const repo = process.env.GITHUB_REPO;
    if (!owner || !repo) {
      throw new Error('GITHUB_OWNER and GITHUB_REPO must be configured');
    }

    const workflowFile = mode === 'recovery' ? 'recovery.yml' : 'process.yml';
    const release = await this.ensureRelease(releaseId, { sourceReleaseId, expectedFileCount });

    if (mode !== 'recovery' && (ACTIVE_STATUSES.has(release.status) || release.status === 'PUBLISHED')) {
      return {
        dispatched: false,
        reason: release.status === 'PUBLISHED' ? 'already_published' : 'already_active',
        release,
      };
    }

    const token = await getGitHubToken();
    const url = `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/${workflowFile}/dispatches`;
    const db = getDb();

    let lastError = null;
    for (let attempt = 1; attempt <= MAX_DISPATCH_ATTEMPTS; attempt += 1) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `Bearer ${token}`,
            'X-GitHub-Api-Version': '2022-11-28',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            ref,
            inputs: { release_id: releaseId },
          }),
          signal: AbortSignal.timeout(DISPATCH_TIMEOUT_MS),
        });

        if (res.status === 204) {
          const updated = await db.query(
            `UPDATE pipeline_releases
             SET status = CASE WHEN status IN ('DETECTED', 'RETRYABLE_FAILED', 'FAILED') THEN 'QUEUED' ELSE status END,
                 dispatch_attempts = dispatch_attempts + 1,
                 last_dispatched_at = now(),
                 last_error = NULL,
                 updated_at = now()
             WHERE release_id = $1
             RETURNING *`,
            [releaseId]
          );
          return { dispatched: true, workflow: workflowFile, release: updated.rows[0] };
        }

        const errMsg = `GitHub dispatch HTTP ${res.status}`;
        lastError = errMsg;

        // Do not retry 4xx client/auth errors
        if (res.status >= 400 && res.status < 500 && res.status !== 429) {
          await db.query(
            `UPDATE pipeline_releases
             SET dispatch_attempts = dispatch_attempts + 1,
                 last_error = $2,
                 updated_at = now()
             WHERE release_id = $1`,
            [releaseId, errMsg]
          );
          throw new Error(errMsg);
        }
      } catch (err) {
        // Timeout is ambiguous: GitHub may have accepted the dispatch; avoid treating as hard failure.
        if (err.name === 'TimeoutError' || err.name === 'AbortError') {
          lastError = 'GitHub dispatch request timed out (delivery uncertain)';
          const updated = await db.query(
            `UPDATE pipeline_releases
             SET dispatch_attempts = dispatch_attempts + 1,
                 last_dispatched_at = now(),
                 last_error = $2,
                 updated_at = now()
             WHERE release_id = $1
             RETURNING *`,
            [releaseId, lastError]
          );
          return {
            dispatched: false,
            uncertain: true,
            reason: 'dispatch_timeout',
            workflow: workflowFile,
            release: updated.rows[0],
          };
        }
        lastError = err.message;
      }

      if (attempt < MAX_DISPATCH_ATTEMPTS) {
        const backoffMs = 1000 * 2 ** (attempt - 1) + Math.floor(Math.random() * 500);
        await sleep(backoffMs);
      }
    }

    await db.query(
      `UPDATE pipeline_releases
       SET dispatch_attempts = dispatch_attempts + $2,
           last_error = $3,
           updated_at = now()
       WHERE release_id = $1`,
      [releaseId, MAX_DISPATCH_ATTEMPTS, lastError]
    );
    throw new Error(lastError || 'GitHub dispatch failed');
  },
};
