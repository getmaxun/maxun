import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import type { Transaction } from 'sequelize';
import Run from '../src/models/Run';
import sequelize from '../src/storage/db';

after(() => sequelize.close());

async function withRun(status: string, check: (run: Run, transaction: Transaction) => Promise<void>) {
  await sequelize.transaction(async transaction => {
    await sequelize.query(`
      create temporary table "run" (
        id uuid primary key, "browserId" uuid, status text, log text
      ) on commit drop
    `, { transaction });
    const id = randomUUID();
    const browserId = randomUUID();
    await sequelize.query('insert into "run" values ($1, $2, $3, null)', {
      bind: [id, browserId, status], transaction,
    });
    const run = await Run.findByPk(id, {
      attributes: ['id', 'browserId', 'status', 'log'], transaction, rejectOnEmpty: true,
    });
    await check(run, transaction);
  });
}

for (const status of ['queued', 'running', 'scheduled']) {
  test(`a stale ${status} worker cannot undo cancellation`, async () => {
    await withRun(status, async (worker, transaction) => {
      const cancellation = await Run.findByPk(worker.id, {
        attributes: ['id', 'browserId', 'status'], transaction, rejectOnEmpty: true,
      });
      const cancelled = status === 'queued' ? 'aborted' : 'aborting';
      assert.equal(await cancellation.updateIfStatus(status, { status: cancelled, log: 'stop' }, transaction), true);
      assert.equal(await worker.updateIfStatus(status, { status: 'running', log: 'start' }, transaction), false);
      assert.equal(await worker.updateIfStatus(['scheduled', 'running'], { status: 'failed' }, transaction), false);
      const saved = await worker.reload({ attributes: ['status', 'log'], transaction });
      assert.equal(saved.status, cancelled);
      assert.equal(saved.log, 'stop');
      assert.equal(await worker.updateIfStatus('running', { status: 'success' }, transaction), false);
    });
  });
}

test('only the worker holding the current browser can finalize a run', async () => {
  await withRun('running', async (worker, transaction) => {
    const browserId = randomUUID();
    assert.equal(await worker.updateIfStatus('running', { browserId }, transaction), true);
    assert.equal(await worker.updateIfStatus('running', { status: 'failed' }, transaction), false);
    await worker.reload({ transaction, attributes: ['browserId', 'status'] });
    assert.equal(await worker.updateIfStatus('running', { status: 'success' }, transaction), true);
    assert.equal(await worker.updateIfStatus('running', { status: 'aborting' }, transaction), false);
  });
});
