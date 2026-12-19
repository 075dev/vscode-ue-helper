/**
 * releaseWorkflow.test.ts —— GitHub Release 工作流漂移守护
 *
 * 发布策略是「只做 GitHub Release」：打 `v*` tag 时跑门禁、打 win32-x64 VSIX、
 * 挂到 GitHub Release，**不接 Marketplace / Open VSX**（仓库不配置 VSCE_PAT）。
 *
 * 本测试解析 `.github/workflows/release.yml`，钉住以下事实，防止以后被悄悄改掉：
 *   1. 触发条件 = push 的 `v*` tag；权限 contents: write（创建 Release 必需）
 *   2. ubuntu-latest + Node 20 + npm ci
 *   3. 依次执行 npm run verify、npx vsce package --target win32-x64
 *   4. 有 Release 上传步骤，上传 *.vsix 且开启 generate_release_notes
 *   5. 不出现 VSCE_PAT / ovsx / marketplace 发布痕迹
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';

const root = resolve(__dirname, '../../..');
const WORKFLOW_PATH = resolve(root, '.github/workflows/release.yml');

type Step = {
  name?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  if?: string;
};

type Workflow = {
  name?: string;
  on?: { push?: { tags?: string[] } };
  permissions?: Record<string, string>;
  jobs?: Record<string, { 'runs-on'?: string; steps?: Step[] }>;
};

const workflow = parseYaml(readFileSync(WORKFLOW_PATH, 'utf8')) as Workflow;
const jobs = Object.values(workflow.jobs ?? {});
const steps = jobs.flatMap((job) => job.steps ?? []);
const runs = steps
  .map((step) => step.run)
  .filter((run): run is string => typeof run === 'string')
  .join('\n');

describe('release.yml 发布策略', () => {
  it('tag 触发：push tags 含 v*', () => {
    expect(workflow.on?.push?.tags).toEqual(['v*']);
    // 不允许额外挂 branch 触发（否则每次 push main 都会发 Release）
    expect(Object.keys(workflow.on ?? {})).toEqual(['push']);
  });

  it('权限 contents: write（创建 GitHub Release 必需）', () => {
    expect(workflow.permissions?.['contents']).toBe('write');
  });

  it('ubuntu-latest + Node 20 + npm ci', () => {
    expect(jobs.length).toBeGreaterThan(0);
    for (const job of jobs) {
      expect(job['runs-on']).toBe('ubuntu-latest');
    }
    const setupNode = steps.find((step) => step.uses?.startsWith('actions/setup-node@'));
    expect(setupNode?.with?.['node-version']).toBe(20);
    expect(runs).toContain('npm ci');
  });

  it('先跑 npm run verify，再打 win32-x64 VSIX', () => {
    const verifyIndex = runs.indexOf('npm run verify');
    const packageIndex = runs.indexOf('vsce package --target win32-x64');
    expect(verifyIndex).toBeGreaterThanOrEqual(0);
    expect(packageIndex).toBeGreaterThan(verifyIndex);
    // 入口是 out/extension.js（package.json#main），打包前必须有构建产物
    expect(runs.indexOf('npm run build')).toBeGreaterThanOrEqual(0);
    expect(runs.indexOf('npm run build')).toBeLessThan(packageIndex);
  });

  it('上传 *.vsix 到 GitHub Release 并自动生成 release notes', () => {
    const releaseStep = steps.find((step) => step.uses?.startsWith('softprops/action-gh-release@'));
    expect(releaseStep).toBeDefined();
    expect(String(releaseStep?.with?.['files'])).toContain('*.vsix');
    expect(releaseStep?.with?.['generate_release_notes']).toBe(true);
  });

  it('不接 Marketplace / Open VSX：无 VSCE_PAT、无 vsce publish、无 ovsx', () => {
    // 只检查解析后的 YAML 数据（注释被 parser 丢弃）—— 防止在 env / run / with 里
    // 悄悄接回 Marketplace 发布或引用 PAT。
    const workflowData = JSON.stringify(workflow);
    expect(workflowData).not.toMatch(/VSCE_PAT/);
    expect(workflowData).not.toMatch(/vsce\s+publish/);
    expect(workflowData).not.toMatch(/ovsx/i);
    expect(workflowData).not.toMatch(/marketplace/i);
  });
});
