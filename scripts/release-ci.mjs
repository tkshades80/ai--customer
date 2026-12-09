import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

export function releaseRepository(value) {
  assert(
    typeof value === 'string' && /^[a-z\d][a-z\d-]*\/(?!\.{1,2}$)[a-z\d_.-]+$/i.test(value),
    '发布仓库必须是 GitHub 的 OWNER/REPO',
  );
  return value;
}

export function appendReleaseRuntimes(run, repository, runId, directory, archive, tarOptions = []) {
  for (const name of ['docling-runtime', 'scrapling-runtime']) {
    run('gh', [
      'run',
      'download',
      String(runId),
      '-n',
      name,
      '-D',
      directory,
      '--repo',
      repository,
    ]);
    const runtime = join(directory, name + '.tar');
    if (process.platform === 'win32') run('tar', [...tarOptions, '-rf', archive, '@' + runtime]);
    else run('tar', ['-Af', archive, runtime]);
  }
  assert(statSync(archive).size < 512 * 1024 * 1024, '发布包必须小于 512 MiB');
}

export async function waitForCI(
  repository,
  revision,
  request,
  { now = Date.now, wait = setTimeout } = {},
) {
  const expectedRepository = releaseRepository(repository).toLowerCase();
  assert(/^[a-f0-9]{40}$/.test(revision), 'CI检查需要完整提交号');
  const deadline = now() + 20 * 60_000;
  while (now() < deadline) {
    const result = await request(
      `repos/${repository}/actions/workflows/ci.yml/runs?event=push&head_sha=${revision}&per_page=1`,
    );
    assert(Array.isArray(result.workflow_runs), 'CI运行查询结果无效');
    const run = result.workflow_runs[0];
    if (run) {
      assert(
        run.head_sha === revision &&
          run.head_repository?.full_name?.toLowerCase() === expectedRepository &&
          run.path === '.github/workflows/ci.yml' &&
          run.event === 'push',
        'CI运行与目标提交、仓库或工作流不匹配',
      );
      if (run.status === 'completed') {
        assert.equal(run.conclusion, 'success', `CI未通过：${run.conclusion} ${run.html_url}`);
        assert(
          Number.isSafeInteger(run.id) && Number.isSafeInteger(run.run_attempt),
          'CI运行编号无效',
        );
        const { jobs } = await request(
          `repos/${repository}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`,
        );
        assert(Array.isArray(jobs), 'CI作业查询结果无效');
        for (const name of ['checks', 'release']) {
          const matches = jobs.filter((job) => job.name === name);
          assert(
            matches.length === 1 &&
              matches[0].status === 'completed' &&
              matches[0].conclusion === 'success',
            `CI必需作业 ${name} 未通过：${run.html_url}`,
          );
        }
        return run;
      }
    }
    await wait(10_000);
  }
  assert.fail(`等待提交 ${revision} 的CI超时（20分钟），未上传或部署`);
}
