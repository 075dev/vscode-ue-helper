/**
 * ueVersionChecks.test.ts —— 诊断中的 UE 版本 × 能力矩阵检查单测
 *
 * [借鉴 unreal-engine-mcp 的 ue_status / 版本兼容表]
 * [clangd 实际版本 vs 推荐版本] advisory 检查（pass / warn / skip 三分支）
 */

import { describe, it, expect } from 'vitest';
import { checkUeVersionAndCapabilities } from '@clangd/diagnostics/checks';
import type { ClangdVersionInfo } from '@clangd/locator/clangdLocator';

function clangdVersion(raw: string, major: number, minor = 0, patch = 0): ClangdVersionInfo {
  return { raw, major, minor, patch };
}

describe('checkUeVersionAndCapabilities', () => {
  it('Given 受支持的 UE 版本 When 检查 Then 版本项 pass 且能力项 pass', () => {
    const checks = checkUeVersionAndCapabilities('5.4');
    const version = checks.find((c) => c.name === 'ueVersion');
    const capabilities = checks.find((c) => c.name === 'ueCapabilities');

    expect(version?.status).toBe('pass');
    expect(version?.message).toContain('5.4');
    expect(version?.detail).toContain('clangd 17');
    expect(capabilities?.status).toBe('pass');
    expect(capabilities?.message).toContain('全部可用');
  });

  it('Given 低于最低支持版本 When 检查 Then 版本项 fail 并给出最低版本号', () => {
    const checks = checkUeVersionAndCapabilities('5.1');
    const version = checks.find((c) => c.name === 'ueVersion');

    expect(version?.status).toBe('fail');
    expect(version?.severity).toBe('warning');
    expect(version?.message).toContain('5.2');
  });

  it('Given 低版本 When 检查 Then 能力项列出不可用能力', () => {
    const checks = checkUeVersionAndCapabilities('5.0');
    const capabilities = checks.find((c) => c.name === 'ueCapabilities');

    expect(capabilities?.status).toBe('warn');
    expect(capabilities?.detail).toContain('response');
  });

  it('Given 无版本来源 When 检查 Then 三项都是 skip 而非 fail', () => {
    const checks = checkUeVersionAndCapabilities(null);
    expect(checks).toHaveLength(3);
    expect(checks.every((c) => c.status === 'skip')).toBe(true);
    expect(checks.every((c) => c.severity === 'info')).toBe(true);
  });

  it('Given 无法解析的版本串 When 检查 Then 同样按未知版本处理', () => {
    const checks = checkUeVersionAndCapabilities('unknown');
    expect(checks.every((c) => c.status === 'skip')).toBe(true);
  });

  it('Given UE 5.5 When 检查 Then 不臆造 clangd 版本', () => {
    const checks = checkUeVersionAndCapabilities('5.5');
    const version = checks.find((c) => c.name === 'ueVersion');
    expect(version?.detail).toContain('Epic');
  });

  describe('[clangd 实际版本 vs UE 推荐版本]', () => {
    it('Given UE 5.4 + 实际 clangd 17 When 检查 Then clangdVersion pass', () => {
      const checks = checkUeVersionAndCapabilities('5.4', clangdVersion('17.0.3', 17));
      const clangd = checks.find((c) => c.name === 'clangdVersion');

      expect(clangd?.status).toBe('pass');
      expect(clangd?.severity).toBe('info');
      expect(clangd?.message).toContain('17.0.3');
      expect(clangd?.message).toContain('17');
    });

    it('Given UE 5.4 + 实际 clangd 16 When 检查 Then warn 且文案含实际与建议版本', () => {
      const checks = checkUeVersionAndCapabilities('5.4', clangdVersion('16.0.6', 16));
      const clangd = checks.find((c) => c.name === 'clangdVersion');

      expect(clangd?.status).toBe('warn');
      expect(clangd?.severity).toBe('warning');
      expect(clangd?.message).toContain('16.0.6');
      expect(clangd?.message).toContain('17');
      // 只提示：不自动安装 / 不切换，细节里给出可执行建议
      expect(clangd?.detail).toContain('vscodeUEHelper.clangdPath');
    });

    it('Given UE 5.3 + 实际 clangd 16.0.6 When 检查 Then 主版本一致即 pass（补丁差异不报）', () => {
      const checks = checkUeVersionAndCapabilities('5.3', clangdVersion('16.0.0', 16));
      expect(checks.find((c) => c.name === 'clangdVersion')?.status).toBe('pass');
    });

    it('Given 实际 clangd 版本未知 When 检查 Then skip 而不是 warn', () => {
      for (const actual of [null, undefined]) {
        const checks = checkUeVersionAndCapabilities('5.4', actual);
        const clangd = checks.find((c) => c.name === 'clangdVersion');
        expect(clangd?.status).toBe('skip');
        expect(clangd?.severity).toBe('info');
      }
    });

    it('Given UE 5.5（无推荐版本）When 检查 Then skip（不猜建议版本）', () => {
      const checks = checkUeVersionAndCapabilities('5.5', clangdVersion('19.1.0', 19));
      const clangd = checks.find((c) => c.name === 'clangdVersion');

      expect(clangd?.status).toBe('skip');
      expect(clangd?.detail).toContain('19.1.0');
    });

    it('Given 引擎版本未知 When 检查 Then clangdVersion 也是 skip（无参照不误报）', () => {
      const checks = checkUeVersionAndCapabilities(null, clangdVersion('16.0.6', 16));
      expect(checks.find((c) => c.name === 'clangdVersion')?.status).toBe('skip');
    });

    it('Given 实际版本与建议一致 When 检查 Then 不改变其它检查的结论', () => {
      const withVersion = checkUeVersionAndCapabilities('5.4', clangdVersion('17.0.0', 17));
      const without = checkUeVersionAndCapabilities('5.4');
      const onlyClangdRelated = (checks: typeof withVersion): typeof withVersion =>
        checks.filter((c) => c.name !== 'clangdVersion');
      expect(onlyClangdRelated(withVersion)).toEqual(onlyClangdRelated(without));
    });
  });
});
