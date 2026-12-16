# bash 调用头单行内联、思考头行数标注、思考宽度默认 80（实现设计）

> 依据：[工具与渲染](../requirements/tools-and-rendering.md) §8、§11；[bash](../requirements/tools/bash.md) §2–§4；
> [命令与配置](../requirements/commands-and-config.md) 的 `/show-thinking` 一节与配置键说明。
> 状态：已评审、已开发，已通过 `npm run build`、`npm test`（2119 / 2118 pass / 1 skip）
> 与 `npm run test:l4`（真实 DSH 0.3.0-rc.2，124 / 124）。
> 范围：`src/output/` 下 3 个文件的小改动 + 1 个常量，加测试与文档同步。不改 `src/session/`、`src/input/`、`backends/`。
> 取代：[思考宽度、N 包裹、todo_write 与 apply_patch 渲染](thinking-width-and-tool-rendering.md) §3.A 中
> 「行数规则不变（`0` 只显示头部，超出追加独立 `...` 行）」与「宽度省略 = 60」两句；该文其余部分仍有效。

## 1. 目标

| # | 需求 | 现状 |
|---|---|---|
| A | bash 调用头：markdown 下 `/show-tools` 行数为 1 且命令不止一行时，只显示第一行 `**bash**(`第一行`)`，不追加 `...` | 显示 `**bash**` + fence，内容是第一行加一行 `...` |
| B | 思考头标注行数：没有省略时是 `思考（共<总行数>行）`，因 `/show-thinking` 行数限制省略时是 `思考（共<总行数>行，仅显示前<显示行数>行）`；思考末尾不再追加 `...` | 思考头是 `[思考]` / `[思考] · Ns`；行数超限时末尾追加一行 `...` |
| C | 思考宽度默认值 60 → 80 | `DEFAULT_THINKING_WIDTH = 60` |

三项互不依赖，都是几行改动，合为一个波次实现。

## 2. 范围与不动项

**改动**

- `src/output/tools/bash.ts`：`bashCall` 一处条件。
- `src/output/truncate.ts`：`truncateText` 改为 `capLines`。
- `src/output/render.ts`：`thinkingHeader`、`renderAssistant` 的思考段。
- `src/output/format.ts`：`DEFAULT_THINKING_WIDTH`。
- `src/window/display-prefs.ts`：第 4 行注释里的默认值。
- 测试、README、CHANGELOG（§6、§7）。

**不动**

- plain 模式的 bash 调用头；markdown 下行数为 0、大于等于 2 或 `-1` 时的形式与 `...` 行。
- `truncateLine` / `truncateLines` / `truncateResult`：工具结果、N、K 摘要、错误文本的 `...` 规则不变。
- 通用工具调用头 `genericCall`、非预期工具调用（强制 plain）、未结束调用警告。
- `/show-thinking` 的语法、校验、回执与持久化（`src/input/`、`src/session/` 不碰），`thinkingPrefs` 不变。
- 正文（text）的渲染、`stripBlankEdges` 本身、machine / blocks。

## 3. 行为定义

### 3.1 bash 调用头（只有 markdown 的一格变化）

记 L = `/show-tools` 行数（经 `argLimit` 后只会是 `-1`、`0` 或大于等于 1），N = 命令行数。

| 条件 | plain | markdown | 变化 |
|---|---|---|---|
| 无命令 | `[bash] ()` | `**bash**()` | 不变 |
| L = 0 且有命令 | `[bash]` | `**bash**` | 不变 |
| N = 1（L 不为 0） | `[bash] (第一行)` | `**bash**(`第一行`)` | 不变 |
| L = 1，N > 1 | `[bash] (第一行` 换行 `...)` | `**bash**(`第一行`)` | **markdown 改为 inline code，不再有 `...`** |
| L 大于等于 2，N > L | `[bash] (前 L 行` 换行 `...)` | `**bash**` + fence（前 L 行 + `...`） | 不变 |
| L 大于等于 2 且 N 不超过 L，或 L = -1 | 全部行 | N > 1 时 `**bash**` + fence，N = 1 时 inline code | 不变 |

- 「第一行」仍按 `argsLineWidth` 截断，超宽时行尾的 `...` 保留：它表示宽度截断，与行数省略无关。
- 已知小瑕疵，不处理：命令以空行开头且 L = 1 时，markdown 显示 `**bash**()`，与「无参数」同形。模型给出的命令以换行开头极罕见，为此加分支不值。

### 3.2 思考头与行数口径

**行数口径**（总行数与显示行数是同一份分行结果，与需求 §8 一致）：

1. 思考文本的 CRLF 归一为 LF。
2. 去掉首尾的空白行。复用正文已在用的 `stripBlankEdges`：只含空格、制表的行算空白行。
3. 按 `\n` 分行，得到的行数就是**总行数**。中间的空行计入行数，也照常显示。
4. **显示行数**：行数限制为 `-1` 或不小于总行数时等于总行数；否则等于行数限制（限制为 0 时是 0）。

显示内容与两个数字由同一次分行产出，不会互相矛盾。末尾换行不算行。

**决策表**（N = 总行数，L = `/show-thinking` 行数；` · Ns` 只在原始时长不小于 1s 时出现，E 通常没有）：

| 情况 | plain | markdown |
|---|---|---|
| 思考文本去掉首尾空白后为空 | 没有思考段（现状不变） | 同左 |
| L = -1，或 N 不超过 L | `[思考（共N行）]` 换行 全部行 | `_思考（共N行）_` 换行 每行加 `> ` |
| L 大于等于 1，N > L | `[思考（共N行，仅显示前L行）]` 换行 前 L 行 | `_思考（共N行，仅显示前L行）_` 换行 前 L 行每行加 `> ` |
| L = 0 | `[思考（共N行，仅显示前0行）]`，只有思考头 | `_思考（共N行，仅显示前0行）_`，只有思考头 |

- 思考末尾不再有表示省略的单独一行 `...`。每行超出宽度时行尾的 `...` 保留。
- E（尝试块）走同一个思考头，规则相同。
- 相对现状的可见变化：思考首尾的空白行不再显示。现状会显示首部空行，并让它占用行数额度；改后与正文一致。
- 已知小瑕疵，不处理：只含 NBSP 等特殊空白的行不被 `stripBlankEdges` 当作空白行。正文一直是这个口径，模型思考里几乎不会出现。

## 4. 逐文件改动

### 4.1 `src/output/format.ts`

```ts
export const DEFAULT_THINKING_WIDTH = 80   // 原为 60
```

三个消费方都 import 这个常量，所以只改这一处：`render.ts` 的 `thinkingPrefs` 回退值、`window/display-prefs.ts` 的默认值与回退值、`input/slash.ts` 里宽度省略时的取值。`src/input/`、`src/window/` 的代码都不用动。

### 4.2 `src/output/truncate.ts`：`truncateText` 改为 `capLines`

```ts
/**
 * Select at most `maxLines` lines and cap each to `maxChars`; no standalone
 * marker — the caller reports the omission itself. `total` is the line count
 * before the limit. `-1` (and any smaller negative) means unlimited and `0`
 * selects no lines. CRLF is normalized; trailing newlines are not lines.
 */
export function capLines(
  text: unknown,
  maxLines: number,
  maxChars: number,
): { lines: string[]; total: number } {
  const value = normalizeLines(text);
  const lines = value === '' ? [] : value.split('\n');
  const limit = maxLines < -1 ? -1 : maxLines;
  return {
    lines: (limit === -1 ? lines : lines.slice(0, limit)).map((line) => truncateLine(line, maxChars)),
    total: lines.length,
  };
}
```

文件头注释里对应的一条同步改写。

**为什么**：`truncateText` 在生产代码里的唯一调用方就是思考段。新需求下思考段不要 `...` 行，却需要总行数和显示行数，由选行函数把行与总行数一并返回最直接。

**为什么改名**：它不再追加省略标记。同文件另外三个 `truncate*` 都是「截断即加 `...`」，继续用这个前缀会让人误读。

### 4.3 `src/output/render.ts`

`thinkingHeader` 多接收总行数与显示行数，时长逻辑不变：

```ts
/** 思考头（tools-and-rendering §8）：`思考（共<总行数>行）`，因行数限制省略时加 `，仅显示前<显示行数>行`；时长 >= 1s 才带 ` · Ns`。 */
function thinkingHeader(total: number, shown: number, thinkingMs: number | undefined, prefs: RenderPrefs | undefined): string {
  const seconds = thinkingMs !== undefined && Number.isFinite(thinkingMs) && thinkingMs >= 1000
    ? Math.floor(thinkingMs / 1000)
    : undefined;
  const label = `思考（共${total}行${shown < total ? `，仅显示前${shown}行` : ''}）`;
  if (isMarkdown(prefs)) {
    return seconds === undefined ? `_${label}_` : `_${label} · ${seconds}s_`;
  }
  return seconds === undefined ? `[${label}]` : `[${label}] · ${seconds}s`;
}
```

`renderAssistant` 的思考段（import 里的 `truncateText` 换成 `capLines`）：

```ts
  if (thinking.enabled && reasoning.trim() !== '') {
    // 行数口径（tools-and-rendering §8）：按换行拆分，去掉首尾空白行，中间空行计入。
    const { lines, total } = capLines(stripBlankEdges(normalize(reasoning)), thinking.maxLines, thinking.maxWidth);
    const content = lines.join('\n');
    const header = thinkingHeader(total, lines.length, block?.thinkingMs, prefs);
    if (content === '') {
      sections.push(header);
    } else {
      sections.push(isMarkdown(prefs) ? `${header}\n${blockquote(content)}` : `${header}\n${content}`);
    }
  }
```

- 「有没有思考段」的判断保持原样（`reasoning.trim() !== ''`），即需求所说的现状。
- `normalize` 与 `stripBlankEdges` 都是本文件已有的函数：前者归一 CRLF，后者与正文用同一个去首尾空白行实现。
- `maxLines` 为 0 时 `lines` 为空，走原有的「只有思考头」分支。

### 4.4 `src/output/tools/bash.ts`

`bashCall` 里只改 `display` 的组装：

```ts
  // markdown 下行数为 1 时只显示第一行、不追加 `...`：省略已由 `/show-tools` 的行数设置说明（bash.md §3.1）。
  const display = truncated && !(limit === 1 && isMarkdown(prefs)) ? [...shown, ELLIPSIS] : shown;
```

此时 `display` 只有一行，后面的 markdown 分支自然走 inline code；plain 分支与其它行数不变。

### 4.5 注释

`src/window/display-prefs.ts` 第 4 行的「showThinking on、3 行、60 字符」改为 80。`src/input/slash.ts` 第 43 行的注释「宽度可省略（省略时为 60）」也会过时，但它在另一位设计者的目录里，见 §8。

## 5. 取舍

- **不让 `render.ts` 自己再数一遍行数**（比如在调用处重写归一化加分行）：那样总行数与显示内容来自两次独立处理，口径容易漂移。现在的做法是一次分行同时得到内容和数字。
- **不把「去首尾空白行」放进 `capLines`**：其它截断函数都保留首部空行并让它占用额度（内容型工具的规则），放进去会让同一个函数有两套口径。思考段在调用处用现成的 `stripBlankEdges`。
- **不给 `truncateText` 加「是否追加 `...`」的参数**：只有一个调用方，开关没有第二个使用者。
- **不迁移已持久化的宽度**：`~/.dsh-imi/window.json` 里已经写入的 `showThinking.maxWidth: 60`，升级后仍是 60。只有文件里没有这个字段，或用户执行 `/show-thinking on …` 并省略宽度时，才取 80。这是「用户设置过的值优先于新默认值」，不做兼容处理。
- **不动 `stripBlankEdges` 的空白行定义**：改用它覆盖更多空白字符会连带改变正文和整块输出的首尾处理，收益不值。

## 6. 测试计划

执行由 lead 统一安排：`npm test`（先 build）；`npm run test:l4` 需要真实 DSH 环境，有环境时跑一遍。下面按文件列出会翻转的既有断言和要新增的用例。`EH` 是 `[WARNING: 非完整块] assistant/attempt`。

带「※」的文件另一位设计者也在改：只做下表列出的行的定点编辑，编辑前重新读取对应位置。

### 6.1 思考头与思考末尾的 `...`

**`tests/render-assistant.test.mjs`**（基础偏好里 `maxLines` 是 20，短文本相当于不限制）

| 用例 | 现在的期望 | 改后的期望 |
|---|---|---|
| A2 | `[思考] · 12s` | `[思考（共1行）] · 12s` |
| A3、A4 | `[思考]` | `[思考（共1行）]` |
| A7 | `[思考] · 5s` 换行 `a` 换行 `...` | `[思考（共2行，仅显示前1行）] · 5s` 换行 `a` |
| A8 | `[思考] · 5s` | `[思考（共3行，仅显示前0行）] · 5s` |
| A19 | `[思考] · 1s` | `[思考（共1行）] · 1s` |
| A22 | `_思考 · 2s_` | `_思考（共1行） · 2s_` |
| A23 | `_思考_` | `_思考（共3行）_`（中间空行计入） |
| A24 | `_思考 · 3s_` | `_思考（共1行） · 3s_` |
| A25b（两条断言） | `[思考] · 5s` 换行 `a...` 换行 `...` | `[思考（共2行，仅显示前1行）] · 5s` 换行 `a...` |
| A28 | `[思考]` 换行 `abcd...` 换行 `ijkl...` 换行 `...` | `[思考（共3行，仅显示前2行）]` 换行 `abcd...` 换行 `ijkl...` |
| A30 | `[思考] · 5s` | `[思考（共1行，仅显示前0行）] · 5s` |
| A31 | `_思考_` | `_思考（共2行）_` |
| A32 | `[思考]` | `[思考（共1行）]` |
| A25 | `[思考]` | `[思考（共1行）]` |
| E1、E2 | `[思考]` | `[思考（共1行）]` |
| E5 | `[思考]` 换行 `r1` 换行 `...` | `[思考（共2行，仅显示前1行）]` 换行 `r1` |
| E7 | `[思考]` | `[思考（共2行）]` |
| E8 | `[思考]` | `[思考（共1行，仅显示前0行）]` |

A7、A25b、A28、E5 的用例名里写着「ellipsis」「truncated」，随断言改名。

**其它文件**

| 文件 | 行 | 现在的断言 | 改后 |
|---|---|---|---|
| `tests/render-truncate.test.mjs` | 89–95 | `truncateText` 返回带 `...` 行的字符串 | 整个用例改写为 `capLines`，见下方新增用例；import 同步 |
| `tests/acceptance/output-format.test.mjs` | 88 | `'_思考 · 12s_'` | `'_思考（共1行） · 12s_'` |
| `tests/acceptance/output-blocks.test.mjs` | 77 | `'[思考] · 12s'` | `'[思考（共1行）] · 12s'` |
| 同上 | 226 | `'[思考]'` | `'[思考（共1行）]'` |
| `tests/render-tools-content-a.test.mjs` | 373、377 | `'[思考] · 2s'`、`'_思考 · 2s_'` | `'[思考（共1行）] · 2s'`、`'_思考（共1行） · 2s_'` |
| `tests/l4/output-render-tools.test.mjs` | 50 | `rendered.includes('[思考]')` | `rendered.includes('[思考（共1行）]')` |
| 同上 | 93 | `rendered.includes('_思考_')` | `rendered.includes('_思考（共1行）_')` |
| `tests/l4/output-blocks.test.mjs` | 238 | `first.indexOf('[思考]')` | `first.indexOf('[思考（共1行）]')` |

新头 `[思考（共1行）]` 不包含子串 `[思考]`，所以这三条 l4 的 `includes` / `indexOf` 断言必须跟着改，否则 `npm run test:l4` 会失败。

**新增用例，`tests/render-assistant.test.mjs`**

- 行数口径：`reasoningText` 为 `'\n\na\n\nb\n  \n\n'`，正文 `'t'`，输出 `[思考（共3行）]` 换行 `a` 换行空行 换行 `b`，再接分隔与 `t`。首尾空白行去掉，中间空行计入。
- CRLF：`'a\r\n\r\nb\r\n'` 输出同上。
- 全空白：`reasoningText` 为 `'\n  \n\t\n'` 时没有思考段，A 只输出正文；E 只输出 `EH`。这条钉住「现状不变」。
- 行数等于总行数时不加注：`'a\nb'`、`maxLines: 2`，输出 `[思考（共2行）]` 换行 `a` 换行 `b`。
- 不限制：`'a\nb\nc'`、`maxLines: -1`，输出 `[思考（共3行）]` 加三行。
- 空行占用行数额度：`'a\n\nb\nc'`、`maxLines: 3`，输出 `[思考（共4行，仅显示前3行）]` 换行 `a` 换行空行 换行 `b`。
- markdown 的省略形：`'a\nb'`、`maxLines: 1`、`markdown: true`，输出 `_思考（共2行，仅显示前1行）_` 换行 `> a`；带 5000ms 时是 `_思考（共2行，仅显示前1行） · 5s_`。

**新增用例，`tests/render-truncate.test.mjs`**（替换原 `truncateText` 用例）

```js
test('capLines selects lines, caps width and reports the total; no standalone marker', () => {
  assert.deepEqual(capLines('abcdef\nsecond', 1, 1), { lines: ['a...'], total: 2 });
  assert.deepEqual(capLines('abcdef\nsecond', 1, 2), { lines: ['ab...'], total: 2 });
  // -1 (and smaller negatives) keep every line; 0 selects none.
  assert.deepEqual(capLines('abcdef\nsecond', -1, 2), { lines: ['ab...', 'se...'], total: 2 });
  assert.deepEqual(capLines('abcdef\nsecond', -2, 2), { lines: ['ab...', 'se...'], total: 2 });
  assert.deepEqual(capLines('abcdef', 0, 2), { lines: [], total: 1 });
  // CRLF is normalized, trailing newlines are not lines, blank lines count.
  assert.deepEqual(capLines('a\r\n\nb\n', -1, 10), { lines: ['a', '', 'b'], total: 3 });
});
```

### 6.2 bash 调用头

**`tests/render-tools.test.mjs`**

| 用例 | 现在的断言 | 改后 |
|---|---|---|
| B43 第二条（第 487–490 行） | `'**bash**\n\n````bash\necho a\n...\n````'` | ``'**bash**(`echo a`)'`` |

B43 的另外五条、B1–B5c（plain）不变；`tests/render-tools-modules.test.mjs` 第 90 行是 plain，不变。

新增断言（放进 B43）：

- markdown、`maxArgLines: 2`、三行命令：输出 `'**bash**\n\n````bash\nl1\nl2\n...\n````'`，钉住「行数大于等于 2 时保持现状」。
- markdown、`maxArgLines: -1`、两行命令：输出 `'**bash**\n\n````bash\necho a\necho b\n````'`。
- markdown、默认行数 1、第一行 151 个字符：输出 `` `**bash**(${'x'.repeat(150)}...)` ``，钉住宽度截断的 `...` 保留。

### 6.3 思考宽度默认 80

| 文件 | 行 | 现在的断言 | 改后 |
|---|---|---|---|
| `tests/render-assistant.test.mjs` ※ | A27（312–318） | 61 / 60 字符的两行，61 的那行被截 | 夹具改为 81 / 80 字符，期望 `[思考（共2行）]` 换行 `x`×80 加 `...` 换行 `y`×80；用例名里的 60 改为 80 |
| 同上 | A29（328–332） | `x`×61 被截到 60 | 夹具改为 `x`×81，期望 `[思考（共1行）]` 换行 `x`×80 加 `...`；用例名改为 80 |
| `tests/input-args.test.mjs` ※ | 36–39、45、53 | `maxWidth: 60`（省略宽度） | `maxWidth: 80`；第 56 行 `'on 007 060'` 是显式给 60，不变 |
| 同上 | 48、130（用例名） | `defaulting to 60`、`3/60` | 80 |
| 同上 | 133、135、147 | 回执与调用记录里的 60 | 80 |
| `tests/input-texts.test.mjs` ※ | 212、214 | `每行 60 字符` | `每行 80 字符` |
| `tests/acceptance/input-commands.test.mjs` ※ | 211 | `每行 60 字符` | `每行 80 字符` |
| `tests/session-settings.test.mjs` ※ | 47、90、94、98、105、124 | `maxWidth: 60` | `maxWidth: 80` |
| 同上 | 88（用例名）、92、103、119（注释） | 「回 60」 | 80 |

这些文件里的其它断言（`/trees`、`/sessions` 相关）不属于本波次，不碰。

## 7. 文档同步

- `CHANGELOG.md` Unreleased：
  - 第 10–11 行与第 40 行的「默认 60」改为 80。
  - 「变更」新增两条：markdown 下 `/show-tools` 行数为 1 时，多行 bash 命令只显示第一行，不再追加 `...`；思考头标注行数（两种写法），思考末尾不再追加 `...`，思考首尾的空白行不再显示。
- `README.md`：第 205 行示例 `bot [思考] · 1s` 改为 `bot [思考（共1行）] · 1s`；第 272 行的「默认 60」改为 80。
- `README.en.md`：第 200 行示例同步；第 266 行的 `default 60` 改为 80。
- `tests/l4/TEST-PLAN.md` 第 184 行的「`[思考]` < `A` < `B` < `[bash]`」是文档性引用，可顺手改为 `[思考（共1行）]`。
- requirements 与 design 基线不用改：需求已更新到位。

## 8. 需要 lead 拍板

1. **`src/input/slash.ts` 第 43 行的注释**会过时（写着省略时为 60）。它不在我的改动范围内：由另一位设计者顺手改，还是允许我做一次只动注释的定点编辑？
2. **已持久化的宽度不迁移**（§5）：`window.json` 里已有的 60 升级后保持 60。请确认接受。
3. **改名 `truncateText` → `capLines`**：如果更愿意保留原名以减小 diff 也可以，只是名字与新行为不再对应。
4. **README 与 CHANGELOG**：由我按 §7 做定点编辑，还是 lead 统一修改？
5. **l4 的三条断言**（6.1 表）必须随本波次一起改；`tests/l4/TEST-PLAN.md` 那一行是否顺带改，由 lead 定。
