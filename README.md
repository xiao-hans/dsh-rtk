# dsh-rtk

[RTK](https://github.com/rtk-ai/rtk) × DSH 适配插件：让 agent 执行的 shell 命令自动经过 RTK 压缩——同样的信息，更少的 token。

**定位**：插件不 fork、不改写 RTK。命令怎么变形、哪些输出该压缩、哪些命令要拒绝，全部由 RTK 本体决定（`rtk rewrite` 的 registry 是唯一事实源）；本插件只做 DSH 这一侧的接入。

- v0.5.0· MIT · 零运行时依赖（只用 Node 内置模块）
- 适配：DSH 0.2.1-rc.2（按特性探测，不锁版本）；宿主源码契约另核实过 DSH 0.3.0-rc.5 与 dsh-ops 0.5.11
- 依赖：RTK 1.3.0+ 在 `PATH` 中（1.2.0 缺少 `recall` 子命令，`rtk_recall` 会友好降级；更早版本 pipe 自动检测格式也可能不同）
- 平台：Windows 优先（本机实测），macOS / Linux；透明改写支持 PowerShell 与 bash/zsh/sh 类工具，独立 `rtk`/`rtk_stats`/`rtk_recall` 工具的 DB 重定向前奏是 PowerShell 语法（限制见「已知局限」）

---

## 问题

Agent 跑一条 `git status`、`npm test`、`cargo build`，原始输出动辄几千 token，其中大量是重复的、装饰性的、可以推导的信息，而且每条命令都要再付一次。

RTK 是一个单文件 CLI，把这些命令的输出压成紧凑形式（`git status` 只留分支与改动，`cargo build` 只留错误与警告），自带 60+ 命令族的过滤器。

DSH 是一个 agent 框架，模型通过工具（`ops_bash`、`pwsh`、自定义 shell 工具）执行命令。

两者之间缺一层：**在命令真正执行前，把它改写成 `rtk <cmd>`**。这就是 dsh-rtk。

## 它做什么

六件事，可以分别关闭：

1. **透明改写**（默认开启）——在 DSH 的 `tools/pre-execute` 阶段拦截目标 shell 工具，把 `exec.arguments` 里的命令换成一个新的 `exec.arguments` 引用。改写前有一道语义校验：提案必须仍在跑原命令（允许 rtk 已知的无损映射，如 `next build` → `rtk next`），否则退回原命令。模型无感，工具定义不变，会话日志保留原命令。
2. **awareness 提示**——往系统提示里加一段说明：输出已是完整结果、不要为了"看全量"重跑、逃生门有哪些。若本机存在 `rtk init` 写下的 `RTK.md`，直接注入官方原文（仅把 Claude Code 专有措辞换成 DSH 说法）；找不到就用内置短文。
3. **显式工具与恢复工具**——`rtk` 执行任意命令并走 RTK；`rtk_stats` 只读地报告省了多少 token（上游 `gain` / `discover` / `session`，以及本地实例 `plugin` 指标）；`rtk_recall`（默认开启，可用 `recallTool: false` 关闭）按 `rtk recall <hash>` 提示里的哈希只读恢复被隐藏的输出行。
4. **改写可见性**（默认开启）——结果够大时在开头加一行 `[rtk] ran: rtk git status`；语义校验拦下提案时写 `[rtk] fell back: <原命令>`。模型能分辨"这是压缩输出"与"这是原始输出"。
5. **输出二次压缩**（默认开启，但默认不二次压缩已改写结果）——`tools/post-execute` 阶段把结果文本喂给 `rtk pipe`（stdin 过滤器），按 **UTF-8 字节数**判断阈值、上限与最小节省收益（默认 ≥15% 且 ≥256 字节），只在收益达标时替换。给改写层没覆盖到的普通命令（如重复构建日志）第二次机会；默认跳过已改写或显式 `rtk` 的结果、文件读取工具、JSON/XML、精确源码读取、编译/运行失败诊断和已带 `rtk recall` 恢复提示的输出（原因见「为什么编译错误不送 pipe」）。

## 工作原理

```
模型调用 ops_bash("git status")
        │
        ▼
tools/pre-execute（透明改写层）
  ├─ 目标工具？名单内、未被排除、不是插件自有工具
  ├─ 命令合规？非空、未超长、非 RTK_DISABLED=1、非已是 rtk 形式
  ▼
rtk rewrite -- "git status"   ← 改写判断 100% 委托上游 registry（`--` 防 `--help` 被当 flag）
        │
        ├── exit 0/3 + 有改写 → 执行 "rtk git status"
        ├── exit 1            → 原命令执行
        ├── exit 2 + 消息      → 用该消息阻止执行（pipeline 规则 deny）
        └── 超时/崩溃/异常     → 原命令执行（绝不阻塞）
```

**退出码契约**（与 RTK 上游 `hooks/README.md` 一致）：

| `rtk rewrite` 退出码 | 含义 | 插件行为 |
|---|---|---|
| 0 | 有改写，allow 规则全覆盖 | 使用改写结果 |
| 1 | 无改写 | 原样执行 |
| 2 | deny 命中 | 有消息 → 用消息阻止；无消息 → 交宿主权限体系 |
| 3 | 有改写，但命中 ask 或 allow 未全覆盖 | `askPolicy: allow`（默认）用改写，宿主审批照常；`block` 放弃改写 |

**两条硬保证**：

- **绝不阻塞**——`rtk` 缺席、探针超时（默认 4s）、输出为空、任何异常，一律回退原命令。
- **判断交给上游**——复合命令（`&&`、管道）、`exclude_commands`、`RTK_DISABLED=1`、already-rtk 透传，全部由 rtk registry 处理，插件本地零等价逻辑。

## 安装

前置：Node 18+（本地开发脚本需 Node 20+ 以使用 `AbortSignal.any`）、DSH 可用、`rtk` 在 `PATH`（推荐 1.3.0+，`rtk --version` 可查）。

本插件是标准 DSH bundle，装进任意 profile，profile 名不限：

1. 在 profile 的 `package.json` 里加依赖和 bundle：

```json
{
  "name": "dsh-profile-my",
  "private": true,
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "@xiao-hans/dsh-rtk"]
    }
  },
  "dependencies": {
    "@xiao-hans/dsh-rtk": "^0.4.4"
  }
}
```

2. 安装并启动：

```bash
dsh plugin --profile my install   # 参数原样转发给 profile 目录里的 pnpm
dsh --profile my
```

> 插件零运行时依赖，pnpm 直接克隆对应 tag，任何机器都能装。
> **装完或升级后要重启 host**：DSH 只在启动时 import 插件模块，运行中不会热重载 profile 的 `node_modules`。

## 配置

在 bundle 配置里传入（`cordis.patch.yml` 的 `config`，或 profile 配置的同名字段），全部可选：

```yaml
- insert:
    - id: dsh-rtk
      name: '@xiao-hans/dsh-rtk'
      config:
        mode: auto
        awareness: auto
```

| 键 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `mode` | `'auto' \| 'rewrite' \| 'off'` | `'auto'` | `auto` 完整（改写 + 注解 + 二次压缩）；`rewrite` 只改写（保留 `[rtk]` 注解，**不做二次压缩**）；`off` 关闭透明改写与 post-execute，且**不遮蔽 stock `pwsh`**（`rtk`/`rtk_stats`/`rtk_recall` 工具与提示词仍保留） |
| `shellTools` | `string[]` | `[]` | 追加要改写的工具名（自定义 shell 工具用） |
| `excludeTools` | `string[]` | `[]` | 从改写目标中排除的工具名；包含 `'pwsh'` 时同时**取消 pwsh 遮蔽**（既不重写也不替换 stock `pwsh`） |
| `timeoutMs` | `number` | `4000` | `rtk rewrite` 探针超时，超时按"不改写"放行 |
| `maxCommandChars` | `number` | `16384` | 超过该长度的命令直接放行，不探针 |
| `askPolicy` | `'allow' \| 'block'` | `'allow'` | exit 3 时用改写（`allow`）还是放弃改写（`block`） |
| `awareness` | `'auto' \| 'builtin' \| 'off'` | `'auto'` | `auto` 优先注入官方 `RTK.md`，缺失时用内置文本；`builtin` 不读磁盘；`off` 不注册提示段 |
| `guidanceFile` | `string` | `''` | 指定使用某个 `RTK.md`，优先于自动探测 |
| `awarenessMaxChars` | `number` | `4000` | 注入提示段的最大字符数，超长截断 |
| `semanticGuard` | `boolean` | `true` | 校验 `rtk rewrite` 提案是否仍在跑原命令；发现丢参数/新增控制操作符就退回原命令。仅在复现上游行为时关闭 |
| `dbRedirect` | `boolean` | `false` | 是否给透明改写层处理的命令加 `RTK_DB_PATH` 重定向（目标工具是 `pwsh` 时用 PowerShell prelude，其余 bash 类工具用 POSIX 前缀），以及是否给遮蔽 `pwsh` 的**前台**命令加该 prelude。默认 `false` 时两者都直接执行改写后的干净命令（不污染命令文本、`presentCall` 显示与 job 标签）；设为 `true` 时才注入。`rtk`/`rtk_stats`（`gain`/`discover`/`session`）/`rtk_recall` 独立工具始终重定向（`plugin` 统计为纯本地内存，不查 DB），不受此开关影响；`pwsh` 的 `run_in_background: true` 始终原样交给原生工具执行（不改写、不加 prelude） |
| `annotateRewrites` | `boolean` | `true` | 在足够大的结果前加 `[rtk] ran:` / `[rtk] fell back:` 一行 |
| `annotateMinBytes` | `number` | `500` | 注解阈值，按**压缩前**长度判断 |
| `compress` | `boolean` | `true` | 是否用 `rtk pipe` 对结果做二次压缩；关闭后只保留注解 |
| `compressTools` | `string[]` | `['*']` | 允许压缩的工具名，`'*'` 表示全部（但已知文件读取工具仍须 `compressFileTools: true`） |
| `compressExcludeTools` | `string[]` | `[]` | 不压缩的工具名 |
| `compressFileTools` | `boolean` | `false` | **显式设为 `true`** 才压缩已知文件读取类工具（`read`/`Read`/`read_file`/`readFile`/`ops_read`/`ops_read_file`/`ops_read_files`/`ops_inspect_local_file` 等）的结果 |
| `compressRewritten` | `boolean` | `false` | 是否对已改写（`tools/pre-execute` 改过或本来就以 `rtk` 开头）的结果再做 `rtk pipe` 二次压缩；默认关闭以免二次过滤丢信息，注解照常加 |
| `compressMinSavingsPercent` | `number` | `15` | 接受 `rtk pipe` 结果所需的最低节省百分比；设为 `0` 表示不设百分比下限（仍要求严格变短） |
| `compressMinSavingsBytes` | `number` | `256` | 接受 `rtk pipe` 结果所需的最低节省 **UTF-8 字节数**；设为 `0` 表示不设字节下限（仍要求严格变短）。百分比与字节下限须同时满足 |
| `compressThresholdBytes` | `number` | `2048` | 压缩阈值（UTF-8 字节）；git/cargo/docker/pytest/npm 等密集输出族降到 512 |
| `compressMaxBytes` | `number` | `2097152` | 超过该 UTF-8 字节数的结果不送压缩 |
| `compressTimeoutMs` | `number` | `4000` | `rtk pipe` 超时，超时保留原文 |
| `recallTool` | `boolean` | `true` | 是否注册只读的 `rtk_recall` 恢复工具。即使开启，若本机 rtk 无 `recall` 子命令（如 <1.3.0）或二进制缺席也会返回友好降级提示而不抛错；宿主取消（`exec.signal` aborted / `AbortError`）则原样抛出，不伪装成降级结果 |

`annotateMinBytes`、`compressThresholdBytes`、`compressMaxBytes`、`compressMinSavingsBytes` 全部按 **UTF-8 字节长度**（`Buffer.byteLength(text, 'utf8')`）衡量，不再按 JS 字符数。

以下结果**默认跳过二次压缩**（即使工具名在 `compressTools` 内）：已知文件读取工具（除非 `compressFileTools: true`）、已改写/显式 `rtk` 结果（除非 `compressRewritten: true`）、JSON / XML 结构化数据、带连续行号（从 1 或某起始号连续递增，且内容非纯数字列）或源码扩展名的精确源码读取、失败与编译/运行诊断、以及已经含 `rtk recall <hash>`、`rtk_recall` 或 `[+N hidden` / `[output truncated; full output:` 恢复提示的输出。

失败与编译/运行诊断具体包含：

- **非零退出码与结构化失败**：`[exit code: N]`（N≠0）、超时/信号/sandbox 拒绝标记；或工具 canonical `result.value` 带 `status: 'failed'`、非零数值 `exitCode`、`timedOut: true`、`sandbox.denied` / `runnerFailed`（即使正文没有 `[exit code:]` 标记也不压）。
- **javac / gcc / clang / MSVC 编译错误**：`file:line[:col]: error:` / `fatal error:`、`(line,col): error CS...` / MSVC 诊断码、`symbol: ...` 详情行（`cannot find symbol` 的关键信息）、`cannot find symbol` 文本、`N error` / `N errors` 汇总行。
- **rustc**：`error[E0308]:` 等带错误码行、行首 `error:` / `fatal error:`。
- **Java 运行时异常**：`Exception in thread ...`、`java.*.Exception` / `*Error` 类名、`.java:N` 堆栈帧、`Traceback`、`AssertionError`、`panicked at`、`FAIL`/`FAILED`/`N failed`/`error TS\d+:`。
- **编译诊断警告**：行首 `warning:` / `warning[...]:` **且**带 `-->` 位置行或 `|`/`⏐` 代码框线（保护上下文与插入符）；普通应用日志里的 `INFO`/`WARN` 行不含这些模式，**照常压缩**。

> **为什么编译错误不送 pipe**：实测 RTK 1.3.0 的 `rtk pipe` 会把 5 段 javac `error: cannot find symbol`（440 B）压成 `5 matches in 1F:` 分组（211 B），**丢掉全部 `symbol: variable` 详情且不输出 recall hash**；100 段同样全丢 `symbol`。rustc `error[E0308]` 也会被压成失去 expected/found 类型的 `matches in 1F` 行。因此在插件层提前拦截，不依赖 hash 兜底。

## 工具与用法

| 模型调用 | 实际执行 | 说明 |
|---|---|---|
| `ops_bash("git status")` | `rtk git status` | 透明改写，token 大头 |
| `ops_bash("grep -rn TODO src/")` | `rtk grep -rn TODO src/` | 透明改写 |
| `ops_bash("cat package.json \| head -50")` | 原样 | registry 判定管道不改写 |
| `rtk("git log --oneline -3")` | `rtk git log --oneline -3` | 显式走 RTK |
| `rtk("bypass git push")` | `rtk bypass git push` | 跳过 pipeline 规则 |
| `rtk_stats("gain")` | `rtk gain --format text` | 省 token 总览 |
| `rtk_stats("gain", format: "json")` | `rtk gain --format json` | 机器可读的统计 |
| `rtk_stats("discover", project: false)` | `rtk discover --format text --all` | 找出本可压缩的历史命令 |
| `rtk_stats("session")` | `rtk session` | 会话采用率（仅文本；`format: "json"` 会报错） |
| `rtk_stats("plugin", format: "json")` | 不执行命令，读内存 | 本插件实例自己的计数器：探测、提案、改写、语义回退、超时（`timeouts`）、外部取消（`cancelled`）、不可用（`unavailable`）、错误（`errors`）、二次压缩次数与输入/输出/节省字节，及探测/pipe 耗时的有限窗口均值与 P95（支持 `text`/`json`）。不存命令文本或输出原文 |
| `rtk_recall` (`hash: "1c4b…"`) | `rtk recall <flags> -- '<hash>'`（带 `RTK_DB_PATH` 前缀） | 读取某条 `rtk recall <hash>` 恢复提示对应的内容；仅接受 4–64 位十六进制哈希，或 `list: true` 看列表（`list` 与其余过滤参数互斥）。按 RTK 1.3.0 实测行为拒绝会产生误导偏移的冲突组合：`full`+`from`、`full`+`lines`（`--full` 覆盖它们直接返回全文）以及 `from`+`grep`（`from` 先切未过滤源行再过滤，`grep` 命中数推不出源文件下一行号）；`from`+`lines` 因上游 clap 本身拒绝也拦截。截断提示按模式给出安全参数：`list` 不建议 `from`/`lines`，普通分页建议 `from: <下一行>` 并提示省略 `lines`，带 `grep` 截断只建议加大 `lines`（最大 1000）并保留 `grep`，绝不混用 `from` |
| `ops_bash("RTK_DISABLED=1 git status")` | 原样 | 单命令逃生门 |

## 与其它工具插件共存

- **不重注册、不遮蔽任何 `ops_*` 工具**——dsh-ops 的工具定义、命名、作用域原样保留。
- 只挂公共扩展点：`tools/pre-execute`、`agent/created` 和 system prompt section。
- 自有工具名 `rtk`、`rtk_stats`、`rtk_recall` 独占，与现有工具无交集，透明层一律跳过这些工具。
- rtk 二进制缺席时整体退化为 no-op：命令原样执行，行为与未安装插件完全一致（subprocess ENOENT 直接放行，不再冷启 shell seam 空跑）。

## 平台与退出码

- 不假设平台：命令与输出按宿主提供的字符串原样传递，插件不做编码转换、不解析 shell 语法。
- 探针优先走 **subprocess seam**（`argv: ['rtk', 'rewrite', '--', command]` 直接 spawn，不经 shell）：退出码保真，没有引号与转义问题，`--` 保证 `--help` 之类的命令不会被 rtk 当成自己的帮助 flag。兜底 shell seam 同样拼 `rtk rewrite -- <quoted>`，并按 shell 服务的真实方言加引号：PowerShell 方言把 `'` 转 `''`，bash/sh 方言转 `'\''`（避免 bash 下吞掉单引号）。
- **`subprocess` 是可选服务**：`inject` 只含 `['tools', 'shell', 'systemPrompt', 'shellEnv']`，`subprocess` 用 `ctx.get('subprocess')` 惰性读取。服务缺席时直接走 shell seam 兜底（不卡加载）；`subprocess.spawn` 抛普通服务异常时也保留 shell seam 兜底。唯独两类故障**不走 shell seam 重试**：① `rtk` 二进制缺席导致的 ENOENT（记 `unavailable`，避免每次白冷启 pwsh 浪费 0.45–0.64 秒）；② `workdir` 目录本身不存在导致的 ENOENT（记 `errors`，避免 shell 在错误 cwd 跑探针匹配错项目规则）。
- **取消与超时分开算**：外部 `exec.signal` 取消与 `timeoutMs` 超时立即 `terminate()` 子进程，两者都**不重试 shell seam**；取消计 `cancelled` 指标并原命令放行（宿主随后走自己的取消流程），超时才计 `timeouts`。
- **没有跨调用决策缓存**：`rtk rewrite` 会读取 `cwd` 下 `.claude/settings.json` 等权限规则；同一命令在项目 A 允许（exit 0）到项目 B 可能被拒（exit 2），热改规则也必须立刻生效，因此每次决策都重新探测。`workdir`/`cwd` 参数若为相对路径，按会话当前工作目录解析：优先用 `workingDirectory` 服务的动态目录（`ensure`/`get`，跟随 `workspace-root/change`，与 DSH 0.3.0 的 stock `pwsh` 和 dsh-ops 0.5.11 的 `ops_bash` 一致），缺失时回退 `session.header.cwd` → `process.cwd()`，保证探针与命令实际执行目录相同。
- **遮蔽 `pwsh` 优先委托原生实现、跟踪 stock 重注册且不重复探测**：只要作用域链里出现带 `execute` 的原生 `pwsh` 就按 agent 注册**一个固定**的包装定义（不会每次变更都重复 `tools.register` 撞重名错误），并通过 getter 实时转发当前 stock 的 `description` / `parameters` / `output`（schema/render/presentationMeta）/ `presentCall` / `presentResult` / `timeoutMs`。宿主在 `agent/created` 之后才挂载 `jobs` 并重注册 `tool-pwsh`（DSH 0.3.0-rc.5 实测路径）、预设热重组或卸载 `jobs` 时，插件监听全局 `tools/change`（跳过自身 wrapper 向作用域下层查 stock，避免把自己当成原生定义）原地刷新引用——`run_in_background` 参数与 schema 随之即时更新，执行始终委托给**最新**的原生 `execute`；若 profile 创建时没有 stock、之后才出现也会补注册，`agent/disposed` 清理注销。因此 `run_in_background`、`sandbox_permissions` + `justification` 审批与提权、`workingDirectory.ensure` 等全部保留。`run_in_background: true` 原样透传不改写、不加 DB 前奏；前台命令透明层先改写时把决策记在 `exec` 的 WeakMap 上，wrapper 直接复用不二次探测，绕过 pre-execute 直接调用时才自己探测。仅当最初可见的 stock 没有 `execute`（测试 mock）时退回独立的兼容实现；`presentCall` 直接透传显示，不含 DB 环境变量前奏。
- 某些 shell 服务会把非零退出码归一化（例如 PowerShell 的 `-Command` 把所有非零值变成 1）。只走 shell 的话，`exit 3`（ask）会被误读成"不改写"，`exit 2`（deny）会 fail-open。因此 shell seam 只作兜底。
- 语义校验（`lib/verify.js`）：`rtk rewrite` 是唯一决策源，但它对少数命令会改写前导词（`next build` → `rtk next`、`python -m pytest` → `rtk pytest`、`gradle build` → `rtk gradlew build`）。校验器把这些映射列为白名单，其余一律要求"去掉插入的 `rtk` 后与原命令逐 token 相同"，并拒绝新增/删除控制操作符与超长提案。
- 目标工具集 = 内置名单（`ops_bash`、`pwsh`、`bash`、`sh`、`zsh`、`shell`、`terminal`、`run_command`、`execute_command`）∪ `shellTools` − `excludeTools` − 插件自有工具。

## 故障排查

| 现象 | 处理 |
|---|---|
| 命令没有被改写 | `rtk rewrite "<命令>"` 看是否返回改写、退出码是几；`exit 1` 表示上游本就不改写 |
| `rtk` 找不到 | 确认在 `PATH`：`rtk --version`；缺席时插件按设计静默放行 |
| 统计为空 | `rtk gain` 直接跑一次；需要隔离数据库时设 `RTK_DB_PATH` 或开 `dbRedirect` |
| 沙箱内统计不可用 / 曾见 SQLite `Error code 14` | 渲染 `RTK_DB_PATH` 前，插件会在真实子进程里按 `RTK_DB_PATH` → `DSH_HOME/storages` → 子进程 `TEMP` → 子进程 `TMP` 探测可写目录（ConstrainedLanguage 下只用 cmdlet，不打开目标 DB）。`workspace-write` 沙箱通常命中会话私有 `TEMP`，统计可能是会话范围；全部不可写时 `rtk_stats` 返回清晰提示并退出 1，普通 `rtk`/`pwsh` 命令照常运行 |
| 临时要看全量输出 | `RTK_DISABLED=1 <命令>` |
| 永久排除某类命令 | `~/.config/rtk/config.toml` 的 `exclude_commands`（支持前缀与 `^regex`） |

## 开发与测试

```bash
npm test                      # 130 个单元/集成/schema 测试（含 pwsh-shadow.test.mjs），零依赖（mock 运行时）
npm run verify:live           # 真实 rtk 的端到端验证（PowerShell + Git Bash 下 26/26 executed；缺席项标 SKIP 不计入通过数）
npm run verify:compat         # 只探测、不执行样本命令的 RTK 兼容性与 rtk pipe 基准（可加 -- --json）
```

测试覆盖：退出码契约（0/1/2/3）、超时与外部取消分离（`timeouts` vs `cancelled` 且取消立即终止不重试 shell）、env 擦除（`RTK_REWRITE_HOST`）、**无跨调用缓存**与规则热改/跨项目 allow→deny、ENOENT 区分缺二进制与缺 cwd（均不冷启 shell seam）而普通服务异常仍兜底、`workingDirectory` 动态 cwd 优先级与 `ensure`、shell 方言引号转义（pwsh `''` / bash `'\''`）、双模目标集、`mode: off` 与 `excludeTools: ['pwsh']` 不遮蔽 `pwsh`、原生 `pwsh` wrapper 保留 `run_in_background`/提权参数/output schema/`presentCall` 与单次探测、pre-execute 下游抛错只调一次 `next` 且原样抛出、`inject` 不含硬依赖 `subprocess` 与根导出和 `.d.ts` 一致、javac/rustc/gcc/clang/Java 诊断与非零结构化 `value` 跳过 `rtk pipe` 而普通日志仍压缩、数字表格不误判为带行号源码、工具 schema 符合 DSH raw JSON-Schema 子集、awareness 加载与措辞适配、`rtk_stats`（含 `plugin`）参数映射、`rtk_recall` 哈希校验、降级与分页截断提示、冲突参数组合拒绝与取消信号透传、pwsh wrapper 跟随 jobs 晚挂载后的 stock 重注册（schema/后台任务/presentCall 更新且只注册一次、dispose 清理）与 `dbRedirect` 前奏开关、Git Bash 路径推导（拒绝 `System32/bash.exe` WSL）与真实 rtk 探测。

`verify:live` 在真实 rtk + 真实 shell 上验证：`rtk rewrite --` 经 subprocess seam 保真 `exit 3`（pwsh shell seam 仍坍缩成 1，故必须优先 subprocess）；改写后输出确为 RTK 压缩格式；默认不重压缩已改写结果、`compressRewritten: true` 与普通日志下 `rtk pipe` 真实压缩生效且字节计数正确；javac 错误输出不被插件送去 `rtk pipe`（`symbol:` 全保留）；PATH 中无 rtk 的真实 ENOENT 不触发 shell seam 冷启且快速返回；外部取消立即杀掉真实挂起子进程；bash shell seam 方言下单引号原样保留；项目 allow/deny 与热改立即生效；`--help` 原样放行；真实 `rtk pipe` 产生的 recall hash 能被 `rtk_recall` 通过真实 shell 读回；`rtk_stats plugin` 不调用 shell。

`verify:compat` 只调用 `rtk --version`、`rtk rewrite -- <cmd>` 和 `rtk pipe`（stdin 为脚本内合成的确定性样本数据），**绝不执行** `git`、`npm test`、`cargo test`、`rg`、`Get-ChildItem` 等样本命令本身，可重复运行（探测两次验证稳定性，并实测临时项目规则热改 allow→deny）。pipe 基准的 token 数按 ~4 字节/token 折算，仅为估算值。

### 已知局限

- RTK 自身不按 `rtk rewrite` 改写 `npm test` 和 PowerShell 的 `Get-ChildItem`（RTK 1.3.0 实测 `exit 1` 透传）；二次压缩层给未被 registry 命中的输出兜一部分底，但 `rtk pipe` 自动检测也不识别所有文本格式（例如部分扩展名路径行或普通编译日志行会原样返回，此时插件正确保留原文）。
- `rtk pipe` 只有部分有损过滤路径会输出 `[+N hidden: rtk recall <hash>]` 恢复句柄（很多过滤器末尾只有 `+290`，没有哈希）。**不要假设每次压缩都能 recall**；没有哈希或 rtk <1.3.0 时，恢复方式只有 `RTK_DISABLED=1 <原命令>` 重跑。对编译错误等无哈希高风险输出，插件已默认**不送 `rtk pipe`**（见上文跳过规则）；若你手工关掉全部保护或外部直接跑 `rtk pipe`，仍受上游过滤器限制。
- `rtk pipe` 对部分时间戳前缀文本（如 `2026-10-30 10:00:01 ...`）可能按 `file:line` 误判为 grep 匹配行做分组——这是上游过滤器行为；普通无时间戳前缀的应用日志压缩正常。
- 启用 `recall` 后 `rtk recall` 读取的是 rtk 自己的存储（不随 `RTK_DB_PATH` 隔离），恢复内容是只读的，但默认行数上限为 200 行（`lines` 最大 1000；普通模式达到上限后用 `from` 翻页，带 `grep` 时因上游 `from` 与过滤顺序限制只能用更窄的 `grep` 或更高的 `lines`）。
- **Bash 兼容性边界**：透明改写层对 `bash`/`sh`/`zsh`/`ops_bash` 类工具完全可用（实测 bash 方言下 `git status` → `rtk git status`，`dbRedirect: true` 时 bash 工具使用 `VAR=val cmd` POSIX 前缀而非 PowerShell 语法）；但 `pwsh` 工具本身面向 PowerShell，`rtk`、`rtk_stats`（`gain`/`discover`/`session`）、`rtk_recall` 三个独立工具执行时一律包裹 PowerShell 的 `RTK_DB_PATH` 探测前奏——若宿主只提供 `bash` 后端的 shell 服务（`dsh-bash-local` 且无 `pwsh`），这三个独立工具会因 shell 方言不符而失败，透明 `pre-execute` 改写不受影响。

`verify:live` 的 Bash 用例（L6）不再盲用 `PATH` 里的 `bash`（Windows 上常解析到 `C:\Windows\System32\bash.exe` 这个 WSL 启动器——`echo ok` 能跑但里面没有 rtk）：脚本通过 `where git` / `which git` 找到 git 安装目录并向上推导 `<root>/bin/bash.exe`、`<root>/usr/bin/bash.exe` 候选（排除 System32/Sysnative bash），实测候选 bash 内 `command -v rtk && rtk --version` 成功才使用（本机推导为 `D:\Git\bin\bash.exe`，不硬编码路径）。找不到可用 Git Bash 时记为 **SKIP**，打印 `SKIP <用例> (<原因>)`，不计入 PASS 分子/分母；非 PowerShell 环境另将 3 个 `RTK_DB_PATH` 沙箱检查标为 SKIP（非 PS 且无 Git Bash 时输出 `20/20 executed live checks passed (4 SKIP)`；有 Git Bash 时 `23/23 executed live checks passed (3 SKIP)`）。

## 版本

- **v0.5.0**：pwsh 遮蔽改为每 agent 单一稳定 wrapper 并监听 `tools/change` 跟随 stock 重注册（修复 jobs 晚挂载后后台不可用与旧 schema），`dbRedirect` 默认 false 时遮蔽 pwsh 不再注入 DB 前奏；`rtk_recall` 拒绝 `full`+`from`/`lines` 与 `from`+`grep` 冲突组合、修正截断提示且不吞取消/AbortError；`verify:live` 从 git 路径推导并实测含 rtk 的 Git Bash，缺席项明确 SKIP 不计 PASS。
- 保护 javac/rustc/gcc/clang/Java 失败与编译警告输出不被 `rtk pipe` 丢符号；取消与超时分离并新增 `cancelled` 指标；缺 rtk ENOENT 不再冷启 shell seam，区分缺 cwd 故障并保留服务异常兜底；`rtk_recall` 截断给出准确 `from` 偏移；`workingDirectory` 动态 cwd 优先于 `header.cwd`；pre-execute 下游错误只调一次 `next`；类型声明的根导出对齐运行时；`excludeTools: ['pwsh']` 同时取消遮蔽；原生 `pwsh` wrapper 委托 stock 定义保留后台任务与沙箱提权；补文件工具保护、数字表格防误判与 shell seam 方言引号；`subprocess` 改为可选 `ctx.get` 获取。
- 移除 `rtk rewrite` 跨调用结果缓存（避免项目间 allow/deny 串用与规则热改失效）；`rtk rewrite --` 防止 `--help` 被吞；统一 `decideCommandRewrite` 决策与 `resolveCommandWorkdir`，pre/pwsh/post 一致且遮蔽 `pwsh` 不重复探测；`mode: off` 不遮蔽 pwsh；post-execute 改按 UTF-8 字节判定并引入 `compressRewritten`（默认 false）、`compressMinSavingsPercent`/`Bytes`（15/256，可设 0）与敏感输出跳过；`rtk_stats` 新增本地实例 `plugin` 报告；新增只读 `rtk_recall`（`recallTool` 开关）与 awareness 说明；新增 `npm run verify:compat`。
- **v0.4.2**：`tools/post-execute` 增加改写可见性（`[rtk] ran:` / `[rtk] fell back:`）与 `rtk pipe` 二次压缩（历史说明：早期版本注释曾提到 `rtk hook claude`；`rtk hook claude` 在 1.2.0 是 PreToolUse 专用（只返回 `updatedInput`，喂 PostToolUse 载荷得到空输出），故压缩一直走 `rtk pipe`，现版本代码与 `rtk hook claude` 无关）。
- **v0.4.1**：新增 `semanticGuard`（`lib/verify.js`）——改写提案必须仍执行原命令，拦截 rtk 丢参数的映射；可配置关闭。
- **v0.4.0**：注入官方 `RTK.md`（`awareness: auto/builtin/off`、`guidanceFile`、`awarenessMaxChars`）；新增只读 `rtk_stats`（`gain` / `discover` / `session`，支持 JSON）；工具输出 schema 抽成共享模块。
- **v0.3.0**：双模透明改写层（`tools/pre-execute`）、上游退出码契约、动态 shell 工具目标集、删除本地 Windows 兼容映射、`pwsh` 仅按需注册、`rtk rewrite` 经 subprocess seam 直起。
- **v0.2.0**：agent 作用域遮蔽修复、服务注入重构、管道/PowerShell 开关保护、`RTK_DB_PATH` 沙箱回退。

## 许可证

[MIT](./LICENSE)
