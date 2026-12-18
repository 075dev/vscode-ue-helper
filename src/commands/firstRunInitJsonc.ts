/**
 * firstRunInitJsonc —— `.code-workspace` 的 JSONC 文本级定点编辑（纯函数，无 IO）
 *
 * [第 7 步拆分] 从 `firstRunInit.ts` 原样抽出，仅改变文件位置与模块依赖：
 *   - 本模块**不**读写文件、不弹窗、不打日志，只对字符串做扫描与改写；
 *   - 语义与抽取前逐字符一致（含注释 / 尾逗号保留策略、purge 的逗号处理规则）。
 *
 * 调用方：`firstRunInitWorkspaceFile.ts`（写入前改写 + 兜底校验）。
 */

/** [F2-20/§8.9] 无可保留内容时(文件缺失/空文件)整写的最小结构 */
export function defaultInitializedJson(): string {
  return JSON.stringify({ settings: { vscodeUEHelper: { initialized: true } } }, null, 4) + '\n';
}

function isWs(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

/** 返回字符串的结束引号下标(支持转义),找不到返回 -1 */
function findStringEnd(text: string, start: number, quote: string): number {
  let pos = start + 1;
  while (pos < text.length) {
    if (text[pos] === '\\') {
      pos += 2;
      continue;
    }
    if (text[pos] === quote) {
      return pos;
    }
    pos++;
  }
  return -1;
}

/** 从 openIdx 起匹配括号(跳字符串),返回对应的闭括号下标;不匹配返回 -1 */
function matchBrace(text: string, openIdx: number): number {
  const open = text[openIdx];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let pos = openIdx;
  let inString = false;
  let strQuote = '';
  while (pos < text.length) {
    const ch = text[pos];
    if (inString) {
      if (ch === '\\') {
        pos += 2;
        continue;
      }
      if (ch === strQuote) {
        inString = false;
      }
    } else if (ch === '"' || ch === "'") {
      inString = true;
      strQuote = ch;
    } else if (ch === open) {
      depth++;
    } else if (ch === close) {
      depth--;
      if (depth === 0) {
        return pos;
      }
    }
    pos++;
  }
  return -1;
}

/**
 * 在 [from, to) 范围内找属性 key(形如 "key": 或 'key':,key 后允许空白再跟冒号),
 * 返回属性 key 起始引号下标;找不到返回 -1。出现在 value 位置的同名字符串不会命中
 * (因为要求 key 后跟 `:`)。
 */
function findKeyInRange(text: string, from: number, to: number, key: string): number {
  let pos = from;
  while (pos < to) {
    const double = text.indexOf('"', pos);
    const single = text.indexOf("'", pos);
    let quote: number;
    let q: string;
    if (double === -1 && single === -1) {
      break;
    }
    if (double === -1) {
      quote = single;
      q = "'";
    } else if (single === -1) {
      quote = double;
      q = '"';
    } else {
      quote = Math.min(double, single);
      q = text[quote] ?? '"';
    }
    if (quote >= to) {
      break;
    }
    const end = findStringEnd(text, quote, q);
    if (end === -1) {
      break;
    }
    if (end < to && text.slice(quote + 1, end) === key) {
      let k = end + 1;
      while (k < to && isWs(text[k])) {
        k++;
      }
      if (text[k] === ':') {
        return quote;
      }
    }
    pos = quote + 1;
  }
  return -1;
}

/** 返回属性 key(引号起始下标)之后的值起始下标;不是属性/找不到返回 -1 */
function valueAfterKey(text: string, keyStart: number): number {
  const q = text[keyStart];
  if (q !== '"' && q !== "'") {
    return -1;
  }
  const keyEnd = findStringEnd(text, keyStart, q);
  if (keyEnd === -1) {
    return -1;
  }
  let pos = keyEnd + 1;
  while (pos < text.length && isWs(text[pos])) {
    pos++;
  }
  if (text[pos] !== ':') {
    return -1;
  }
  pos++;
  while (pos < text.length && isWs(text[pos])) {
    pos++;
  }
  return pos;
}

/** 返回值从 start 起到结束后的下标(支持对象/数组/字符串/字面量) */
function valueEnd(text: string, start: number): number {
  const c = text[start];
  if (c === '{' || c === '[') {
    const close = matchBrace(text, start);
    return close === -1 ? -1 : close + 1;
  }
  if (c === '"' || c === "'") {
    const end = findStringEnd(text, start, c);
    return end === -1 ? -1 : end + 1;
  }
  let pos = start;
  while (
    pos < text.length &&
    !isWs(text[pos]) &&
    text[pos] !== ',' &&
    text[pos] !== '}' &&
    text[pos] !== ']'
  ) {
    pos++;
  }
  return pos;
}

/** 返回 openIdx 所在行的行首缩进(插入新行对齐用) */
function indentOf(text: string, openIdx: number): string {
  const lineStart = text.lastIndexOf('\n', openIdx - 1) + 1;
  const line = text.slice(lineStart, openIdx);
  return line.match(/^[ \t]*/)?.[0] ?? '';
}

/** 在文本中查找属性 key 的值为对象的属性,返回该对象 `{...}` 的开闭下标;找不到返回 null */
function findKeyObject(text: string, key: string): { open: number; close: number } | null {
  let searchFrom = 0;
  for (;;) {
    const idx = findKeyInRange(text, searchFrom, text.length, key);
    if (idx === -1) {
      return null;
    }
    const valueStart = valueAfterKey(text, idx);
    if (valueStart !== -1 && text[valueStart] === '{') {
      const close = matchBrace(text, valueStart);
      if (close !== -1) {
        return { open: valueStart, close };
      }
    }
    searchFrom = idx + 1;
  }
}

/** 在对象 [open, close] 内定点设置布尔属性:已存在 → 替换值为 true;不存在 → 在 `{` 后插入 */
function setBooleanKeyInObject(
  raw: string,
  open: number,
  close: number,
  key: string,
  indent: string,
): string {
  const keyIdx = findKeyInRange(raw, open + 1, close, key);
  if (keyIdx !== -1) {
    const valueStart = valueAfterKey(raw, keyIdx);
    if (valueStart !== -1) {
      const end = valueEnd(raw, valueStart);
      if (end !== -1) {
        return raw.slice(0, valueStart) + 'true' + raw.slice(end);
      }
    }
  }
  const suffix = `\n${indent}  "${key}": true,`;
  return raw.slice(0, open + 1) + suffix + raw.slice(open + 1);
}

/**
 * 收集所有"属性 key 形式"的 vscodeUEHelper 出现位置,返回每个出现的
 * { start, end, isObject } 列表。start/end 是属性名起始引号到 value 结束下标的范围。
 * isObject: value 形态是否为 `{...}`。
 */
function findAllVscodeUEHelperRanges(
  raw: string,
): Array<{ start: number; end: number; isObject: boolean }> {
  const ranges: Array<{ start: number; end: number; isObject: boolean }> = [];
  let searchFrom = 0;
  for (;;) {
    const idx = findKeyInRange(raw, searchFrom, raw.length, 'vscodeUEHelper');
    if (idx === -1) {
      break;
    }
    const valueStart = valueAfterKey(raw, idx);
    if (valueStart === -1) {
      searchFrom = idx + 1;
      continue;
    }
    const valueEndIdx = valueEnd(raw, valueStart);
    if (valueEndIdx === -1) {
      searchFrom = idx + 1;
      continue;
    }
    ranges.push({ start: idx, end: valueEndIdx, isObject: raw[valueStart] === '{' });
    searchFrom = valueEndIdx;
  }
  return ranges;
}

/**
 * 删除文本中所有"非对象形态"的 `vscodeUEHelper` 属性条目(即 value 不是 `{...}`
 * 的形态:数组、字符串、数字、null、布尔等),同时清理与之相连的逗号。
 *
 * 背景:`json5` 对同名重复 key 取最后一个值,而 setInitializedInJsonc 走"settings
 * 内插入",如果文件里已存在非对象的 vscodeUEHelper(老插件版本写过的数组、用户
 * 手编错误形态、模板覆盖等),新写入会被旧值"压住",再读时仍然看不到
 * initialized=true → 反复提示初始化。这里在写入前先做一次文本级清理,
 * 保证最终 json5.parse 出的 settings.vscodeUEHelper 一定是新值。
 *
 * 同时清理顶层 vscodeUEHelper(防止旧版把它写到 settings 之外)。
 *
 * **对象形态的 vscodeUEHelper 不在此删除**——对象形态会走正常的
 * setBooleanKeyInObject,保留对象内部用户其他键(注释/尾逗号同样保留)。
 *
 * 限制:仅识别属性 key 位置的 vscodeUEHelper(后续必须是 `:`),不会误删
 * value 中的同名字符串。
 */
/**
 * 抹除 raw 文本中所有"非对象形态"的 vscodeUEHelper,以及"位于 settings 块之外"
 * 的对象形态 vscodeUEHelper。同时清理与之相连的逗号。
 *
 * 为什么剔除 settings 之外的对象形态:`isFirstRunVscodeWorkspace` 兜底扫描
 * 任意嵌套位置,理论上即使顶层有 initialized=true 也能识别;但写入走
 * "settings.vscodeUEHelper"是真相源,把顶层形态剔掉可以让写入路径走得更干净。
 * 反之,settings 内的对象形态不能碰——用户可能在 vscodeUEHelper 里放了别的键,
 * 不应破坏。
 */
function purgeVscodeUEHelperOutsideTarget(raw: string): string {
  const settings = findKeyObject(raw, 'settings');
  const settingsInsideStart = settings ? settings.open : Number.POSITIVE_INFINITY;
  const settingsInsideEnd = settings ? settings.close : -1;

  const ranges = findAllVscodeUEHelperRanges(raw).filter((r) => {
    // 剔除:非对象形态 + 对象形态但不在 settings 块内
    if (!r.isObject) {
      return true;
    }
    return r.start < settingsInsideStart || r.end > settingsInsideEnd + 1;
  });
  if (ranges.length === 0) {
    return raw;
  }

  let result = raw;
  for (let i = ranges.length - 1; i >= 0; i--) {
    const range = ranges[i];
    if (!range) {
      continue;
    }
    const { start, end } = range;
    let deleteEnd = end;
    while (deleteEnd < result.length && isWs(result[deleteEnd])) {
      deleteEnd++;
    }
    let deleteStart = start;
    while (deleteStart > 0 && isWs(result[deleteStart - 1])) {
      deleteStart--;
    }
    // 删除属性时**只能吃掉一个逗号**：属性后面有逗号（不是末尾项）就删后面的，
    // 保留前面的；属性是末尾项（后面没有逗号，可能是 `}` 或尾逗号写法）才删
    // 前面的。旧实现两头都删，产出 `"folders":[],"settings":...` 这类缺逗号的
    // 非法 JSONC —— 之前被「校验失败 → 最小 JSON 覆盖」的兜底吞掉，表现为用户
    // 的 folders / settings 静默丢失。
    if (result[deleteEnd] === ',') {
      deleteEnd++;
      while (deleteEnd < result.length && isWs(result[deleteEnd])) {
        deleteEnd++;
      }
    } else if (deleteStart > 0 && result[deleteStart - 1] === ',') {
      deleteStart--;
      while (deleteStart > 0 && isWs(result[deleteStart - 1])) {
        deleteStart--;
      }
    }
    result = result.slice(0, deleteStart) + result.slice(deleteEnd);
  }
  return result;
}

/**
 * 在 JSONC 文本中定点设置 `settings.vscodeUEHelper.initialized = true`,保留注释。
 *
 * [F2-20/§8.9] 不做整体 JSON 重序列化(那会毁掉 .code-workspace 的注释/尾逗号),
 * 而是字符串级定点手术:
 *   0. 先调用 purgeVscodeUEHelperOutsideTarget 抹除所有非对象形态 vscodeUEHelper
 *      + 所有位于 settings 块外的 vscodeUEHelper(对象/非对象),保证后续 json5
 *      parse 读到的 settings.vscodeUEHelper 一定是我们新写的对象,不被旧值污染;
 *   1. 已有 vscodeUEHelper 对象 → 替换/插入 initialized 属性;
 *   2. 只有 settings 对象 → 在 settings 内插入 vscodeUEHelper;
 *   3. 都没有 → 文档末尾(最后一个 `}`)前插入 settings 块;
 *      找不到对象边界(无 `}`)则**原样返回**,由调用方校验后拒绝写入。
 * 插入均为 JSONC 合法写法(允许尾逗号),调用方会再 json5 解析校验,
 * 校验失败时抛错并保留原文件(不整写覆盖)。
 */
export function setInitializedInJsonc(raw: string): string {
  const purged = purgeVscodeUEHelperOutsideTarget(raw);

  // 情况 1:已有 vscodeUEHelper 对象
  const vuh = findKeyObject(purged, 'vscodeUEHelper');
  if (vuh) {
    return setBooleanKeyInObject(
      purged,
      vuh.open,
      vuh.close,
      'initialized',
      indentOf(purged, vuh.open),
    );
  }

  // 情况 2:有 settings 对象但没有 vscodeUEHelper → 在 settings 内插入
  const settings = findKeyObject(purged, 'settings');
  if (settings) {
    const childIndent = indentOf(purged, settings.open) + '  ';
    const suffix = `\n${childIndent}"vscodeUEHelper": { "initialized": true },`;
    return purged.slice(0, settings.open + 1) + suffix + purged.slice(settings.open + 1);
  }

  // 情况 3:都没有 → 文档末尾插入 settings 块(前面已含尾逗号则不再加逗号)
  const lastBrace = purged.lastIndexOf('}');
  if (lastBrace === -1) {
    // 没有可定位的对象边界 → 原样返回，交给调用方的兜底校验拒绝写入。
    // 这里**不能**回退成 defaultInitializedJson()：那会用最小结构整体覆盖用户的
    // `.code-workspace`（folders / settings / 注释全部丢失）。
    return purged;
  }
  const head = purged.slice(0, lastBrace).trimEnd();
  // 空对象 {} → 直接整写最小结构,避免产生 `{,` 非法片段
  if (head === '{') {
    return defaultInitializedJson();
  }
  const base = indentOf(purged, lastBrace);
  const hasTrailingComma = head.endsWith(',');
  const block =
    `${hasTrailingComma ? '' : ','}\n` +
    `${base}  "settings": {\n` +
    `${base}    "vscodeUEHelper": { "initialized": true }\n` +
    `${base}  }\n${base}`;
  return purged.slice(0, lastBrace) + block + purged.slice(lastBrace);
}
