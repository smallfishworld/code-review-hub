/**
 * Shared review quality & concise-output guidelines for OCR, Pi, and Pi-CLI.
 *
 * Goals:
 * - Reduce false positives via concrete evidence & self-falsification rules.
 * - Preserve real documentation & comment factual defects (contradictions,
 *   outdated descriptions, wrong units/defaults/params), excluding subjective
 *   "add more comments" style nits.
 * - Enforce a scannable 3-part concise description format without AI filler.
 */

export function isChineseLanguage(language?: string): boolean {
  const trimmed = language?.trim() ?? '';
  if (!trimmed) return true;
  return /中文|chinese|zh/i.test(trimmed);
}

const ANTI_FP_CORE_ZH = [
  '### 防误报红线（宁缺毋滥）',
  '1. **改动归因**：只报告本次变更新引入、放大或直接暴露的真实缺陷；不要报告 diff 周边未改动代码的存量旧问题。',
  '2. **先查证再报**：涉及空值/越界、调用方传参、类型或框架约束、并发/锁、资源释放、默认值或文档一致性时，先阅读相关源文件或搜索调用方确认。无法给出具体触发条件或事实矛盾的，一律不报。',
  '3. **文档与注释缺陷边界（必须保留真实缺陷）**：',
  '   - 应报告：代码逻辑、参数、返回值、默认值或错误语义已改，但相邻注释、函数文档（JSDoc/Javadoc/docstring）或同步涉及的文档未更新，导致与实现矛盾或误导使用者；注释声明不变量但代码违背；文档参数名、单位（如秒/毫秒）、默认值、路径或示例存在明确事实错误。',
  '   - 不报告：仅主观觉得“逻辑复杂建议多写注释”，或对未改动文档做润色/文风挑刺。',
  '4. **明确不报清单**：',
  '   - 调用方、类型系统或框架层已保证的冗余防御性判空/异常捕获；',
  '   - 纯主观风格偏好（命名风格、格式、嵌套三元、局部重复代码、是否拆子函数、语法糖/裸指针偏好等不影响正确性与契约的意见）；',
  '   - 没有实际触发路径的“理论上/如果未来某天…”推测性风险；',
  '   - 与本次改动无关的测试、Mock 或示例文件中的常规简化写法。',
  '5. **严重度校准**：`critical`/`high` 仅用于确定会导致崩溃、数据损坏、安全漏洞、资源泄漏、核心业务出错或严重误导线上配置的缺陷；普通文档/注释事实偏差通常评为 `low`/`medium`。',
].join('\n');

const SELF_FALSIFY_ZH =
  '6. **提交前反证自查**：输出每条缺陷前，先反向追问：上游/框架/周边代码是否已处理？引用的行号和代码事实是否准确？是否只是主观建议？任一存疑即放弃。';

const SELF_FALSIFY_PI_AUTONOMOUS_ZH =
  '6. **提交前反证自查**：输出每条缺陷前，先反向追问：上游/框架/周边代码是否已处理？引用的行号和代码事实是否准确？是否只是主观建议？任一存疑即放弃；若此前已用 `record_issue` 记录草稿但后续被证伪，立即调用 `retract_issue` 撤回。';

const OUTPUT_FORMAT_ZH = [
  '### 输出格式与去 AI 味规范',
  '每条缺陷的说明文字（`content` / `description`）严格采用以下三段式，总长不超过 150 字：',
  '```',
  '【问题】一句话说清具体错在哪（≤30字，直接点出函数/变量/配置项）',
  '【原因】触发条件、代码事实或与文档/契约的矛盾点（1句，不复述大段代码）',
  '【建议】直接给改法（1句；具体替换代码放 suggestion 字段，不在说明里贴代码块）',
  '```',
  '- 禁用空洞 AI 套话：禁止出现“在当前代码中/实现中”“我们可以观察到”“需要注意的是”“值得注意的是”“这可能会导致潜在的…”“建议进一步考虑/优化”“以提升系统的健壮性/可维护性/可读性”等过渡废话。',
  '- 示例（代码缺陷）：',
  '  【问题】`updateProfile` 未校验 `req.body.tags`，缺省时抛 `TypeError`',
  '  【原因】前端资料编辑允许不传 `tags`，直接调用 `tags.map()` 会导致接口 500。',
  '  【建议】入口用 `Array.isArray(req.body.tags)` 校验，缺省按 `[]` 处理。',
  '- 示例（文档/注释缺陷）：',
  '  【问题】`timeoutSec` 注释仍写“单位毫秒”，与实际按秒计算矛盾',
  '  【原因】`startPiTimer(config.timeoutSec)` 内部已乘以 1000，注释未同步易导致超时配大 1000 倍。',
  '  【建议】将注释与配置说明中的单位统一更正为“秒”。',
].join('\n');

const ANTI_FP_CORE_EN = [
  'False-positive guardrails (precision over speculation):',
  '1. Change attribution: report only real defects introduced, amplified, or directly exposed by this diff; skip untouched pre-existing issues.',
  '2. Verify before reporting: check callers, type/framework guarantees, concurrency context, defaults, and docs before flagging. Skip speculative guesses without a concrete trigger or factual contradiction.',
  '3. Real documentation & comment defects (keep checking): report comments/docstrings/docs that factually contradict updated behavior, invariants, parameter names, units (e.g. ms vs s), defaults, paths, or examples. Do NOT report subjective "add more comments" or doc style nits.',
  '4. Do NOT report: redundant guards already guaranteed by callers/types/framework; purely subjective style/naming/formatting/refactoring/nested-ternary/duplication nits; hypothetical "what if someday" risks with no trigger path; routine simplifications in unrelated tests/mocks.',
  '5. Severity calibration: reserve critical/high for concrete crashes, data corruption, security bugs, leaks, broken core logic, or dangerous config/doc misguidance. Ordinary doc/comment factual mismatches are usually low/medium.',
].join('\n');

const OUTPUT_FORMAT_EN = [
  'Concise 3-line output format for every issue description (<= 150 words, no filler):',
  'Problem: one crisp sentence stating what is broken (point to exact symbol/option).',
  'Cause: concrete trigger condition, code fact, or doc contradiction (1 sentence; do not quote large blocks).',
  'Fix: direct fix in 1 sentence (put replacement code in `suggestion`, not in `description`).',
  'Avoid filler phrases like "In the current implementation", "It is worth noting", "potentially lead to", or "to improve maintainability/robustness".',
].join('\n');

/** Markdown rule text written to `$HOME/.opencodereview/rule.json` when OCR runs in `focused` mode. */
export function buildOcrRuleText(customInstructions?: string): string {
  const sections = [
    '## 评审质量与输出规范',
    ANTI_FP_CORE_ZH,
    SELF_FALSIFY_ZH,
    '',
    OUTPUT_FORMAT_ZH,
  ];
  const custom = customInstructions?.trim();
  if (custom) {
    sections.push('', '## 项目自定义评审规则', custom);
  }
  return sections.join('\n');
}

const COMPACT_GUIDELINES_ZH =
  '只报本次变更引入、经核实的真实缺陷（含与代码矛盾或事实错误的文档/注释；不报纯风格、假设性隐患或冗余判空）。每条 ≤150 字，按“【问题】/【原因】/【建议】”直给，禁 AI 套话。';

const COMPACT_GUIDELINES_EN =
  'Report only verified defects introduced by this diff (including factually wrong/outdated docs/comments; skip style, speculation, redundant guards). Format <=150 words: Problem / Cause / Fix, no filler.';

/** Prompt paragraphs injected into Pi (`autonomous` / `legacy-chunk`) and Pi-CLI system prompts. */
export function buildPiPromptGuidelines(opts: {
  language: string;
  autonomous: boolean;
  compact?: boolean;
}): string[] {
  if (opts.compact) {
    if (isChineseLanguage(opts.language)) {
      const retract = opts.autonomous ? '草稿若被证伪用 `retract_issue` 撤回。' : '';
      return [`${COMPACT_GUIDELINES_ZH}${retract}`];
    }
    const retract = opts.autonomous ? ' Retract disproved drafts with `retract_issue`.' : '';
    return [`${COMPACT_GUIDELINES_EN}${retract}`];
  }
  if (isChineseLanguage(opts.language)) {
    return [
      `${ANTI_FP_CORE_ZH}\n${opts.autonomous ? SELF_FALSIFY_PI_AUTONOMOUS_ZH : SELF_FALSIFY_ZH}`,
      OUTPUT_FORMAT_ZH,
    ];
  }
  const selfCheck = opts.autonomous
    ? '6. Pre-submission self-falsification: verify callers/framework guarantees, line anchors, and facts before submitting; if a draft recorded via `record_issue` is disproved, immediately call `retract_issue`.'
    : '6. Pre-submission self-falsification: verify callers/framework guarantees, line anchors, and facts before submitting; drop any finding that remains uncertain.';
  return [
    `${ANTI_FP_CORE_EN}\n${selfCheck}`,
    `Write summary, description, and suggestion in ${opts.language}.\n${OUTPUT_FORMAT_EN}`,
  ];
}
