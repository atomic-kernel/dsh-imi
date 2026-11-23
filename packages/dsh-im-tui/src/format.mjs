/** Formatting and parsing helpers shared by the bridge. Keep them pure. */

export function shortId(id) {
  return String(id).slice(0, 8);
}

/** Extract the text blocks of an assistant message. */
export function assistantText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim();
}

/** Split long text for chat platforms with a hard length limit. */
export function chunkText(text, maxLength = 3500) {
  const input = String(text ?? '').trim();
  if (!input) return [];
  if (input.length <= maxLength) return [input];
  const chunks = [];
  let rest = input;
  while (rest.length > maxLength) {
    let cut = rest.lastIndexOf('\n', maxLength);
    if (cut < Math.floor(maxLength * 0.5)) cut = maxLength;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

export function formatApproval(request) {
  const localized = request.displayReason?.zh ?? request.displayReason?.en;
  const reason = localized ?? request.reason ?? '需要你的确认';
  return [
    `[审批] 工具：${request.toolName}`,
    `原因：${reason}`,
    '回复「允许」执行一次，或「拒绝」；若在群聊，请 @我 或引用这条消息。',
  ].join('\n');
}

export function formatQuestion(question, index, total) {
  const lines = [];
  if (total > 1) lines.push(`[提问 ${index + 1}/${total}]${question.header ? ` ${question.header}` : ''}`);
  else if (question.header) lines.push(`[提问] ${question.header}`);
  lines.push(question.question);
  if (question.detail) lines.push(question.detail);
  if (Array.isArray(question.options) && question.options.length) {
    question.options.forEach((option, i) => {
      lines.push(`${i + 1}. ${option.label}${option.description ? ` — ${option.description}` : ''}`);
    });
    lines.push(question.multiSelect ? '回复序号或选项文字，多选用逗号分隔（如 1,3）；也可直接输入自定义答案。若在群聊，请 @我 或引用这条消息。' : '回复序号或选项文字；也可直接输入自定义答案。若在群聊，请 @我 或引用这条消息。');
  } else {
    lines.push('直接回复你的答案。');
  }
  return lines.join('\n');
}

function matchOption(token, options) {
  const text = token.trim();
  if (!text) return null;
  const asNumber = Number(text);
  if (Number.isInteger(asNumber) && asNumber >= 1 && asNumber <= options.length) {
    return options[asNumber - 1].label;
  }
  const byLabel = options.find((option) => option.label.toLowerCase() === text.toLowerCase());
  return byLabel?.label ?? null;
}

/**
 * Parse one chat reply into an AskUserQuestionAnswerItem.
 * Returns null when the reply is not a valid choice for an approval/plan-review
 * question (the bridge re-asks instead of inventing an answer).
 */
export function parseQuestionAnswer(text, question) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const intent = question.intent?.kind;
  const options = Array.isArray(question.options) ? question.options : [];
  if (intent === 'approval' || intent === 'plan-review') {
    const label = matchOption(raw, options);
    return label ? { id: question.id, selected: [label] } : null;
  }
  if (!options.length) {
    return { id: question.id, selected: [], custom: raw };
  }
  if (question.multiSelect) {
    const tokens = raw.split(/[,，、\s]+/).filter(Boolean);
    const labels = tokens.map((token) => matchOption(token, options));
    if (labels.every(Boolean)) return { id: question.id, selected: labels };
    const first = matchOption(tokens[0], options);
    if (!first) return { id: question.id, selected: [], custom: raw };
    return { id: question.id, selected: [first], custom: tokens.slice(1).join(' ') || undefined };
  }
  const label = matchOption(raw, options);
  if (label) return { id: question.id, selected: [label] };
  return { id: question.id, selected: [], custom: raw };
}

export function formatSessions(records, titles, limit = 10) {
  const titleMap = new Map();
  for (const item of titles ?? []) {
    if (item?.status !== 'fulfilled') continue;
    const observed = item.value;
    if (observed?.session?.id) titleMap.set(observed.session.id, observed.title?.title ?? '');
  }
  const rows = records.slice(0, limit).map((record, i) => {
    const id = record.header.id;
    const title = titleMap.get(id) || '(无标题)';
    const cwd = record.header.cwd ? ` · ${record.header.cwd}` : '';
    const live = record.live ? ' · live' : '';
    return `${i + 1}. ${title}  (${shortId(id)})${cwd}${live}`;
  });
  return [
    `会话（新→旧，共 ${records.length} 个，显示前 ${rows.length} 个）：`,
    ...rows,
    '用 /resume <序号|会话id> 切换本窗口的会话。',
  ].join('\n');
}

export function formatModel(selection) {
  if (!selection) return '未设置';
  const effort = selection.reasoningEffort ? ` · effort=${selection.reasoningEffort}` : '';
  return `${selection.provider}/${selection.model}${effort}`;
}

export const HELP_TEXT = [
  '单窗口会话命令：',
  '/help                    这条帮助',
  '/new                     新建会话（替换当前会话）',
  '/resume <序号|会话id>     切换/恢复已有会话',
  '/exit                    退出当前会话，窗口保留',
  '/sessions                列出最近会话',
  '/workspace [路径]         查看或切换当前会话工作目录',
  '/model [provider/model]  查看或切换当前会话模型',
  '/reasoning <effort>      切换当前模型推理强度',
  '/permission [名称]        查看或切换权限预设',
  '/status                  当前会话、输出点与占用状态',
  '/cancel                  取消待处理的审批/问答',
  '/stop                    中止当前任务',
  '/goal ...                交给宿主 /goal 命令',
  '/plan ...                交给宿主 /plan 命令',
  '/compact                 交给宿主 /compact 命令',
  '私聊、群里 @我、或回复我的消息都会进入当前窗口；输出发给最后一个 @/回复我的群，或私聊我的人。',
].join('\n');
