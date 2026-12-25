# 一键「继续」· dsh-continue-guard

输入框下方多一颗 **继续** 按钮。任务被意外打断时（网络掉线、上游把回复截断、代理掐了流），点一下就把那个会话重新跑起来；并且会自己盯着网络——**网络一回来自动按这一下**，等 1~3 秒再发，不让你手动补话。

> 插件跑在 DeepSeek Harness 的 profile 里，Host 半身负责判定与投递，Client 半身只负责画那颗按钮。

---

## 它解决的两件事

### 1. 一键续跑

按钮常驻在 composer 停靠区（`conversation.composer.dock`，就是宿主显示「轮次 / 步数 / token」那一行）。点一下 = **以正常用户输入的形式**发一句 `继续`。

**点击走的是输入框自己的那条路**：`sessions.binding(id).session.beginSubmission(...)` + `session.prompt([{type:'text',text}], 'queue', …)`——和你敲字按回车是同一对 API。所以这句话会作为一条**普通用户消息**出现在对话里。注意它**不伪造任何消息来源**：这正是调用真实提交链路的意义，署名由宿主在真实链路上完成。

Host 侧另有一条兜底通路（`POST /resume`，署名 `plugin:dsh-continue-guard`），只在客户端拿不到 `sessions` 服务时启用。而**真实拒绝**（上游报错）绝不被兜底重试——那会把同一句话发两遍。

### 2. 自动续跑是真的把循环叫醒

自动续跑走 Host 侧：`agent.followup()` 既排队下一轮的提示词，**又唤醒驱动器**。如果只是往日志里写一条 `user/message`，消息看得见、循环却不会醒——那正是这款插件要修的病。没有活跃 Agent 时宿主会明确回报 `no-agent`，不会假装成功。

### 3. 断网 / 截断后自动续跑

**WiFi 掉线再重连是这条的重点**，而且有两条独立的证据通路（之前只有一条，所以漏了一半情况）：

1. **错误本身的形状**：`TRANSPORT` / `TIMEOUT` / 5xx / `fetch failed` / `ECONNRESET` / `getaddrinfo` / 未预期的 EOF… 这些一望即知是链路问题。
2. **这台机器自己报离线**：WiFi 掉线时，浏览器会先报 `offline`。有些 WiFi 断流并不产生上面那些 errno 文案，而是被上游表现成「空回复」「上游过载」这种通用错误——单看错误无法与额度/账号问题区分。但只要**本机在那一刻确实报了离线**，这就是链路问题，自动续跑。

浏览器恢复 `online` 时，插件把它当作**「链路已回来」的证据**（而不是等探测跑完），立刻走同一套 2 秒冷却。⚠️ 这里修过一个真 bug：原来这个恢复信号被 `if (!networkDown) return` 丢掉了 —— 而 `networkDown` 只有在探测**失败过**之后才为真，探测又慢（重试+退避可达 137 秒），所以在 WiFi 重连那一刻它通常是 `false`，信号被丢掉，会话就永远不续。现在恢复信号无条件被采纳，发送前的所有检查照旧。

**手动停止仍然永不续跑。** 这是用宿主源码定死的判据：`abortedCancelCause` 的取值是闭集（`user` / `parent` / `disposed` / `hook`），其中 `user` 只由 `cancel({kind:'user'})` 产生——也就是你按停止按钮、侧栏或命令触发的那条路径。**WiFi 掉线产生不了它**，所以「点了停止就不自动续」这条规则不需要任何妥协，也不会有误伤。

| 触发 | 默认自动续跑 | 为什么 |
|---|---|---|
| 网络中断（`TRANSPORT` / `TIMEOUT` / 5xx / `fetch failed` …） | ✅ | 链路恢复后重试是安全的 |
| 本机报过离线时出现的通用错误 | ✅ | 本机确实断过网，这是链路问题而非账号问题 |
| 上游截断（`max-tokens`，输出超限） | ✅ | 请求本身是成功的，只是没写完 |
| 回复里漏出原始工具/格式标记（如 `</arg_key></arg_value></tool_call>`） | ✅ | 坏回答，不是账号问题；换一次模型重试可能就好（聚合路由尤其如此） |
| 上下文超窗（`CONTEXT_WINDOW_EXCEEDED`） | ❌ | 该压缩，硬重试只会再撞墙 |
| 普通模型/代理错误 | ❌（可开） | AUTH、额度耗尽在本地与断网无法区分，乱重试等于白烧额度 |

**网络怎么判**：`navigator.onLine` 单独用不可信——网卡插着它照样是 `true`，哪怕背后是断掉的上联、captive portal 或没路由的 VPN。所以真正的判据是 Host 侧对几个探测目标发起的**带超时的真实请求**。探测失败不会把状态永久钉在“离线”：一个每 10 秒的巡检会自己重试，因为链路恢复这件事**不会给任何进程发事件**。反过来，浏览器报 `online` 是「链路已回来」的**第一手证据**，用它把等待缩短到 2 秒冷却，而不是傻等一轮探测跑完。

**发送前的三重护栏**：Agent 必须 `idle`（运行中投 followup 会烂在收件箱里）、收件箱必须空着、同一会话两次自动续跑之间还有最小间隔。连续自动续跑有次数上限；**人一说话就清零**——包括次数和间隔，因为人接手过之后，下一次失败是新的一轮。

### 4. 聚合路由漏出工具/格式标记时自动请模型重写

用聚合路由时偶尔会路由到垃圾模型，把 `<arg_key>description</arg_value></tool_call>` 这类**工具调用的格式标记当成正文直接吐出来**，用户当场就能看见——这是坏回答，不是报错，宿主会把它当成一次正常的 `assistant/message` 收下，原有链路完全不管。

插件在 `session/event` 上读到助手正文，一旦检测到这类标记（`arg_key` / `arg_value` / `tool_call` / `function_calls` / `invoke` / `tool_response` 等；宿主的 `stripStrayToolMarkup` **不覆盖** `arg_key`/`arg_value`/`tool_call` 单数），就把它记为 `upstream.tool-leak`，按正常自动续跑预算补一句「忽略格式标记、用自然语言重述并接着完成」。聚合路由下这次重试可能落到另一个模型，等于自动换一条干净的路线；不会误伤正常文本，也不改任何署名。

判定要求三条同时成立，缺一不可——这三条都是被真实的误报逼出来的：

1. **先剥掉代码块与行内代码**。回答「泄漏长什么样」时必然要引用那段标记，引用不是泄漏。
2. **必须出现收尾标签**（`</tool_call>` 这类）。只是在正文里提到 `<arg_key>` 开头不算。
3. **标记必须占据回复的相当比重**（默认 ≥30%）。垃圾模型的输出几乎整段都是标记；正常解释里夹一个收尾标签不是。

少任何一条，插件都会去「续跑」一个本来正确的回答，然后拿到同样的回答，再续跑——变成一个纠正正确答案的死循环。第 2 条尤其关键：诊断这个 bug 的对话本身就在反复引用这些标记。

### 5. 宿主重启后自动接上没跑完的会话

前三条都要求**会话还活着**（有 agent、有内存里的中断状态）。但如果 DSH 自己被关掉、崩掉、或被杀掉，那个「正在跑」的回合就**什么都没有了**：没有 agent，没有事件，内存状态也随进程一起消失。证据只剩会话日志，而它有两种形态，两种都要接：

- **回合没关**（`turn/start` 之后没有 `turn/end`）→ 进程被强杀/崩溃。宿主自己修日志时也用这个判据（`dsh-session` 的 `interruptedTurnClosers`）。
- **回合被 `disposed` 关掉**（`aborted/reason.disposed`）→ **正常关闭宿主、关机重启**。`AgentLoop.cancel({kind:'disposed'})` 会在退出时把正在跑的回合**补上结尾**，所以日志看起来是「已结束」——旧版扫描只找没关的回合，因此**这一类完全漏掉**，正是你说的「关机、宿主关闭后要接上」。判据的语义在两条路径上是相反的：**活着的时候** `disposed` 是「你主动结束」，绝不能续；**重启后看上一轮的日志**，它是「宿主半路走了」的指纹，必须续。

所以启动时会做一次扫描：

- 只看**最近 24 小时**内有活动的会话（`startupResumeWithinMs`），按最后活动时间**从新到旧**；
- 最多接上 `startupResumeLimit`（默认 3）个，不会一次唤醒一堆；
- 判定之后走**同一套** 2 秒冷却 + 探测 + 预算 + 间隔，不是另起一条发送路径；
- 结尾的判定**只认日志**，而且下面这些形状是在 **467 份真实日志**里数出来的，不是猜的：
  - 回合没关（`turn/start` 之后没有 `turn/end`）→ 进程中途退出 → 接；
  - `{"kind":"aborted","reason":{"kind":"disposed"}}` → 宿主正常关闭/关机 → **接**（`host.exit`）；
  - `{"kind":"error"}` 且错误是传输类（TRANSPORT / TIMEOUT / SERVER / fetch failed…）→ 当成断网 → **等网络探测通过**再接；
  - `{"kind":"max-tokens"}` → 输出被截断 → 按 `resumeOnTruncation` 接；
  - `{"kind":"aborted","reason":{"kind":"user"}}` → **人按过停止** → 永不接（这是明确要求）；
  - `{"kind":"aborted","reason":{"kind":"parent"}}` → 父会话结束，是有意的 → 不接；
  - `completed` → 没事，不接；
  - 上下文超窗（`CONTEXT_WINDOW_EXCEEDED`）→ 永不接（要先压缩，否则只是再溢出一次）。
- 判定为中断的会话会先**按老规矩种一个 episode**（复用同一套预算、探测、最小间隔、防连点），再在没有活 agent 时用 `agents.resume({ resumeSessionId })` 唤醒它——这也是宿主自己的崩溃恢复入口，它会顺手把那个没关上的回合补上结尾。
- **不抢别人的活**：会话已经有 agent 且在跑就跳过（界面可能已经先打开了它）。唤醒失败也不影响别的：episode 已经种下，手动打开那个会话照样会续。

### 没有 agent 的 episode 会被重新打开

「唤醒失败」曾经是**静默的死路**：2026-11-18 那次开机，扫描正确判定出两个 `host.exit` 会话、也种下了 episode，但 `agents.resume` 在挂载那一刻抛错（宿主自己的 `sessionPersistence` 还没接好），于是没有 agent。而没有 agent 就**没有任何事件**——没有回合、没有状态边、没有收件箱变化，`evaluate` 的每个门禁都正确却再也不会被执行，那两个会话一直停着，直到有人手打「继续」。日志里连痕迹都没有：`ctx.logger` 在这台机器上不落盘。

所以现在把「没有 agent」当成一个**要行动**的分支，而不是等待：

- `evaluate` 走到「没有 agent」时调用 `revive()`：用 `agents.resume({ resumeSessionId })` 重新打开会话，**有上限（5 次）、有间隔、串行不叠加**，并且重开成功后立刻回到正常门禁（探测、预算、2 秒冷却都照旧，不存在第二条发送路径）；
- 心跳会继续重试（`sweep` 不再跳过没有 agent 的会话），所以宿主启动慢一点也能等到；
- `agent/created` 也会重新评估——GUI 后来打开的那个会话同样能接上；
- 新的一次中断会把重开次数清零（旧的那 5 次属于另一次中断）；
- 每次尝试的结果都记在 `/list` 的 `startup` 里：`{ at, done, scanned, resumed, woken, skipped, items: [{ sessionId, reason, allowed, woken, error }], error }`。这是刻意做的可观测性——「扫描到底做了什么」必须能事后从 HTTP 回答，而不是重读代码猜。

### 跑得越久的回合越容易被看见（而不是被跳过）

开机扫描只读日志尾部，而「尾部」曾经是**固定 64 个 zstd 帧**：一边往回解一边累积，解到第一个 `turn/start` 或 `turn/end` 才停。问题是长回合的帧数可以远超 64——2026-11-21 那次实测中，一个跑了几十步的回合，尾部窗口里**一个边界都没有**，`classifyRecovery` 于是答「没事」、扫描直接跳过。

这就是「无法稳定接续」的机制：**回合越长，越会被跳过**，而被跳过的正好是丢了最多工作的那些会话。

现在 `maxFrames` 只是软预算：**没见到边界就不停**，一直往回解到出现边界，或触到硬上限（4096 帧 / 8MB），二者都可在日志里回答「为什么没找到」。同时：

- 往回解是增量的（只判断当前帧里有没有边界），不是每帧重新拼接整个尾巴——后者把加宽后的搜索从毫秒变成两分钟；
- 「有没有边界」只看每行的**行首**（`{"type":"turn/…`）：助手消息里**提到** `turn/end` 这几个字不算边界。这条是验证过程中实测到的——一个真实会话的最新帧里正好有这种正文，子串匹配把搜索提前一帧掐断，窗口里反而没有边界；
- 读到坏帧（被杀进程留下的垃圾字节）只跳过、不放弃，连续 64 个坏片才停——"边界在更早处"不该被一个坏帧掩盖；
- 启动槽位只被**策略真的会续的**判定占用：三个被判为 `error` 的会话（默认 `autoResumeOnError: false` 拒绝）曾经吃光 `startupResumeLimit: 3`，扫描在真正的 `process.exit` 会话之前就停了。策略拒绝的会话仍然种 episode（药丸还在），但不再占预算、也不去唤醒——要不要续跑不能取决于「不可续的日志恰好比它新」。

### 一条测量只授权一次尝试

断网时最糟的不是「没续」，而是**连续重试把预算烧光**：等网络真回来了，`maxAutoResumes` 已经用完，于是永远不再续。所以：

- 自动尝试必须由**一次新的测量**授权（`net.proof` 是单调计数器，不是时间戳——两次探测可以落在同一毫秒，用时间戳当身份会分不清「刚测出来的通」和「已经失败的那次」）；
- 续跑发出后 `quickFailMs`（30s）内又失败，说明死在链路上而不是被模型拒绝：**这一次的次数归还**，并按 `retryBackoffMs` 指数退避（2s → 60s 封顶）再试；
- 任何一次**被证明的恢复**（探测假→真、或一个回合正常跑完）会把所有停着的会话预算清零，不只是被分类成 `network.*` 的那些；
- 一次 `error` 若发生在监测自己刚测到下线的 60 秒内，就按 `network.stream` 处理——**以测量为准，而不是以错误文案为准**。

---

### 5.5 会话级自动触发（定时 / 本轮回复结束后）

除了「继续」，插件还提供一种**会话级绑定**的自动触发器：给当前会话挂一条提示词，到点、或本轮模型回复正常结束后，自动把这条提示词发回**同一个会话**。模型自己也可以调用工具创建/取消/查看（供长任务自排后续步骤），用户则随时能在输入栏看到并取消。

- **两种触发方式**：`timer`（定时，到点只触发一次）与 `turn_end`（本轮正常完成、会话结束回复后触发一次）。手动停止、报错、输出截断、被销毁的回合都**不算**完成，不会触发 `turn_end`。
- **触发提示词**：创建时必填，触发时原样投递。投递走和自动续跑同一条链路（`agent.followup()`，没有活跃 Agent 时经 `sessionController.resolveAgent` 重新打开），消息署名 `plugin:dsh-continue-guard`，**绝不冒充真人输入**。
- **模型工具（3 个）**：`continue_trigger_create`（`kind` + `prompt`，定时给 `afterSeconds` 或 ISO-8601 `at`；会话 id 只取调用方自己的 `exec.agent.session`，不接受参数传入）、`continue_trigger_cancel`（只能取消本会话的任务）、`continue_trigger_list`（只看本会话）。
- **用户管理面板**：输入栏停靠区「继续」「交接」旁边多一颗 **⏱ 自动触发** 药丸，带本会话待触发数量角标；点开是管理面板——列出本会话所有待触发任务（类型、计划时间或重试状态、备注、提示词摘要）与取消按钮，底部是添加表单（选定时/回复结束后、等待时间与单位、备注、提示词）。轮询刷新，发送/取消后立即可见。
- **持久化**：任务存在 `$DSH_HOME/storages/dsh-continue-guard/triggers.json`（与工作快照的 `repos.json` 同目录），原子写入、重启后恢复；定时器按最早到期时间只挂一个，超长等待按 2^31-1 ms 分段重挂。
- **失败处理**：投递失败（例如会话打不开、消息被拒）按 5s → 10s → 20s 指数退避重试，最多 4 次，之后记入历史为 `failed`，面板可见原因；成功记入历史为 `sent`。
- **数量限制**：全局最多 200 条待触发、单会话最多 30 条，避免失控。
- **路由**：`GET /api/dsh-continue-guard/triggers`、`POST /triggersCreate`、`POST /triggersCancel`，沿用同一个来源校验；不依赖循环驱动器（`agents`）或工具注册表（`tools`），缺失时对应能力降级、其余照常。

### 5.6 重启入口（桌面端「应用」菜单）

桌面端：重启入口位于窗口左上角 **应用** 菜单下拉列表的末端、**退出** 的下一项，标签为 **重启**。点击后由 Electron 原生流程执行 `app.relaunch()`，并沿用应用自身的 `quitWithoutConfirmation()` 走正常退出收尾（等待 Host 与后台任务安全关闭后重新启动），不是直接杀进程。该入口来自安装包 `resources/app.asar` 中 `lib/main.js` 的 `applicationItems()` 菜单模板，随「应用」菜单一起响应中文 / 英文等界面语言（英文为 `Restart`）。

- **为什么不在插件里加进原生菜单**：DSH 0.3.x 没有向插件开放 Electron 原生主菜单 / 标题栏菜单的扩展点；桌面端的「应用」菜单是在 Electron 主进程里构造的，所以只能通过给 `app.asar` 的菜单模板打一处最小补丁实现。
- **可复用补丁脚本**：`scripts/patch-native-restart-menu.mjs` 用普通 Node 直接按偏移改 asar 头部与数据（同步更新所有后续文件 offset、`main.js` size 与 SHA-256 integrity），不依赖 Electron 的 `fs` 视图。它会在改前自动备份 `app.asar.bak-original-menu`，落盘前先校验临时包（0 越界、哈希一致、提取出的 `main.js` 语法通过）再写入。用法：
  ```powershell
  $node = "C:\Users\TGL\AppData\Local\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
  & $node D:\DeepSeekHarness\dsh-continue-guard\scripts\patch-native-restart-menu.mjs --check-only
  & $node D:\DeepSeekHarness\dsh-continue-guard\scripts\patch-native-restart-menu.mjs --apply     # 升级/重装后重打
  & $node D:\DeepSeekHarness\dsh-continue-guard\scripts\patch-native-restart-menu.mjs --revert    # 恢复官方原包
  ```
- **升级会覆盖**：后续执行应用更新或重装会还原官方 `app.asar`，届时用上面的 `--apply` 重打一次即可；`--revert` 会用备份完整还原（回退校验 `ok:true, patched:false`）。
- **插件内的重启按钮仍在**：输入栏下方的停靠区（「继续」「交接」「自动触发」旁边）原本的 **重启** 按钮仍保留，但默认关闭，避免与菜单入口重复；如需启用，在 `cordis.patch.yml` 的插件配置里设 `restartEnabled: true`。它内部使用 `lib/restart.js`（纯 Node 内置模块，跨 `wscript`/PowerShell 的完全退出并重启助手，HTTP `POST /restartApp` 仍要求 `confirm: true` 及 loopback/Origin 校验）。
### 6. 工作快照：把改动按节奏提交成可读的历史

插件还会按改动量自适应地往你指定的仓库提交快照。**默认关闭**，装完不会自己提交；打开入口是「设置 → 工作快照」。

它取代了 `E:\GitAutoManager` 那套 Go 守护进程，只保留三件事：多仓库、自适应间隔、提交信息由模型总结。

**两道门，缺一不可**：

| 门 | 默认 | 为什么 |
|---|---|---|
| 改动够多 | ≥ 100 行，**或** ≥ 1 个二进制文件 | 贴图/模型/音频是 0 行，只卡行数会让美术改动永远提交不了 |
| 静默够久 | 最新改动文件静止 ≥ 90 秒 | Unity 保存场景要十几秒；抢在这之前 `git add -A` 会拿到半个文件 |

**不设规模上限**。测量算的是「上次提交 → 现在」的差异，不是项目总行数。实测 `E:\UnityHub\First` 一个下午 69 个文件、22.9 万行改动（prefab/动画/`.asset` 全是 YAML），任何总量天花板都会让这个仓库永远不被快照。

**节奏**：改动越大间隔越短（10–60 分钟，EMA 平滑）。计算的是「该不该看」，不是「必须提交」。

**提交信息**：统一成 Conventional Commits ——`<type>(<scope>): <摘要>`，下面一条一个改动目录，末尾是 `autosave:` trailer，再下一行是本次提交的提交者。模型可以改写摘要与条目，但 `type` 只能取白名单里的值（不认识的一律折回 `feat`），缺 type 的摘要会被补成 `feat(...)`，日期开头的摘要直接拒绝——这些都由 `normalizeSubject` 兜底，不靠模型自觉。正文与 trailer 永远来自实际 diff。

```
feat(First): 更新 Assets 等 3 个目录（+120/-7）

- Assets/Scripts: 4 个文件 +100/-5
- Assets/Prefabs: 2 个文件 +20/-2

autosave: dsh-continue-guard · 2026-12-08T08:00:00.000Z
提交者: TGL <tgl@example.com> · dsh-continue-guard
```

提交者身份取自该仓库自己的 `git config user.name/user.email`——工作机和个人机因此各记各的；仓库没配身份就不写这一行，交给 `git commit` 自己决定。

**本地提交失败不再变成弹窗循环**：Windows 打开 `core.autocrlf=true` 时，`git add` 会把 `warning: ... LF will be replaced by CRLF ...` 先打到 stderr，真正的错误（例如 `.dsh/tmp/…/Cookies` 被正运行的 Chrome 锁住 → `Permission denied`）在下一行。以前只取第一行，于是面板把警告当失败原因、每 30 秒重弹一次「即将提交」，又必然失败。现在错误摘要跳过 `warning:` 并优先取 `fatal:`/`error:` 行；失败一次就清掉 hold，把连续失败次数和 `retryAt` 落盘，按 3 → 6 → 12 … 分钟（封顶 60 分钟）退避，期间正常 tick 只报 `retrying`、不再弹窗；退避到点后的重试直接提交（不再重复通知），成功或工作区清空即清零。手动「立即提交」照常绕过退避。注意插件仍按你的 `.gitignore` 工作：被锁且未忽略的文件会让整次 `git add` 失败，处理办法是把它移出版本跟踪并写进 `.gitignore`（WordWorld 的 `.dsh/tmp/` 已这样处理）。

**与 GitAutoManager 共存**：插件用自己的 `autosave-plugin.lock`，提交前先看 `autosave-daemon.lock`——那台守护进程活着就跳过该仓库并在面板写明「GitAutoManager 托管」。**绝不复用那个锁名**：Unity 拉起器读它、超过 24 小时会 `KillQuietly(pid)`，而本插件的 pid 是 DSH 自己。

### 7. 一键交接：在同项目开新会话，把上下文指过去

会话跑久了总要换一个——上下文太长、话题换了、或者想从干净的地方重新开始。**交接**按钮做这件事：在**同一个项目**里新建一个会话，并把 `交接（原会话 id）` 预填进输入框。

它**不发消息**。按钮只打开一个空的会话，文字停在那里等你改或按回车。让插件替你把话发出去，等于让插件成为一条没人打过的消息的作者——那正是这个插件在别处一直拒绝做的事。

两个细节值得说：

- **项目由宿主解析，不由前端猜。** 工作区 id 只存在于 DSH 自己的 `workspace.json` 里（键就是 id，值里带 `sessionIds`），会话本身不带这个字段。所以 `POST /handoff` 拿 `sessionId` 去查，返回 `{ workspace: { id, path, title } }`；查不到（会话还没归到任何工作区）就返回 `null`，前端传 `undefined` 让外壳按当前视图决定。**猜一个 id 会把新会话开进别人的项目里。**
- **新建走的是侧栏自己的那条路。** `uiWorkspace.startSession(workspaceId, { prompt })` ——和「新建会话」按钮同一个入口，所以拿到的是真会话（有日志、有归档、有侧栏位置），不是插件捏出来的一个壳。

**草稿策略用默认的 `keep`**：输入框是空的就写入，你已经打了字就原样保留。为了填一句话而覆盖用户正在写的内容，这个交换不划算。



侧栏工作区行的 `⋯` 菜单（重命名 / 在文件夹显示 / 删除工作区）**没有插件扩展位**。核对过宿主客户端：

- `sidebar.workspaces` 下面可注册的位置只有 `session.menu.item`、`session.row.action`、`directoryFlow` 三个，全都属于**会话**行；
- 工作区行的菜单由 `useWorkspaceAccess` 的固定动词（新建/改名/删除/排序）生成，插件无法往里追加条目。

所以一键加入/移出放在**设置 → 工作快照**里，读的是侧栏渲染的同一份 `$DSH_HOME/storages/workspace.json`——列表与你左侧看到的一致，只是入口换了地方。

### 8. 提交前会先说一声，你可以让它延后

判定「该提交了」之后，插件不立刻写盘，先在输入框旁弹一张卡片：**哪个项目、动了几个文件、多少行**，两个按钮「延后」「立即提交」。

**不操作就照常提交**——这是通知，不是审批。窗口默认 10 秒（`noticeSeconds`，0 关掉）。让快照依赖用户点确认，等于人不在电脑前就永远不存。

**延后**做三件事：取消这一次、把下一次推后一个间隔、把「已等多久」也重新计时。最后这条是必需的——否则等满 `maxDeferMinutes` 的强制提交会立刻把它顶回来，按钮看起来就是坏的。

实现上是**两阶段**：判定结果写进仓库的 `hold`（含 `expiresAt`），下一轮 tick 若已过期就提交。所以它不阻塞 tick、不占仓库锁，面板关着也照常提交。顺带修掉一个同类缺陷：从未提交过的仓库重算截止时间时总答「就是现在」，那样推送 `nextDueAt` 会被下一轮覆盖——延后在这种仓库上原本是个空操作，现在用独立的 `postponedUntil` 记录。



```bash
# 从 GitHub 装（推荐）
dsh plugin add github:LLL-lyh0/dsh-continue-guard

# 或者先 clone 再按本地路径装
git clone https://github.com/LLL-lyh0/dsh-continue-guard
dsh plugin add link:./dsh-continue-guard
```

装完**重启 Harness** 才生效（bundles 只在启动时读一次）。想改行为就改 `cordis.patch.yml` 里的 `config`（字段见下），不用动代码。

本插件懒加载宿主自带的 `@deepseek-ai/dsh-llm`（用于判定"这轮到底是被网络截断、还是真的结束了"），以 `peerDependencies` 声明、`optional: true`；加载不到时退化成只看状态机的保守判断，不会挂掉。

> ⚠️ **不要**在这个包里裸 `import '@deepseek-ai/...'`。插件可能以 `link:` 方式安装，Node 会从 **workspace 的真实路径**解析，而 workspace 没有 `node_modules/@deepseek-ai/*`，裸 import 会在加载阶段抛 `ERR_MODULE_NOT_FOUND`，整个插件直接不挂载（本仓库实测过）。需要 harness 模块时走 `createRequire(process.execPath)` + `import(fileURL)`，并且**必须留本地兜底**——`index.js` 里的 `loadHarnessModule()` 就是这么写的。

---

## 配置

全部在 `cordis.patch.yml`，键与 `Config` 一一对应（有静态门禁盯着，写错键 = 加载器直接拒绝该行）：

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `text` | `继续` | 手动点击与自动续跑发送的文本 |
| `autoResume` | `true` | 自动续跑总开关；关掉只剩手动按钮 |
| `resumeDelayMs` | `2000` | 网络恢复后到发出「继续」的等待（建议 1000–3000） |
| `maxAutoResumes` | `3` | 连续自动续跑上限；人一说话就清零 |
| `autoResumeOnError` | `false` | 普通错误是否也自动续跑 |
| `resumeOnTruncation` | `true` | 输出在 max-tokens 处截断时是否自动续跑 |
| `probeUrls` | deepseek / baidu / github | 连通性探测目标；**并行**各试一次，谁先答上来算谁 |
| `probeTimeoutMs` | `4000` | 单次探测超时（并行，所以一轮最坏就这么多） |
| `netCheckIntervalMs` | `10000` | 常驻网络监测的心跳：不管有没有会话在等，都按这个节奏问一次「现在能不能上网」 |
| `probeRetries` | `5` | 发送前一次「确认链路」的重试次数（慢，但只在真要发之前跑一次） |
| `probeBackoffMs` / `probeBackoffMaxMs` | `3000` / `30000` | 上述确认的重试退避基数与上限 |
| `minResumeGapMs` | `4000` | 两次自动续跑的最小间隔 |
| `quickFailMs` | `30000` | 续跑发出后这么快就再次失败，说明死在链路上而不是被模型拒绝：这一次的预算归还，并按退避重排 |
| `retryBackoffMs` / `retryBackoffMaxMs` | `2000` / `60000` | 上面那种「刚发出就挂」的连续次数对应的退避基数与上限（2s、4s、8s… 封顶 60s） |
| `minResumeDelayMs` | `1200` | `resumeDelayMs` 的下限，防止配成 0 秒连打 |
| `startupResume` | `true` | 启动时是否扫描近期会话、接上被进程退出打断的回合 |
| `startupResumeWithinMs` | `86400000` | 只回看这么久以内的会话（默认 1 天） |
| `startupResumeLimit` | `3` | 一次启动最多自动接起几个会话 |
| `startupReadyTimeoutMs` | `30000` | 唤醒前最多等该会话自己的预设挂载并可用多久（注册表里只有别的预设、目标缺失或标记为 broken 都不算就绪）；超时也照常唤醒（等死人比早起更糟） |
| `startupReadyPollMs` | `500` | 等预设注册表 / 目标预设时的轮询间隔 |
| `startupToolWatchdogMs` | `10000` | 唤醒后回读该会话首个请求的工具数；≤2 个就记一条告警（0 关闭） |
| `pill` / `showReason` | `true` / `true` | 按钮外观；是否把原因写进 hover 提示 |
| `restartEnabled` | `false` | 在输入栏下方显示「重启」按钮（可选；桌面端默认改用「应用」菜单里的「重启」） |
| `verbose` | `false` | 排查「为什么没自动继续」时打开 |

`probeUrls` 值得按环境改：某些网络会拦这些域名，探测连不上就会被当成「还没联网」。为此监测有一条**旁证**通路：只要有一个回合**正常跑完**（`turn/end` 且 `kind: completed`），就说明链路是通的，探测的结论会被它推翻。这条不是补丁而是必需——本机走的是自带 CA 的 TLS 终结加速器，裸 `fetch` 去探 `api.deepseek.com` 可能因为证书校验失败而永远「不可达」，只看探测结果会永远不续跑。

---

## 按钮怎么读

| 状态 | 外观 | 含义 |
|---|---|---|
| 空闲 | 半透明 | 没检测到中断；点了照样补一句「继续」 |
| 蓝色高亮 | 实心 | 检测到中断，可一键续跑 |
| 转圈 + 倒计时 | 琥珀色 | 网络已恢复 / 已排定，N 秒后自动发 |
| 「正在检测网络…」 | 琥珀 + 红点 | 探测中 / 还没恢复 |
| 绿色「已发送」 | 绿色 | 会话真的重新跑起来了 |

---

## 验证

五道门禁，全部离线可跑，`npm test` 一次跑完（346 项）：

```bash
node scripts/verify-host.mjs        # 104 项决策规则 + 启动恢复 + 网络监测 + 自动触发 + 重启助手（虚拟时钟 + 假 agent）
node scripts/verify-client.mjs      # 50 项按钮状态机 + 一键交接 + 提交提示 + 自动触发面板 + 重启确认（VM + React 桩 + 假宿主）
node scripts/verify-bundle.mjs      # 38 项静态接线检查（含触发工具/路由、重启路由接线）
node scripts/verify-mount.mjs       # 62 项挂载与端到端投递（假 ctx + 真路由 + 假网络 + 启动恢复 + 自动触发 + 重启路由）
node scripts/verify-autocommit.mjs  # 92 项快照：仓库锁 + 两道门 + 间隔 + 提交信息 + 提示窗 + 失败退避 + 工作区列表
```

外带一道 meta 门禁（`node scripts/check-readme-counts.mjs`，也在 `npm test` 里）：它把上面四个脚本真跑一遍，解析各自实际执行的项数，和本节引用的数字逐个比对，**对不上就转红**。加它是因为这些数字原来是手写的，已经悄悄漂过一次（写着 89、实际 100）——需要人记得更新的数字迟早是错的，而错掉的数字会让整段验证说明看起来像套话，于是真门禁也会被一起忽略。

**`verify-host`——判定规则。**「该续的时候续了、不该续的时候没续」是看界面看不出来的，所以用可以手拨的虚拟时钟和假 agent 把每条决策钉住：正常结束/用户 stop 不算中断；上下文超窗永不自动续；截断会续；探测失败后靠 10 秒巡检重试而不是等一个永远不来的事件；运行中 / 收件箱非空时不投；预算封顶；人说话后预算与间隔一起清零；自己发的消息回声不算人类介入；`turn/start` 结算 episode；连点不双发；手动点击永远可用且不吃自动预算。

尾部读窗那三条也在这里：把一条 `turn/start` 埋进 199 个 `step` 帧之后，断言「64 帧软预算」下判不出来（复现真 bug）、加宽后判得出来；再断言加宽之后**依然只解到边界为止**（不然就是「把整个日志读进内存」的另一个名字）；最后用真正的坏字节（不是被截断的帧——zstd 会把能解的部分解出来，截断造不出失败）钉住「坏帧不能掩盖更早的边界」。这些都是先有真实日志上的 `shortVerdict=null / fullVerdict=process.exit` 对比，才写成断言的。

**`verify-client`——状态机。** 把真实的 `client.js` 塞进 Node VM，配上够用的 React 桩和不带 DOM 的假宿主，逐个状态渲染那颗按钮：每个宿主状态都有非空文案、倒计时不会显示负数、armed 是琥珀色、探测中与等待中必须文案不同、预算耗尽要说明原因、点击会 POST 且成功后要真的回显、同一 tick 连点只发一次、所有请求都是文档相对路径。点击那条路单独钉死：**先走 `beginSubmission` + `prompt`（不再碰 HTTP 路由）**、发出的字来自配置而不是硬编码、被上游**真实拒绝**时如实报告且**绝不**降级重发（否则同一句话发两遍）；只有拿不到 `sessions` 服务时才回落到 `POST /resume`。

**`verify-bundle`——静默失效。** patch 里的键 schema 不认（加载器拒绝该行、插件凭空消失）、`exports` 指向不存在的文件、图标不是合法 SVG、client 用了 root-absolute 路径（`<base href="./">` 下永远打不到路由）、硬编码颜色、host 顶层裸 import harness 包，以及**注入形状**：`webServer` 必须是静态硬依赖、路由必须注册在插件上下文而不是 `agents` 注入里、`sessions` 必须是**延迟注入**（写成静态依赖会让整块客户端插件永远 pending，连按钮都不渲染）。还有**服务调用形状**：`ctx.agents` 是 `AgentRegistry` 门面而不是 `AgentLoop`，它的 `resume(options)` 只收一个参数（`ownerCtx` 由门面自己补），写成 `resume(scope, {...})` 会把上下文当成 options、`options.resumeSessionId` 变成 `undefined`，启动恢复于是静默失效——静态扫描把这条钉在代码上，不依赖任何假件。这些检查扫描的是**剥掉注释后的代码**，避免被自己的说明文字误伤。

**`verify-mount`——挂载与真实投递。** 前三道测的是零件，这道测的是**接头**：用假 ctx 真正跑一次 `apply()`，再通过注册出来的真路由发 HTTP 请求，断言 followup 真的投递到 agent、消息署名是 `plugin:` 而非伪造的 `user`、连点只发一条、以及**没有循环驱动器时路由依然存在**（这条正是 404 的回归守卫）。启动恢复也在这道：搭一个临时 `DSH_HOME`，里面放一份真的 zstd 会话日志（有 `turn/start` 没有 `turn/end`，就是进程被杀掉留下的形状），跑完 `apply()` 后断言那个会话**真的被唤醒、而且真的收到了续跑消息**——只断言「调过 resume」是不够的，被唤醒的 agent 一开始就是 idle，不推它一把会话会被打开然后干坐着。这里的假 `agents` 服务必须**照真实门面长得一样**（一个参数的 `resume(options)`，并且像 `announce` 那样派发 `agent/created`），否则它比真货宽松、永远抓不到真货的报错。

> 这些门禁抓到过真 bug，不是装饰：HTTP 4xx 曾被误判成断网、人工介入后最小间隔仍拦住下一次续跑、`onClick` 里漏解构 `setState`（点击成功却抛 `ReferenceError`、成功提示永远不出现）、靠 React state 做连点防护（同一 tick 两下会真发两条）、点击走的是插件署名而不是用户输入（改走真实提交链路后，`beginSubmission` 漏掉会让回显凭空消失）、**HTTP 路由被绑在 `agents` 服务对里**（`agents` 缺席时全部点击返回 404），以及最隐蔽的那个——**启动恢复调服务用错了签名**：`ctx.agents` 是门面，`resume(options)` 只收一个参数，而代码写成 `resume(scope, {...})`，于是 `options` 成了上下文、`resumeSessionId` 变成 `undefined`，在 schema 校验那一层就死掉、连日志都没打开。它让 host / client / bundle 三道门禁**全绿**，因为它们谁都没执行到那一行；是 mount 门禁把假件补成真门面的形状之后才抓住的。
>
> 都在代码里修掉，并留下对应断言；每条另做了反向 mutation 验证（把 bug 放回去，确认门禁真的转红，且还原后文件逐字节一致——一个「还原了但没完全还原」的脚本会让下一轮测的是变异体）。当前 `npm run test:mutation` 共 **47 个 mutation 全部被抓到**：client 4 + monitor 25 + startup 15 + readme 3。
>
> 还有一条同样只在**真实数据**里才看得见：日志尾部是 `{"kind":"interrupted"}` 时，那是**宿主自己**补的收尾标记（`openTurnClosers(events, {kind:'interrupted'})`，`agents.resume` 修复孤儿回合时写的），语义就是「上一轮被打断、而且已经有人替它收了尾」。它原先会落到 `upstream.aborted`——那需要 `autoResumeOnError`（默认关），于是这种会话永远不被接续；更糟的是**它会被永久取消资格**：因为「尝试接续一次」这个动作本身就会写下那个标记，尝试失败之后，之后每一次启动扫描都会把它判成上游中止。现在它按 `host.exit` 处理（启动侧的崩溃指纹），并有一条端到端断言钉住：修好之后，同一个会话**确实被唤醒、而不是只被分类了一次**。
>
> 有一条 mutation 值得单独说：唤醒之后有**两条互相冗余的路径**都会去摆手（`observeIdle` 和网络监测第一次 null→true 的边），实测**只去掉任意一条门禁都是绿的，两条都去掉才转红**。所以 `observeIdle` 不是死代码；也正因为如此，针对「冗余安全网的一半」做单点 mutation 是**不可观测**的，报成 MISSED 是脚本选错了变异对象，而不是门禁的错——那条 mutation 因此改成同时去掉两条边。
>
> 还有一条**门禁自己的**缺陷，是 mutation 抓出来的：`verify-mount` 之前没有设置 `DSH_HOME`，于是 `apply()` 里的启动恢复扫描读的是**跑测试那个人的真实 `<home>/sessions`**。以前恰好没有可续跑的会话，所以看不出问题；上面那个 `interrupted` 修复一落地，真实会话里就多出一个可续跑的，它在挂载时被唤醒、顺手探测了一下网络——就这一次 `fetch`，让「挂载时必须先问一次网络」这条断言在**mount 检查被删掉**的情况下依然成立，门禁在变异体上变绿了。现在那道门禁用自己的一次性 `DSH_HOME`（只含它要用到的会话日志），并额外有一条断言把这件事钉死：`DSH_HOME` 必须是隔离目录、且挂载时**不许唤醒任何东西**。教训是通用的：门禁不能依赖运行者的机器状态，否则它会以「另一个原因」通过，而这正是 mutation 要抓的东西。

> **2026-12-17：就绪闸从「注册表非空」收紧为「该会话自己的预设已挂上且没有 `broken`」。** 历史日志里多次出现：`dsh-continue-guard` 自动续跑后，`request/header` 的工具从 87 个掉到 66 个，`subagent` / `subagent_fork` / `read` / `write` / `sh` / `find` 在同一刻被 `developer/message` 的 `tool-removal` 摘掉，随后真实调用返回 `Error: unknown tool "subagent"`。预设是按声明顺序逐个 eager-load 的：旧闸在 `rows.length > 0`（通常 `standard` 先到）时放行，排在后面的 `work` 可能还没注册，或注册了但随后被卸载重建——被唤醒的 agent 绑定的那一代工具层就跟着没了。现在 `isReady` 从会话日志的 `session.agentPreset`（首帧）和尾部 `agent-preset/selected` 读出该会话的预设，轮询到它出现在 `registry.list()` 且 `broken` 为空才放行，超时仍 fail-open 并打印最后看到的状态。`verify-mount` 新增 4 条：只列 `standard` 时不得唤醒 `work` 会话、目标预设 `broken` 时不得放行、超时后照常唤醒并记录预设名、没有预设名的旧日志仍走原「注册表非空」快速路径。

## 结构

```
index.js            Host：中断判定、续跑预算、探测、HTTP 路由、plugin entry；触发工具 continue_trigger_* 注册与工具定义
lib/restart.js      一键重启：桌面进程关系识别、无窗口脱离助手脚本（先全杀再起新进程）
lib/triggers.js     会话级自动触发：TriggerManager（定时 / turn_end、持久化、退避重试、单一定时器）
client.js           Client：composer 停靠区（继续 / 交接 / 自动触发 ⏱）+ 设置页「工作快照」+ 自动触发管理面板 (__ModuleLoader__ 懒工厂)
cordis.patch.yml    插入插件行 + 全部可调参数
locale/{zh,en}.json Plugin Manager 显示的标题与描述
icon.svg            原创图标（断开的环 + 播放楔形）
lib/
  harness.js            从宿主二进制解析 @deepseek-ai/*（asar 安全，带本地兜底）
  autocommit/
    lock.js             仓库锁 autosave-plugin.lock + GitAutoManager 托管检测
    git.js              execFile 封装、-z 解析（含重命名）、提交
    measure.js          HEAD→工作区差异 + 写入静默期
    interval.js         自适应间隔曲线（10–60 分钟，EMA）
    decide.js           有序拒绝表 → 提交判定（纯函数）
    message.js          模板兜底 + 模型改写 + autosave: trailer
    store.js            storages/dsh-continue-guard/repos.json 原子写
    workspaces.js       侧栏工作区列表（storages/workspace.json）
    llm.js              模型目录（与会话选择器同源）+ 一次生成调用
    engine.js           编排：tick / commitNow / 增删启停 / 设置
scripts/
  verify-host.mjs       101 项：中断判定、续跑预算、启动恢复、常驻网络监测、尾部读窗、自动触发（虚拟时钟 + 假 session 日志）
  verify-client.mjs     46 项：按钮状态机 + 一键交接 + 自动触发面板（VM + React 桩 + 假宿主）
  verify-bundle.mjs     31 项：静态接线 / 注入形状 / 服务调用形状 / 署名红线
  verify-mount.mjs      43 项：挂载与端到端投递（假 ctx + 真路由 + 假网络 + 启动恢复）
  verify-autocommit.mjs 69 项：仓库锁、两道门、间隔、提交信息、工作区列表（真临时 git 仓库）
  check-readme-counts.mjs  meta：本文件引用的项数 / 配置表必须与实测一致
  mutate-client.mjs     反向：把缺陷放回去，门禁必须转红
  mutate-monitor.mjs    反向：网络监测的每条判据都要能抓住对应的回归
  mutate-startup.mjs    反向：启动恢复（含那个用错服务签名的唤醒调用）必须能被抓住
  mutate-readme.mjs     反向：README 漂移（漏记配置键、写错项数）必须被抓到
```

## 红线

**两种续跑，两种署名，不能混。**

- **手动点击 = 真人此刻的输入。** 它不伪造任何消息来源，而是走输入框自己的提交链路（`beginSubmission` + `prompt`），由宿主在真实链路上完成「这是用户输入」的判定。这正是它不该被降级成插件消息的原因——那会把一次真实点击写成一个宿主从未做出的证明。
- **自动续跑 = 插件行为。** 署名 `{ kind: 'plugin:dsh-continue-guard', plugin: 'dsh-continue-guard' }`，**绝不冒用** `{ kind: 'user' }`——后者是宿主对「真人直接输入」的证明，会放行 goal 创建/恢复这类带权限的动作，也会被渲染成用户发言。自动续跑不是人，就不能装成人。

判断标准只有一句话：**这一次，是人按的，还是插件自己决定的？**
