# dsh-rtk 工程宪法

## 1. 定位与背景

`@xiao-hans/dsh-rtk`：DSH Cordis 插件，把 agent 的 shell 命令自动经 RTK（Rust Token Killer，上游 github.com/rtk-ai/rtk）改写压缩以省 token。仓库归 xiao-hans（本机 HANXIAO）所有。RTK 只是可选依赖：rtk 二进制缺席时插件必须退化为无操作，绝不阻塞任何命令。

**双模设计（v0.3.0 起）**：
- **有 shell 工具的 profile**（dsh-ops 的 `ops_bash`、preset 的 `pwsh` 等）：挂 `tools/pre-execute` 事件，对目标 shell 工具的 `exec.arguments` 做引用替换式改写（决策交给 `rtk rewrite`）；DSH 0.2.1-rc.2 契约：参数对象深冻结、`exec` 本体仅在 `notifyResult` 后冻结，故只能换引用，会话日志保留原命令；工具定义原样保留，不重注册、不遮蔽（`pwsh` 除外，见 §3）。
- **无 ops 的 profile**：awareness 提示词 + 独立 `rtk` 工具 + 保留 pwsh 遮蔽路径（仅当 stock `pwsh` 存在时才注册，避免向无 pwsh 的 profile 注入多余工具）。

## 2. 硬性红线

1. **永不阻塞**：`rtk rewrite` 超时/崩溃/输出为空/任何异常 → 原命令原样执行。改写层的一切错误路径都是放行。
2. **退出码契约**（rtk rewrite）：0=改写+allow；1=不改写原样跑；2=deny（有 stderr 消息必须用该消息阻止执行，无消息放行交宿主）；3=改写+ask（默认按 allow 使用改写结果，宿主权限模式仍生效）。
3. **不与 dsh-ops 冲突**：不重注册/不遮蔽任何 `ops_*` 工具；只挂 Host 公共事件（`tools/pre-execute`、`tools/post-execute`、`agent/created`、`systemPrompt`）；`rtk`、`rtk_stats`、`rtk_recall` 是本插件独占工具名。
4. **改写判断交给上游**（唯一例外是 `lib/verify.js` 的语义校验）：复合命令、管道、exclude_commands、already-rtk、RTK_DISABLED=1 逃生门均由 rtk registry 处理；插件本地不做等价判断（v0.2.0 的 windowsCompatibilityMap/postProcessRewritten 已删除，勿再引入）。
5. **环境擦除**：调用 rtk rewrite 的子进程须剥除 `RTK_REWRITE_HOST`。
6. **Windows 优先**：本仓库面向 Windows（本机 rtk 在 `C:\Users\HANXIAO\.local\bin\rtk.exe`，PATH 可直接解析 `rtk`）。
7. **退出码保真**：`rtk rewrite` 必须经 subprocess seam（`subprocess.spawn({ argv })`）直起，argv 不经 shell。Windows 的 `pwsh -Command` 会把任何非零退出码坍缩成 1——exit 3（ask）被读成 1（不改写）、exit 2（deny）被读成放行；shell seam 只在 subprocess 服务缺席或抛错时兜底（已由 `npm run verify:live` 实测锁定）。两条 seam 的 argv/命令都必须带 `--`（`rtk rewrite -- <cmd>`），防止 `--help` 之类被 rtk 解析成自身 flag；且**禁止跨调用缓存改写决策**（rtk 按 cwd 读项目权限规则，缓存会跨项目串 allow/deny 并屏蔽规则热改）。

## 3. 模块拓扑

| 模块 | 职责 | 边界 |
| --- | --- | --- |
| `lib/index.js` | apply 入口：配置归一化、注册 pre-execute 改写层 / `rtk` / `rtk_stats`、awareness section（lib/awareness.js）、调用 `installPwshShadowLifecycle` 按 agent 注册/跟随 pwsh 遮蔽（`excludeTools` 含 `pwsh` 或 `mode: "off"` 时不注册）；`inject` 仅硬依赖 `tools`/`shell`/`systemPrompt`/`shellEnv`，`subprocess`/`workingDirectory`/`sandboxPolicy` 经 `ctx.get` 惰性可选获取；根导出 `normalizeConfig`/`KNOWN_SHELL_TOOLS`/`KNOWN_FILE_TOOLS`/`AWARENESS_TEXT`（与 .d.ts 对齐） | 不直接实现改写逻辑 |
| `lib/hook.js` | `tools/pre-execute` 透明改写层：动态判定目标 shell 工具（已知名单 + 配置扩展 − 排除名单 − 自注册工具）、替换 `exec.arguments` 引用（深冻结参数不可原地写）、exit 2+消息抛错阻止；`next()` 只在探针 try 块外调用一次，下游抛错/拒绝原样传递 | 不注册工具 |
| `lib/rewrite.js` | rtk rewrite 子进程调用（`rtk rewrite -- <cmd>`，subprocess seam 优先、shell seam 按 pwsh/bash 方言加引号兜底；**无结果缓存**）：外部取消与超时分离（均立即 terminate 且不重试 shell，分别记 `cancelled`/`timeouts`）；ENOENT 缺 rtk 二进制记 `unavailable` 且不冷启 shell，缺 cwd 记 `errors` 且不跨目录跑 shell，普通服务异常仍 shell 兜底；`decideCommandRewrite` 统一决策；`resolveCommandWorkdir`/`resolveSessionBaseCwd`（动态 `workingDirectory.get`/`ensure` 优先于 `header.cwd`，再回退 `process.cwd()`）；`resolveSandboxPolicy`、RTK_DB_PATH 前缀与 dshHome | 不感知 DSH 事件 |
| `lib/verify.js` | 语义校验：`rtk rewrite` 提案去掉插入的 `rtk` 后必须等于原命令（或上游已知无损映射），并校验控制操作符与长度 | 纯函数，不做命令等价映射 |
| `lib/post-execute.js` | 结果侧：`[rtk] ran:` / `[rtk] fell back:` 注解（按 UTF-8 字节阈值），以及 `rtk pipe` 二次压缩（只走 subprocess seam；默认跳过已改写/显式 rtk、文件工具（含 `ops_read_files`/`ops_inspect_local_file`）、JSON/XML、连续行号源码、编译/运行失败诊断（javac/rustc/gcc/clang/Java 异常与带上下文的编译警告、非零结构化 `value`）与恢复提示；`compressMinSavingsPercent`/`Bytes` 双重门槛；任何异常返回原 decision） | 只改 decision 的 content 字段（保留其他字段）；不碰 `value` 替换 |
| `lib/pwsh-tool.js` | RTK-aware pwsh 工具与 `installPwshShadowLifecycle`（仅作用域链出现 stock pwsh、`mode !== "off"` 且未排除 `pwsh` 时按 agent 注册**一个**固定 wrapper；监听全局 `tools/change` 并用 getter 原地转发最新 stock 的 schema/`parameters`/`output`/`presentCall`，跳过自身 wrapper 查下层 stock，解决 jobs 晚挂载重注册后 wrapper 仍是旧定义；`agent/disposed` 注销；有原生 `execute` 时委托最新原生 `execute`，完整保留 `run_in_background`/审批/输出契约，后台命令原样直跑；消费 hook 的 preDecision 避免重复探测；仅当最初 stock 无 `execute` 时退回独立 foreground 实现；`dbRedirect` 为 true 时前台才加 `RTK_DB_PATH` 前奏，默认 false 不加） | 复用 rewrite.js；监听回调不抛错 |
| `lib/rtk-tool.js` | 独立 `rtk` 工具（免改写直达） | 复用 pwsh-tool 渲染 |
| `lib/stats-tool.js` | 只读 `rtk_stats` 工具：`gain`/`discover`/`session` 参数映射，拒绝 session+json；`plugin` 报告本地实例指标（text/json，不跑 shell） | 不写统计库，无 reset/watch；plugin 指标不存命令/原文 |
| `lib/recall-tool.js` | 可选（`recallTool` 默认 true）只读 `rtk_recall`：严格 4–64 hex hash 校验，拒绝 `lines`+`from`、`full`+`from`、`full`+`lines`、`from`+`grep`、`list`+过滤参数（RTK 1.3.0 `--full` 覆盖 `from`/`lines`，`from` 先切未过滤源行使 grep 命中数推不出下一源行号），默认最多返回 200 行（上限 1000）；截断提示按模式给安全参数（list 不提 from/lines，普通给 `from: N` 并提示省略 lines，grep 只建议加大 lines 不提 from） | 走 shell seam + sandboxPolicy；rtk 缺席/无 recall 子命令返回友好提示，但 `exec.signal` 取消与 `AbortError` 原样抛出 |
| `lib/metrics.js` | 每插件实例 `createMetrics`：整数计数器 + 有界耗时样本窗口（默认 512）算均值/P95、pipe 输入/输出/节省字节 | 纯内存，不写盘，不记录命令或输出文本 |
| `lib/awareness.js` | 官方 `RTK.md` 探测（project → `~/.claude` → `~/.config/rtk`）、Claude 措辞适配、长度上限 | 读盘失败一律回退内置文本 |
| `lib/foreground-schema.js` | `rtk` / `rtk_stats` / `rtk_recall`（以及无原生定义时的独立 pwsh 兜底）共享的 output.schema（原生 pwsh wrapper 用 stock output.schema） | 纯常量 |
| `lib/config.js` | 配置归一化：`mode`/`shellTools`/`excludeTools`/`timeoutMs`/`maxCommandChars`/`askPolicy`/`semanticGuard`/`annotateRewrites`/`annotateMinBytes`/`compress`/`compressTools`/`compressExcludeTools`/`compressFileTools`/`compressRewritten`/`compressMinSavingsPercent`/`compressMinSavingsBytes`/`compressThresholdBytes`/`compressMaxBytes`/`compressTimeoutMs`/`recallTool`/`dbRedirect`/`awareness`/`guidanceFile`/`awarenessMaxChars` | 纯函数 |

依赖方向：index → hook/post-execute/stats-tool/recall-tool/awareness/rtk-tool/pwsh-tool/config → rewrite → verify；`hook` 与 `post-execute`/`pwsh-tool` 通过 WeakMap 共享 rewrite/preDecision 记录（按 `exec` 生命周期回收）；`pwsh-tool` 从 hook 导入 `preDecisionOf`（无循环依赖）；工具模块共用 foreground-schema；`metrics` 注入 `services.metrics`。零运行时 npm 依赖。

## 4. 目录结构

```
lib/            插件源码（ESM）
lib/types/      手写 .d.ts
tests/          node:test（rewrite / integration / schema / post-execute / stats / verify / awareness / pwsh-shadow）
scripts/        live-verify.mjs（活体端到端验证，npm run verify:live）+ git-bash.mjs（从 git 位置推导候选并实测 rtk，排除 System32 WSL bash，供 L6 使用与单测）+ compat-bench.mjs（只探测兼容性与基准，npm run verify:compat）
cordis.patch.yml  dsh.bundle.patch：插入本插件，保持 stock tool-pwsh 启用（按需按 agent 遮蔽）
```

## 5. Skill 调度表

| Skill | 触发条件 |
| --- | --- |
| `cordis-plugin-development` | 设计/调试/安装本插件、bundle 清单、install_bundle 验证 |
| `cordis-composition-reference` | 改 cordis.patch.yml、 Loader YAML 语法、宿主插件包盘点 |
| `software-development-workflow` | 任何功能开发/重构（小步 + 实证验证） |
| `karpathy-guidelines` | 写码/评审时防过度设计 |
| `win-shell-paths` | 生成 PowerShell/cmd/MSYS bash 命令或长 Windows 路径前必读 |
| `verification-before-completion` | 声称完成/通过之前 |
| `git-commit` | 需要提交时（用户明确要求才 commit/push） |
| `hai-audit-docs` | README 与实现漂移审计 |
| `project-agents-md` | 本文件的结构校准与更新 |
| `i-have-adhd` | 常驻（输出风格） |

## 6. MCP 调度表

| MCP | 触发条件 |
| --- | --- |
| `basic-memory` | 确认环境参数/踩坑后按 `rules/memory-consolidation-policy.md` 记忆；`project` 一律 `main` |
| `context7` | Node API / cordis 用法存疑时查文档 |
| `codegraph` | 仅当仓库存在 `.codegraph/` 时使用（当前未建索引，不主动 init） |
| `rea` | 逆向外部二进制时用（本仓库常规开发不触发） |

## 7. 开发、验证与 DoD

```bash
npm test        # node --test --experimental-test-isolation=none <package.json scripts.test 显式列出的 8 个文件>（130 个用例，零依赖，无需安装）
npm run verify:live                     # 真实 rtk + 真实 shell 的端到端验证（需 rtk 在 PATH；PS + Git Bash 下 26/26 executed；Git Bash 或 PS 缺席时对应项记 SKIP 不计 PASS：非 PS 有 Git Bash 23/23 (3 SKIP)，无 Git Bash 20/20 (4 SKIP)）
npm run verify:compat                   # 只探测不执行样本命令的兼容性 + rtk pipe 基准（rtk 1.3.0+）
rtk rewrite -- "<cmd>"; echo $LASTEXITCODE   # 实机验证改写行为（本机 rtk 1.3.0+；勿漏 `--`）
```

DoD：全部测试通过；新改写行为有用真实 rtk 二进制跑过的证据；插件在「有 ops」与「无 ops」两种 profile 的模拟 ctx 下行为正确；`cordis.patch.yml` 语义未漂移。交付声明前必须实际运行过验证命令；活体行为以 `npm run verify:live` 在 PowerShell 下 26/26 通过为证（含 post-execute 注解、`compressRewritten` 开关下真实 `rtk pipe` 压缩、编译诊断不送 `rtk pipe`、缺 rtk ENOENT 不冷启 shell、外部取消立即终止不回落 shell、bash 方言单引号（用 git-bash.mjs 实测含 rtk 的 Git Bash，不碰 System32 WSL bash）、无缓存跨目录 allow/deny 热改与 `rtk_recall` 真实恢复）。
