# dsh-rtk

**RTK × DSH 双模适配插件**：让 DSH agent 的 shell 命令自动经 RTK（Rust Token Killer）改写压缩，实测可省约 45% token。有 ops 没 ops 的 profile 都能用。

- 仓库：https://github.com/xiao-hans/dsh-rtk
- 版本：v0.3.0
- 许可证：MIT
- 实测基准：DSH 0.2.1-rc.2 · RTK 1.2.0 · Windows

---

## 这个项目是什么

**dsh-rtk 是一个薄层适配插件**，把两个现有工具接在一起：

- **DSH（DeepSeek Harness）**：AI 编程/agent 框架。模型通过工具调用执行 shell 命令，输出原样喂回模型——输出越冗长，token 烧得越多。
- **RTK（Rust Token Killer，[github.com/rtk-ai/rtk](https://github.com/rtk-ai/rtk)）**：单二进制 CLI，把 `git`、`find`、`grep`、`read`、`cargo`、`pytest`、`npm` 等命令的输出压缩成紧凑形式——同样的信息，更少的 token。

**定位**：本插件**不 fork、不修改 RTK**。所有命令变形/过滤/deny 规则都属于 RTK 本体（`rtk rewrite` 的 registry 是单一事实源），插件只做 DSH 侧的接入。

## 双模设计（v0.3.0 起）

不再绑定 `pwsh`。插件在两种 profile 里都能工作：

| profile 形态 | 工作方式 |
|---|---|
| **有 shell 工具**（dsh-ops 的 `ops_bash`、preset 的 `pwsh`、自定义 `bash`/`shell` 等） | 挂 Host 公共事件 `tools/pre-execute`，对目标工具的 `exec.arguments` 做引用替换式改写（决策交给 `rtk rewrite`；DSH 0.2.1-rc.2 参数深冻结，只能换引用）——工具定义原样保留，模型无感 |
| **无任何已知 shell 工具** | awareness 提示词引导模型显式用 `rtk` 工具；`pwsh` 遮蔽仅在 stock `pwsh` 真实存在时才注册，不污染工具面 |

## 功能

1. **透明改写层**（`tools/pre-execute`）：模型照常调用 `ops_bash("git status")`，插件在执行前问一句 `rtk rewrite`，能改写就原地替换成 `rtk git status`。目标工具集 = 内置名单（`ops_bash`/`pwsh`/`bash`/`sh`/`zsh`/`shell`/`terminal`/`run_command`/`execute_command`）∪ `shellTools` 配置 − `excludeTools` 配置 − 本插件自有工具。改写决策通过 subprocess seam 直接起 `rtk rewrite`（argv 不经 shell），上游退出码 0/1/2/3 原样保留；Windows 的 `pwsh -Command` 会把一切非零退出码坍缩成 1，所以 shell seam 只作兜底。
2. **独立 `rtk` 工具**：模型可显式调用（`rtk("git log --oneline -3")`），`rtk bypass <cmd>` 还能跳过 pipeline 规则，`rtk gain` 看省 token 统计。
3. **RTK awareness 系统提示段**：告诉模型"输出即完整结果，不要重跑命令要全量输出"，并交代逃生门。
4. **RTK 感知 `pwsh` 遮蔽**（可选路径）：仅当 agent 作用域里 stock `pwsh` 真实存在时，在 `agent/created` 时注册 RTK 版 `pwsh`，让老 preset profile 也享受改写。
5. **RTK_DB_PATH 重定向**（自有工具）：把统计库指到 `$DSH_HOME/storages`（沙箱不可写时回退 `$env:TEMP`），让 `rtk gain` 在 DSH 里可用。

## 工作原理

```
模型调用 ops_bash("git status")
        │
        ▼
tools/pre-execute（透明改写层）
  ├─ 目标工具？非自有/非排除/在名单内
  ├─ 命令合规？非空/未超长/非 RTK_DISABLED=1/非已是 rtk 形式
  ▼
rtk rewrite "git status"   ← 改写判断 100% 委托上游 registry
        │
        ├── exit 0/3 且有改写 → 执行 "rtk git status"（省 token）
        ├── exit 1           → 原命令原样执行
        ├── exit 2 + 消息     → 用该消息阻止执行（rtk pipeline 规则 deny）
        └── 超时/崩溃/任何异常 → 原命令原样执行（绝不阻塞）
```

**退出码契约**（与 RTK 上游 hooks/README.md 一致）：

| `rtk rewrite` 退出码 | 含义 | 插件行为 |
|---|---|---|
| 0 | 改写且 allow 规则全覆盖 | 使用改写结果 |
| 1 | 无改写 | 原样执行 |
| 2 | deny 命中 | 有消息 → 用消息阻止；无消息 → 交宿主权限体系 |
| 3 | 改写但需 ask | `askPolicy: allow`（默认）用改写结果，宿主审批照常生效；`block` 则放弃改写 |

**两条关键保证**：

- **绝不阻塞**：`rtk` 不存在、`rtk rewrite` 超时（默认 4s）/崩溃/输出为空/任何异常，都回退原命令。
- **判断交给上游**：复合命令（`&&`/`|`）、`exclude_commands`、`RTK_DISABLED=1` 逃生门、already-rtk 透传，全部由 rtk registry 处理，插件本地零等价逻辑。

## 与 dsh-ops 的共存（不冲突论证）

- **不重注册、不遮蔽任何 `ops_*` 工具**——dsh-ops 的工具定义、命名、作用域原样保留。
- 只挂 **Host 公共事件**（`tools/pre-execute`、`agent/created`）和 system prompt section，这是插件的标准扩展点。
- `rtk` 工具名是本插件独占命名空间，与 dsh-ops 无交集。
- rtk 二进制缺席时，插件退化为无操作：所有命令原样执行，行为与未安装插件完全一致。

## 前置要求

- **Windows**（插件面向 Windows 设计与测试）
- **RTK 1.2.0+** 在 PATH 中（本机 `C:\Users\<你>\.local\bin\rtk.exe` 即可）。1.2.0 起上游 registry 对 bash/PowerShell 命令自洽处理，插件不再本地补丁映射。
- **DSH**（0.2.1-rc.2 实测；通过特性探测适配，不锁版本）
- 可选：`rtk init -g` 安装全局 hook，消除 `[rtk] No hook installed` 提示

## 安装

把插件作为 bundle 装进目标 profile。以 `web` profile 为例，编辑 `~/.dsh/profiles/web/package.json`：

```json
{
  "name": "dsh-profile-web",
  "private": true,
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "@deepseek-ai/dsh-web-app",
        "@dsh-external/dsh-rtk"
      ]
    }
  },
  "dependencies": {
    "@dsh-external/dsh-rtk": "github:xiao-hans/dsh-rtk#v0.3.0"
  }
}
```

然后安装并启动：

```bash
dsh plugin --profile web install
dsh web
```

> 插件**零运行时依赖**（只 import Node 内置模块）。`dsh plugin install` 把参数转发给 profile 目录里的 pnpm，pnpm 原生支持 `github:` 依赖，克隆对应 tag 即可——任何机器都能装。

> **装完或升级后要重启 host**：DSH 启动时才 import 插件模块，运行中不会热重载 `~/.dsh/profiles/<name>/node_modules` 里的副本。改完源码要同步到该目录并重启 GUI（或新开会话）。

## 配置

在 bundle 配置（`cordis.patch.yml` 的 `config`）或 profile 配置里传入：

| 键 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `mode` | `'auto' \| 'rewrite' \| 'off'` | `'auto'` | `off` 完全关闭透明改写层（`rtk` 工具与提示词保留）；`rewrite` 预留 |
| `shellTools` | `string[]` | `[]` | 追加要改写的工具名（如自定义 shell 工具） |
| `excludeTools` | `string[]` | `[]` | 从改写目标里排除的工具名 |
| `timeoutMs` | `number` | `4000` | `rtk rewrite` 探针超时；超时按"不改写"放行 |
| `maxCommandChars` | `number` | `16384` | 超过此长度的命令直接放行，不探针 |
| `askPolicy` | `'allow' \| 'block'` | `'allow'` | exit 3（改写+ask）时：`allow` 用改写结果，`block` 放弃改写 |
| `dbRedirect` | `boolean` | `false` | 透明层改写后给命令加 bash 式 `RTK_DB_PATH=` 前缀（仅 bash 类工具适用；自有 `rtk`/`pwsh` 工具始终用 PowerShell 式重定向） |

## 使用方法（装完后，模型视角）

| 模型调用 | 实际执行 | 说明 |
|---|---|---|
| `ops_bash("git status")` | `rtk git status` | 透明改写，token 大头 |
| `ops_bash("grep -rn TODO src/")` | `rtk grep -rn TODO src/` | 透明改写 |
| `ops_bash("cat package.json \| head -50")` | 原样 | rtk registry 判定管道不改写 |
| `ops_bash("npm test")` | 原样 | registry 未覆盖则透传 |
| `rtk("git log --oneline -3")` | `rtk git log --oneline -3` | 专用工具，直达 RTK |
| `rtk("bypass git push")` | `rtk bypass git push` | 跳过 pipeline 规则 |
| `ops_bash("RTK_DISABLED=1 git status")` | 原样 | 单命令逃生门 |
| `pwsh("git status")`（老 preset） | `rtk git status` | stock pwsh 存在时经遮蔽版改写 |

## 逃生门

- `RTK_DISABLED=1 <cmd>`：单命令绕过改写。
- `rtk bypass <cmd>`：绕过 pipeline 规则执行。
- 配置 `excludeTools: ["ops_bash"]` 或 `mode: "off"`：整工具/整插件关闭改写。
- `~/.config/rtk/config.toml` 的 `exclude_commands`：RTK 侧永久排除（支持 `"git push"` 前缀和 `^regex`）。

## 开发与测试

```bash
npm test        # 34 个单元/集成/schema 测试（node --test，零依赖）
npm run verify:live  # 真实 rtk + 真实 pwsh 的端到端活体验证（需 rtk 在 PATH）
```

测试覆盖：退出码契约（0/1/2/3）、超时降级、env 擦除（`RTK_REWRITE_HOST`）、结果缓存、双模目标集（KNOWN ∪ shellTools − excludeTools − ownTools）、agent 作用域 pwsh 按需注册、工具 schema 符合 DSH raw JSON-Schema 子集。

活体验证另证明两件事：`rtk rewrite` 经 subprocess seam 保真 exit 3（ask），而 pwsh shell seam 会把它坍缩成 1——所以改写层必须走 subprocess；`git status` 改写后输出确为 RTK 压缩格式。

## 版本与许可证

- **v0.3.0**：双模透明改写层（`tools/pre-execute`）、上游退出码契约、动态 shell 工具目标集、删除本地 Windows 兼容映射（改写判断全部交给 rtk registry）、`pwsh` 仅按需注册（无 pwsh 的 profile 工具面零污染）、`rtk rewrite` 经 subprocess seam 直起（退出码保真，规避 pwsh 坍缩）。
- **v0.2.0**：agent 作用域遮蔽修复、服务注入重构、管道/PowerShell 开关保护、RTK_DB_PATH 沙箱回退。
- 使用 [MIT License](./LICENSE)。
