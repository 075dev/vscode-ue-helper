/**
 * contract.test.ts —— MCP / 命令契约漂移守护
 *
 * `.qiling/planning/context/openapi.yaml` 是 spec-as-is 能力契约。代码演进（新增
 * 命令 / MCP 工具 / 升版本）后契约极易单边漂移，且没有任何编译期约束能发现。
 * 本测试对三处事实做机器校验：
 *
 *   1. 契约 `/mcp/tools/<name>` 的 path 集合 == src/mcp/tools.ts 的 MCP_TOOLS 名称集合
 *   2. 契约 `/commands/<short>` 的 operationId 集合 == package.json contributes.commands
 *   3. info.version == package.json.version
 *
 * 解析用仓库已有的 `yaml` 运行时依赖（v2.9.0），不为此引入新依赖。
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { MCP_TOOLS } from '@mcp/tools';

const root = resolve(__dirname, '../../..');

const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as {
  version: string;
  contributes: { commands: { command: string }[] };
};

const CONTRACT_PATH = resolve(root, '.qiling/planning/context/openapi.yaml');

type Operation = { operationId?: string };
type OpenApiDoc = {
  info: { version: string };
  paths: Record<string, Record<string, Operation>>;
};

const contract = parseYaml(readFileSync(CONTRACT_PATH, 'utf8')) as OpenApiDoc;
const contractPaths = Object.keys(contract.paths);

const MCP_PREFIX = '/mcp/tools/';
const COMMAND_PREFIX = '/commands/';

/** 契约里某前缀下的 path 短名（如 /mcp/tools/ue_build → ue_build） */
function pathIds(prefix: string): string[] {
  return contractPaths.filter((p) => p.startsWith(prefix)).map((p) => p.slice(prefix.length));
}

/** 契约里某前缀下所有 POST 的 operationId（缺 operationId 的端点也会被列进来） */
function operationIds(prefix: string): (string | undefined)[] {
  return contractPaths
    .filter((p) => p.startsWith(prefix))
    .map((p) => contract.paths[p]?.['post']?.operationId);
}

describe('OpenAPI 契约与代码一致性', () => {
  it('契约 MCP path 集合 == MCP_TOOLS 名称集合', () => {
    const contractTools = pathIds(MCP_PREFIX).sort();
    const codeTools = MCP_TOOLS.map((tool) => tool.name).sort();

    // 防止路径前缀写错导致两边都为空「空转通过」
    expect(contractTools.length).toBeGreaterThan(0);
    expect(contractTools).toEqual(codeTools);
  });

  it('契约 command operationId 集合 == package.json 命令集合', () => {
    const rawIds = operationIds(COMMAND_PREFIX);
    // 缺 operationId 的端点直接暴露出来，而不是被 filter 静默吞掉
    expect(rawIds.filter((id) => typeof id !== 'string')).toEqual([]);
    const contractCommands = (rawIds as string[]).sort();
    const pkgCommands = pkg.contributes.commands.map((c) => c.command).sort();

    expect(contractCommands.length).toBeGreaterThan(0);
    expect(contractCommands).toEqual(pkgCommands);
  });

  it('契约 info.version == package.json.version', () => {
    expect(contract.info.version).toBe(pkg.version);
  });
});
