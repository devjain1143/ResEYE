import test from 'node:test';
import assert from 'node:assert/strict';

test('dispatchWorkflow skips duplicate trigger when release is already active', async () => {
  const { pipelineTriggerService } = await import('../../server/services/pipelineTriggerService.js');
  process.env.GITHUB_OWNER = 'test-owner';
  process.env.GITHUB_REPO = 'ResEYE';
  process.env.GITHUB_ACTIONS_TOKEN = 'test-token';

  const originalEnsure = pipelineTriggerService.ensureRelease;
  pipelineTriggerService.ensureRelease = async (releaseId) => ({
    release_id: releaseId,
    status: 'DOWNLOADING',
  });

  try {
    const res = await pipelineTriggerService.dispatchWorkflow('release_250158_55419');
    assert.equal(res.dispatched, false);
    assert.equal(res.reason, 'already_active');
  } finally {
    pipelineTriggerService.ensureRelease = originalEnsure;
  }
});

test('dispatchWorkflow skips trigger when release is already PUBLISHED', async () => {
  process.env.GITHUB_OWNER = 'test-owner';
  process.env.GITHUB_REPO = 'ResEYE';
  process.env.GITHUB_ACTIONS_TOKEN = 'test-token';

  const { pipelineTriggerService } = await import('../../server/services/pipelineTriggerService.js');

  const originalEnsure = pipelineTriggerService.ensureRelease;
  pipelineTriggerService.ensureRelease = async (releaseId) => ({
    release_id: releaseId,
    status: 'PUBLISHED',
  });

  try {
    const res = await pipelineTriggerService.dispatchWorkflow('release_250158_55419');
    assert.equal(res.dispatched, false);
    assert.equal(res.reason, 'already_published');
  } finally {
    pipelineTriggerService.ensureRelease = originalEnsure;
  }
});
