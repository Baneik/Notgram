# Notgram 重构与优化计划

**状态**　阶段 A 至 D、E1、E2 已验收 · [E3 待验收](#e3-windows-候选证据复核) · **审查基线**　`main@d4ff186`（`0.5.0-rc.5`）· **适用范围**　Windows 桌面客户端

优先降低一次业务变更需要理解和修改的模块数量。保留 React、Zustand、Tauri、TDLib 和现有多窗口架构，逐个划清业务规则、状态写入和资源释放的责任。以行为回归、依赖范围和真实交互成本衡量收益。

**下一步**　已核对 Windows `v0.5.0-rc.5`。该版未签名，仓库检查和浏览器回归有失败，缺两份原生冒烟及安装、升级、卸载实测。按[候选核对流程](release-versioning.md#windows-candidate-evidence)在更高版本的签名候选上重新验收。保留原标签和制品，发布另行执行。

## 1. 起点与成果指标

下表记录审查时的快照。实施前在目标提交复核对应指标，后续比较使用相同统计口径。

| 需要降低的成本 | 审查基线 | 如何判断有改善 |
| --- | --- | --- |
| 跨层修改 | 从 `97e3e19` 到 `d4ff186` 的 128 个非合并提交中，19 次修改原生 Transport，其中 16 次也修改主 Store | 回看同类需求，区分协议变更与本地规则调整。纯展示、纯分页决策可在各自模块内完成 |
| 核心接口过宽 | `TelegramState` 有 239 个顶层成员，`TelegramTransport` 有 154 个方法签名。搜索控制器仅调用其中两个 | 控制器能用最小依赖独立构造，越权读写在类型检查时失败 |
| 界面中转 | `App.tsx` 有 151 处 Store 选择器调用，`ConversationProps` 有 89 个字段 | 新增共享消息操作无需逐层传递无关回调，主会话与讨论区通过同一行为测试 |
| 修改牵动测试 | `tauriTransport.test.ts` 有 133 处 `as unknown as TestableTransport` | 迁移范围内的行为测试通过公开契约驱动，内部字段改名无需成批修改测试 |
| 视口时序复杂 | `useConversationScroll.ts` 包含 65 处 `useRef` 和 18 处 `useLayoutEffect` | 状态转换可脱离 DOM 测试，真实滚动几何与切换性能预算保持通过 |

文件长度和调用点数用于定位热点。不要为了降低数字合并选择器、隐藏依赖或拆出仍需访问整个 Store 的文件。

### A1 工作基线

`main@8d0c5eb` 与审查基线之间仅增加计划和索引。以 `97e3e19..8d0c5eb` 复核，129 个非合并提交中，19 次修改 Tauri Transport，16 次同时修改主 Store。其余四项指标与上表一致。环境为 Windows x64、Node 24.18.0、npm 11.16.0、Babel parser 8.0.4、TypeScript 7.0.2、Vite 8.2.0、Vitest 4.1.10、Playwright 1.62.1、Rust/Cargo 1.97.1，复用现有锁文件与依赖。

在仓库根运行 `npm run imports:stats`。按导入方在 `src/` 下的一级目录汇总，包含 Mock、包和资源导入，排除 `.test.*`、`.spec.*` 与声明文件。按源码出现次数计数，带来源的再导出计入，混合声明只计一次运行时导入。显式纯类型声明和类型位置的 `import()` 单列。动态列统计运行时 `import()` 和 `require()`，不推断构建器消除的代码或 Worker URL。

| 导入方 | 文件 | 静态运行时 | 纯类型 | 动态 |
| --- | ---: | ---: | ---: | ---: |
| 根目录 | 1 | 6 | 0 | 0 |
| app | 1 | 56 | 7 | 0 |
| backup | 4 | 11 | 2 | 0 |
| components | 101 | 859 | 102 | 5 |
| contextMenu | 2 | 3 | 4 | 0 |
| hooks | 37 | 99 | 25 | 0 |
| i18n | 5 | 8 | 1 | 0 |
| media | 26 | 37 | 8 | 2 |
| notifications | 5 | 8 | 3 | 0 |
| release | 6 | 13 | 0 | 6 |
| shortcuts | 2 | 4 | 0 | 0 |
| store | 36 | 155 | 70 | 0 |
| telegram | 59 | 145 | 77 | 0 |
| theme | 1 | 1 | 0 | 0 |
| utils | 56 | 44 | 35 | 0 |
| windows | 8 | 25 | 0 | 0 |
| **合计** | **350** | **1,474** | **334** | **13** |

复核明细时，在同一干净提交上连续执行两次 `node scripts/source-imports.mjs --details`，比较按相对路径排序的 JSON。可用 PowerShell 直接验证，无需提交生成文件。

```powershell
$first = node scripts/source-imports.mjs --details
if ($LASTEXITCODE) { throw "First scan failed" }
$second = node scripts/source-imports.mjs --details
if ($LASTEXITCODE -or (Compare-Object $first $second -SyncWindow 0 -CaseSensitive)) { throw "Import scans differ" }
```

## 2. 必须保持的行为

| 领域 | 权责与不可破坏的约束 |
| --- | --- |
| 消息与历史 | TDLib 提供远端事实。Store 归并已提交的消息，`ConversationHistory` 管理阅读区间。缺页、缓存淘汰、远端删除和本地保留分别处理，迟到结果不能恢复已删除消息。见[会话状态模型](conversation-state-model.md) |
| 身份与生命周期 | 账号切换、连接重建、会话导航、查询替换各自使相应请求失效。消息操作同时核对所属聊天和消息 ID。论坛话题与频道讨论线程保留各自语义。见[论坛话题](forum-topics.md) |
| 发送与持久化 | 未发送内容与可淘汰的 UI 快照隔离。提交结果未知时禁止自动重放，已确认的附件组不得重复发送。设置同步继续遵循[备份白名单与修订规则](settings-backup.md) |
| 交互 | 视口协调器保留最终定位权。向上阅读时补页不抢回底部，动画结束不触发业务完成。保留[焦点所有权](focus-management.md)和[动效约束](motion-system.md) |
| 媒体与原生 | 同一文件的 Range 与完整下载共用 TDLib 游标，过期租约不得控制新播放。Rust 保留请求校验、文件授权和窗口能力边界。更新批次按序消费后确认。见[媒体播放模型](media-playback.md) |

## 3. 分阶段执行

P0 优先建立约束并缩小依赖面。P1 调整状态所有权和交互。P2 按实际变更频率整理原生模块。测试与性能记录贯穿各阶段，任务编号用于跟踪依赖和验收。

### 范围与收尾规则

1. **开始前固定范围。** 每个编号只交付列出的对象与场景。记录基线提交、适用的验证命令和既有失败。拆成多次提交时仍共用同一组通过条件。A、B、C 按已验收的清单封存，兼容路径的移除另按第 4 节处理。
2. **发现问题时判断是否阻塞。** 只有缺少本项必需证据、未满足本项通过条件，或本次改动破坏第 2 节约束时才阻塞。写明对应条件、复现步骤或缺失的证据。其他问题单列为[独立待办](#独立待办)，不追加到当前清单。改变范围时先明确替换哪些目标及验收条件，并记录原因。
3. **达到条件即结束。** 在第 5 节登记提交、实际结果、跳过项与遗留问题，勾选本项并转入下一项。阶段验收只核对列出的跨项场景，可复用代码和环境一致的证据。必需检查未执行时标为待验收，不用其他套件的通过数代替。

### A · 固定基线与架构边界（P0）

- [x] **A1　建立可比较的起点。** 记录工作提交、工具版本、受影响测试、已有失败和跳过项。用[项目已有的 Babel 解析器](../package.json)统计静态运行时导入，单列类型导入与动态加载。保留复现命令和[模块级摘要](#a1-工作基线)。
- [x] **A2　约束新增反向依赖。** 在现有 `scripts/` 检查体系中加入规则，优先检查 Store 对 UI 和协议适配层对应用状态实现的依赖。已有例外逐条登记原因与移除任务。给检查器加入允许、拒绝和类型导入样例，再接入 [check.ps1](../scripts/check.ps1)。
- [x] **A3　建立兼容清单。** 按第 4 节核对生产调用者、测试、持久化数据及最低支持版本。先记录证据，拆除旧路径单独提交。

**阶段验收**　同一提交重复统计得到相同依赖结果。新增反向导入样例能被拦截，现有例外可追踪。基线失败与本次引入的回归可以区分。

`npm run imports:check` 先跑样例，再按 A1 范围检查源码。限制 `store` 到界面入口、`app`、`components`、`contextMenu`、`hooks`、`styles`、`windows` 及 `telegram` 到 `store` 的直接运行时依赖。按当前相对路径与 `/src/` 路径解析，覆盖再导出和动态加载，纯类型引用放行。两个受限目录中的计算路径须先明确目标。若引入路径别名，需同步更新检查器。此门禁不分析间接依赖。

A2 登记的 7 条例外已在 B3 全部移除，包括发送者名称 1 条、原生附件暂存与账号查询 2 条、本地已读与回执策略 4 条。[检查器](../scripts/verify-import-boundaries.mjs)已移除例外机制，[回归样例](../scripts/verify-import-boundaries.test.mjs)逐一验证原文件重新引入相同依赖会失败。

### B · 缩小控制器接口与共享依赖（P0，依赖 A1）

- [x] **B1　搜索试点。** [搜索控制器](../src/store/telegramStore.search.ts)仅依赖 `searchChatMessages` 和 `searchGlobal`，可读授权状态，只写全局搜索、会话消息搜索和侧栏查询。会话搜索首屏成功时由[主 Store](../src/store/telegramStore.ts)在同一次更新中提交结果并清除 `operationError`，分页和取消不清除该错误。
- [x] **B2　推广到独立业务。** 按实际调用收窄读写与传输能力，沿用现有控制器和两套适配器。先保留聚合接口作为装配入口。
  - [x] [资料控制器](../src/store/telegramStore.profile.ts)使用 7 个传输方法，读取和更新账号资料与目标资料。联系人列表、加载状态和错误只需写入。
  - [x] [论坛控制器](../src/store/telegramStore.forum.ts)使用 8 个话题方法。聊天集合只读，话题列表、加载状态和草稿可读写，操作错误只写。主 Store 继续通过回调协调未读数和草稿修订。
  - [x] [表情控制器](../src/store/telegramStore.emoji.ts)使用 7 个目录、贴纸和资源方法，只读授权与账号，写入表情修订、导出状态和操作错误。
  - [x] [设备会话控制器](../src/store/telegramStore.session.ts)使用 5 个设备与隐私方法，无需读取 Store，只能写入或清除操作错误。
  - [x] [发件箱控制器](../src/store/telegramStore.outboxController.ts)使用 4 个发送方法。读取账号、授权、连接、消息和队列，草稿仅查询键是否存在。写入范围限于队列、消息投影、缓存健康状态和操作错误。附件存储可单独注入读取和移除方法。
- [x] **B3　消除反向依赖。** 已移除 A2 登记的全部例外。
  - [x] [发送者名称](../src/telegram/messageSender.ts)供会话、回复预览、通知和本地保留消息转发共用。已知姓名优先于本人的本地化称呼，频道发送者按聊天身份解析。
  - [x] [原生附件暂存](../src/media/nativeBlobs.ts)供附件发件箱、媒体服务和请求代理共用。同一文件的暂存结果按账号隔离，批次上限仍为 512 MiB，包含缩略图。保留原生命令、旧批次认领和存储格式。
  - [x] [Store](../src/store/localReadDependencies.ts)为[本地已读状态](../src/telegram/localReadState.ts)和[传输包装器](../src/telegram/localReadTransport.ts)提供专用元数据读写、刷盘和偏好订阅。[回执策略](../src/telegram/readReceiptPolicy.ts)在发送前用同一函数读取最新偏好。连接被替换、失败或断开时退订，设置窗口不订阅。账号切换前等待写入，启动补清理前先校验已有记录。
- [x] **B4　减少测试对内部字段的依赖。** 本轮覆盖已读请求、回执与计数分页。用请求代理和 Tauri 模拟事件驱动公开接口，新旧断言并跑通过后移除对应的私有字段访问。
  - [x] [已读桥接测试](../src/telegram/localReadBridge.test.ts)通过构造函数注入现有请求代理，在模拟 IPC 层控制响应。通过公开方法准备群组和提及上下文，验证普通已读、提及、回应、讨论线程以及等待聊天资料时开启回执拦截的行为。
  - [x] [回执与分页测试](../src/telegram/localReadHistory.test.ts)经 `connect` 和 [TdUpdateStream](../src/telegram/tdUpdateStream.ts) 依序接收更新与响应。旧回执不能覆盖新消息、标题和未读数，下一次显式已读应指向新消息。按[本地已读模型](conversation-state-model.md)核对事件、原始消息查询和下一页请求，确认计数分页不发布消息、不写展示缓存、不移动普通聊天或话题游标。

**阶段验收**　搜索测试仅提供两个查询方法即可构造控制器。覆盖快速切换条件、迟到结果、取消和分页去重。每个迁移后的控制器均可独立测试，Mock 与 Tauri 保持相同的对外契约。

### C · 收敛 Store 与 Transport 的状态所有权（P0–P1，依赖 A、B1）

- [x] **C1　先划清生命周期。** 对照 [Store 账号切换](../src/store/telegramStore.ts) 和 [Transport 会话重置](../src/telegram/tauriTransport.ts)，列出每类请求、定时器、订阅和缓存的创建者、释放者、失效条件及重连保留策略。先覆盖账号切换失败、重连与旧请求迟到，再逐域下放清理职责。保留不同代际的独立语义。
  - **通过条件已满足。** 下列 17 项的清理职责已交接，[责任表](#c1-生命周期与释放责任)登记 32 条。断开前保存失败能恢复原工作区，一旦开始断开，即使关停失败也不复用旧连接。同账号同步恢复保留有效操作，替换连接释放订阅与等待，旧账号的迟到结果不能写入新工作区。
  - [x] 明确账号切换的失败边界，验证切换期间的状态发布、跨账号同聊天的历史迟到、重连与唤醒。
  - [x] 将原生更新流、桥接事件订阅和恢复监听交给[单次连接](../src/telegram/tauriSessionBridge.ts)释放，覆盖部分启动失败、连接替换、关闭等待和设置窗口。
  - [x] 群管理只复用当前页请求。清空账号时取消消息退场计时，释放过期检查持有的集合和文件夹重排引用。
  - [x] 私聊、普通群、超级群和频道的创建结果绑定发起时的工作区。覆盖旧结果迟到、同账号重连、本地已读投影和原生头像选择。
  - [x] Telegram 黑名单的读取、屏蔽、解除屏蔽与屏蔽后的刷新按账号失效。覆盖同账号乱序、原生详情查询和 Mock 快照隔离。
  - [x] 设备会话终止、终止后的刷新以及隐私规则读写按账号、连接和操作代际失效。覆盖切换成功与失败、同账号重连、设置页重开及同一隐私项读写交错。
  - [x] 消息置顶列表、置顶与取消置顶绑定发起时的账号、聊天和消息。覆盖权限检查期间切换、旧确认迟到、替换连接后的分页与回退、慢切换后补读及同账号网络恢复。
  - [x] 表情回应、回应者分页和投票绑定原账号及聊天。覆盖切换失败、并发确认与回滚、未确认回应写入快照的风险，以及投票确认和刷新之间替换连接。
  - [x] 原始消息读取和机器人按钮回调绑定原账号、聊天与消息。覆盖连接替换、切换失败、讨论区同 ID、剪贴板等待焦点、键盘卸载和链接解析期间取消。
  - [x] 编辑、单条及批量删除绑定发起时的工作区与目标聊天。区分在线消息、本地保留副本和发件箱条目，覆盖权限变化、切换失败、连接替换、共享媒体和取消上传。
  - [x] 消息重试绑定发起时的账号和聊天。普通消息只接受当前目标聊天内的失败消息，不再跨聊天按同一消息 ID 回退。发件箱重试独立于 TDLib `resendMessages`，发送中的条目不重复排队，队列持久化失败只回滚仍属于当前账号的更新，账号切换后的迟到确认和错误均被丢弃。
  - [x] 历史分页在聊天淘汰、账号清空和连接重建时收束首屏等待与聊天级重试。已失效的请求仍可自然返回，但不再阻塞调用方或占用新的历史作用域。
  - [x] 将本地已读计数的排队、并发和取消交给[计数队列](../src/telegram/localReadRecountQueue.ts)。覆盖连接替换、启动失败、切换账号、重连、唤醒、群组迁移和旧分页迟到。
  - [x] 将主 Store 的已读请求链、延迟已读和提醒确认交给[已读请求管理器](../src/store/telegramStore.readRequests.ts)。覆盖切换与退出失败、同账号恢复、群组迁移、提醒分页和新回应到达。原生整聊已读的每一步复核发起时的连接。
  - [x] 将[文件操作](../src/store/telegramStore.media.ts)绑定到工作区，原生消息服务负责释放文件查找、下载等待和播放租约。验证断开前失败、关停失败、同账号重连、迟到的注册和重复保存。
  - [x] 文本、附件和表情发送绑定发起时的工作区。核对离线文件的聊天归属、附件分组进度、预览释放及发件箱恢复条件。
  - [x] 机器人命令、内联查询和启动链接跟随工作区失效。按所选页的机器人与查询标识发送，旧请求不改当前草稿、错误或发送计数。覆盖退出失败后在同一账号重新启动机器人。

- [x] **C2　统一身份构造。** [历史窗口](../src/store/conversationHistory.ts)、[Store](../src/store/telegramStore.ts)、[会话](../src/components/Conversation.tsx)与[讨论区](../src/components/ChannelDiscussionPanel.tsx)共用[会话目标](../src/telegram/conversationTarget.ts)。频道与帖子决定草稿归属，关联讨论组与线程根决定发送目标。嵌套回复单独保留被回复消息的 ID，未解析出线程时禁止发送。
  - **通过条件已满足。** 旧键 `chatId`、`chatId:topic:topicId`、`channelId:discussion:postId` 读写往返不变。跨聊天同消息 ID、跨账号同聊天 ID 均不串用。两个话题或同讨论组的两篇帖子各自恢复草稿，回复发往关联讨论聊天和正确线程。快照版本和其他缓存键保持不变。
- [x] **C3　提取三类独立规则。** [列表排序与确认](../src/store/chatListOrder.ts)、[消息权限缓存](../src/store/messagePermissionCache.ts)和[快照写入调度](../src/store/snapshotScheduler.ts)各自管理在途状态和清理，可脱离根 Store 测试。根 Store 保留动作入口、跨域编排和状态提交。
  - **通过条件已满足。** 列表预览不进入快照，旧请求不能结束新重排。聊天权限变化时，同步清除历史消息和共享媒体的旧权限。连续写入只合并同账号尚未开始的快照，本地保存和手动重建之间保持顺序。切号前等待原账号写回完成。沿用现有存储格式和迁移逻辑。
- [x] **C4　统一消息变更路径。** [主 Store](../src/store/telegramStore.ts) 根据[归并结果](../src/store/telegramStore.messages.ts)同步更新[文件引用](../src/store/messageFileIndex.ts)和[共享媒体](../src/store/sharedMediaIndex.ts)，将[历史窗口](../src/store/conversationHistory.ts)与消息一起提交后再通知消息订阅者。
  - **通过条件已满足。** 快照恢复和消息换号不再发布临时错位的历史窗口。淘汰释放文件引用，保留独立的共享媒体查询结果，允许重新补页。删除立即撤下服务端搜索命中，本地保留副本仍可接收文件更新。迟到分页与定位结果不能恢复已删除的成员。视口定位留给 D4。
- [x] **C5　隔离读取与发送副作用。** [待发消息](../src/store/telegramStore.pendingSends.ts)按聊天和 `sendingId` 在本次归并的消息列表中替换占位行，由[主 Store](../src/store/telegramStore.ts)统一提交。确认与入场动效解耦，沿用 C1 的工作区取消机制。
  - **通过条件已满足。** 重复投影本地已读状态不触发话题刷新，旧正文和清空回显都不覆盖新草稿。实时更新和请求响应无论谁先到，同一确认只替换一次，保留原渲染键。离线暂存失败不入队，部分附件已接受后遇到未知结果须人工核对，手动重试只发剩余组，不重复发送说明。

**阶段验收已通过。** C4 重放“快照恢复 → 实时更新 → 删除 → 旧历史返回”，旧页未恢复已删除的消息和文件引用，重连后保留阅读进度。C5 重放“发送 → 切换账号 → 旧确认返回”，切换前的快照写入原账号，切换后旧更新和请求完成均未改动新账号的消息、未读数和发件箱，也未追加快照写入。旧工作区的资源释放见下表。

#### C1 生命周期与释放责任

同账号网络恢复由 `connection.changed` 再次上线或 `sync.required` 触发。Store 的 `invalidateSyncState` 和原生传输的 `resetSyncState` 只更新同步范围。显式调用 `connect` 会建立新会话，即使账号 ID 相同，旧连接也应失效。

| 资源与创建者 | 切换或失效时谁负责释放 | 同账号网络恢复 |
| --- | --- | --- |
| Store 的账号登记、切换与初始化 | `selectAccountAndReconnect` 先推进账号代际，等待登记、草稿和快照。保存失败保留原连接。进入 `disconnect` 后包装器已退订，之后失败转离线并请求重载。选中成功后先清空旧工作区，再发布新身份。初始化结束前保持 `accountPending` | 保留账号、授权及工作区。单独的导航代际约束选中目标 |
| Store 的消息重试 | 发件箱条目只在当前账号代际中从失败重排为排队，发送中的条目拒绝再次排队。普通消息重试必须命中调用方指定聊天内的失败出站消息。持久化失败回滚当前仍拥有的队列更新，账号切换后不提交旧错误或确认 | 发件箱按原账号继续排空。TDLib 原生 `resendMessages` 不由离线发件箱重复触发 |
| Store 的私聊与群组、频道创建 | 切换或退出开始、清空工作区时释放两类等待标志。即使保存失败，也不恢复旧请求。迟到的成功和失败均返回 `undefined`，不改列表、选中目标或错误，不安排快照写入。已读包装器跳过旧连接的结果投影 | 保留请求。仅最新私聊结果可交给界面导航，群组和频道共用一个提交锁 |
| [黑名单控制器](../src/store/telegramStore.blockedSenders.ts)的列表、屏蔽和解除屏蔽 | 切换或退出开始、清空工作区时取消列表和各发送者操作的提交资格，释放加载标志。即使保存失败，旧操作也返回 `false`，不再发起刷新。设置页等授权就绪后再读取，解除屏蔽按钮按账号、类型和 ID 隔离 | 保留在途请求。仅最新列表可提交，查询期间确认解除屏蔽的对象从结果中剔除。按类型区分同 ID 的用户和频道 |
| Transport 的黑名单详情与缓存 | 更换连接后拒绝旧确认，在发起用户或聊天查询、写入用户缓存和交付名单前核对原连接。Mock 按账号隔离黑名单及内存快照，切换时恢复聊天标志，移除账号时清理 | 同步重置保留请求，不重发屏蔽操作。丢弃旧结果不撤销服务端已确认的更改 |
| Store 会话控制器与安全设置的设备会话、隐私规则 | 控制器捕获账号、账号代际和连接状态，只让当前作用域写入操作错误；同一设备或隐私项的后发操作淘汰旧回包。设置页按视图代际清空本地列表、等待状态和错误，迟到结果不得覆盖当前账号 | 同账号连接恢复后重新读取设备和隐私数据。账号切换、重开设置页或连接变化会废弃旧界面请求 |
| [会话菜单](../src/components/Conversation.tsx)与 Store 的消息置顶 | 切换、退出开始或清空工作区时，废弃列表和权限请求。即使切换失败，旧确认也不能修改消息、错误或安排快照。权限返回后复核原聊天和消息修订，确认后清除该消息的权限缓存及在途查询 | 保留请求。新账号授权就绪且初始化结束后再读取置顶列表，首屏之外的置顶消息不混入普通历史 |
| Transport 的置顶权限、分页与写入确认 | 更换连接后停止补查群权限、翻页和兼容回退，丢弃旧群资料与写入确认。Mock 在权限返回后复核会话，再修改共享样本并发布事件 | 同步重置不重发写入，保留置顶分页。当前连接的搜索不可用或结果为空且无已知置顶时，仍可查询最近一条 |
| Store 的[待确认回应](../src/store/telegramStore.pendingReactions.ts)、回应者分页和投票 | 只在目标聊天查找消息。切换或退出开始时撤下未确认回应并清理在途记录，保存失败也不恢复。过期名单返回空页，过期投票返回 `false`，旧结果不改错误或安排快照。定时保存、切换前保存和手动重建均排除未确认回应 | 保留请求。失败只撤销仍属于本次操作的回应，保留其他已确认选择、最新计数和消息内容。服务端替换回应列表后停止本地回滚 |
| [原生消息服务](../src/telegram/tauriMessageMediaService.ts)的回应与投票 | 交付回应确认或名单前核对连接。投票确认后、刷新消息返回后分别核对原连接，只有聊天及消息 ID 都匹配时才发布更新 | 同步重置保留请求，不重发回应和投票。撤票仍发送空选项列表 |
| Store 的原始消息查询与[开发者复制](../src/components/ConversationOverlays.tsx) | Store 用 `messageActionSignal` 表示消息操作的有效期。切换、退出开始或清空工作区时取消，保存失败也不恢复。原生补查写缓存前核对信号、连接和目标。菜单及 Ctrl+单击在等待焦点与回退复制时沿用原信号，取消后不再写入或报错 | 保留当前请求与信号。只查询所属聊天中的有效消息，补查不发布历史。已提交给系统的剪贴板写入无法撤销 |
| [机器人按钮](../src/components/InlineKeyboard.tsx)的回调、等待计时与链接 | 回调只认原聊天及消息。原生交付前核对连接。键盘把工作区信号与本次交互合并，卸载、更换按钮或开始下次交互后，旧结果不能清错、导航或提示 | 保留在途请求，不重发。1.5 秒计时只解除按钮等待，仍允许当前交互收到迟到回答 |
| Store 与[原生消息服务](../src/telegram/tauriMessageMediaService.ts)的编辑 | 主会话和讨论区都显式传目标聊天。只接受可编辑的在线消息，权限返回后复核目标修订。提及准备、Markdown 解析、提交和发布结果时检查工作区与连接，返回消息的聊天和消息 ID 必须都匹配 | 保留在途编辑，不重发。可清空媒体说明，保留说明位置和格式实体。取消等待不能撤回已提交的远端操作 |
| Store 与 Transport 的单条和批量删除 | 单条复用批量入口。检查整批权限后逐条重验修订。切换或退出开始后停止后续请求，失败也不恢复。原生确认和失败只修改原连接的删除记录。共享媒体可在历史窗口外核对，权限结果不插入时间线 | 保留请求，逐条提交已确认的删除，失败项保留。同步删除事件已开始退场时不重复发布 |
| 本地副本与[发件箱](../src/store/telegramStore.outboxController.ts) | 两类都只允许本地移除。保留副本立即移除。发件箱删除与取消排队上传共用持久化和附件清理，核对原条目、账号及工作区。保存失败只回滚仍由本次操作持有的队列 | 不向 TDLib 请求本地条目的权限或删除。已开始发送的队列项不再作为待发条目移除 |
| Transport 的创建步骤和[聊天头像选择](../src/telegram/tdRequestBroker.ts) | 连接替换后终止后续请求与缓存提交。请求代理在原生对话框仍打开时即可拒绝等待。[原生端](../src-tauri/src/telegram.rs)在发送锁内核对打开选择框时的客户端，拒绝已关闭、关闭中或被替换的客户端 | 同步重置允许原请求继续，不能重发创建请求。丢弃结果不撤销服务端已接受的操作 |
| [已读请求管理器](../src/store/telegramStore.readRequests.ts)的普通聊天、话题、讨论区和频道请求 | 切换或退出开始时停止接收新请求，取消延迟任务并结束等待。新账号在初始化前恢复接收，断开前保存失败则恢复原账号。文件夹批次只释放自己占用的等待标志。历史返回和延迟已读复查导航，收藏夹保留后台已读 | 普通聊天和话题分别按聊天串行。网络恢复保留在途回执，旧同步页不能触发新已读。原生 `markChatRead` 在查询聊天、提交已读和清除手动未读标志后分别检查连接 |
| Store 的提及、回复和回应提醒 | 群组迁移丢弃原聊天的在途确认和补查，迁移提醒候选、已确认记录及可见性记录。旧结果不能清除新请求的去重标记。整聊回应确认前核对未读数、消息 ID 和回应签名，保留新到的回应 | 保留可见消息的在途确认，提及与回应分别合并补查。服务器提及等待权威更新，屏蔽和可见回应共用同一聊天的确认请求 |
| [本地已读包装器](../src/telegram/localReadTransport.ts)的偏好订阅与原始聊天、话题数据 | 连接替换、启动失败、断开或成功选择账号时，`stopConnection` 退订、清空原始数据与已发布计数，并使在途读取失效。账号切换按目标身份加载本地记录。设置窗口不订阅、不计数 | 保留订阅、原始数据和本地阅读游标。群组迁移时移除旧聊天与话题，按目标聊天重新核对计数 |
| [本地已读计数队列](../src/telegram/localReadRecountQueue.ts)的定时器、等待和在途分页 | 普通更新合并同一聊天的请求。聊天迁移释放原聊天的名额，离线、同步重置和连接结束释放整批任务。取消信号结束页间等待。已发出的请求可以返回，不能继续翻页、提交部分结果或释放后继任务的名额 | 重新上线和唤醒经 `resetSyncState` 重置底层分页，再核对当前连接已收到且有本地记录的聊天。每轮最多并行两个聊天 |
| Transport 建立的 [更新流](../src/telegram/tdUpdateStream.ts)、桥接监听、前台恢复监视 | `resetSessionState` 释放原连接持有的资源。迟到注册立即退订。流自行关闭对应租约和轮询。仅主窗口安装恢复监视和发起原生关闭，下一次启动等待关闭结束 | 保留流、确认序号和监听，沿用状态防抖与恢复信号合并 |
| [请求代理](../src/telegram/tdRequestBroker.ts)的响应、超时及文件选择回调，Transport 的启动重试和连接防抖 | 回包或超时结束单项等待。桥接错误或会话重置拒绝待处理请求。Transport 清除重试与防抖计时器 | 保留会话请求。同步查询另查同步代际，发送结果未知时禁止自动重放 |
| Store 和 Transport 的列表、话题、历史分页与重试 | Store 清除同步重试、论坛定时器和控制器请求，[历史控制器](../src/store/conversationHistory.ts)清空阅读范围。传输重置同步游标及在途页，会话重置另清列表计数、原始消息与删除记录 | 废弃旧页，保留已展示消息、阅读窗口与列表加载规模。刷新头页，向旧方向补页由阅读输入驱动 |
| Store 的搜索、资料、表情、管理页和权限缓存 | 各控制器 `reset` 清除请求和缓存。Store 使管理页修订失效，清理管理员标签与权限缓存。查询或管理页替换只淘汰对应请求 | 保留当前查询、资料和管理请求。表情目录失效并预热 |
| Store 的消息订阅、索引、相册、过期检查、输入和退场计时 | 调用方退订消息变化。Store 对保留的订阅者发布 `reset`，重建文件索引，清理共享媒体、相册与定时器 | 保留消息、引用和订阅，按已提交变化更新 |
| Store 的草稿、发件箱、待发投影及延迟写入 | 草稿控制器清除同步链和回显定时器。发件箱重置排空代际与退避计时。[快照调度器](../src/store/snapshotScheduler.ts)在切号前写回原账号，清空工作区时取消快照与本地保存计时，废弃旧空闲回调 | 恢复待同步草稿与队列，保留重试期限 |
| [媒体恢复器](../src/store/mediaFileRestorer.ts)、[文件操作](../src/store/telegramStore.media.ts)和[可见文件预取](../src/hooks/useVisibleFile.ts) | 切换或退出时废弃查找及补读，停止新操作。断开前失败按原工作区的已访问聊天和归档重新发现缺失引用。开始断开时清理文件更新，关停失败等待重载。旧打开请求不得触发新账号的恢复，旧预取不得取消新账号的同号文件 | 保留在途查找和已完成的部分绑定，重新查找失败引用。预取退避只在同一工作区和文件内复用 |
| [原生消息服务](../src/telegram/tauriMessageMediaService.ts)、传输水合队列和[下载队列](../src/telegram/fileDownloadQueue.ts) | 连接重置清除文件缓存、水合重试、消息引用和远端查找，聊天焦点由 `ChatViewSession` 重置。显式下载直到原生复制结束才释放等待。重复完成只保存一次，取消或重置不撤回已交给系统的复制。迟到结果不覆盖同号重试 | 同步重置保留下载和保存等待。下载队列暂停停滞计时，恢复后按原优先级继续。播放结束只解除播放期间的预取限制，用户主动取消仍有效 |
| [查看器](../src/media/mediaViewerWindowBridge.ts)、[音频宿主](../src/components/AudioPlaybackHost.tsx)和[视频控制器](../src/media/videoPlayback.ts) | 工作区失效时主窗同步关闭查看器和音频，清除曲目与续播位置。按注册时的文件号、会话和租约上报与释放。只要提供了来源，就不能在解析失败时退回无归属操作。迟到的注册自行释放 | 保留当前播放和用户下载，视频离线等待不消耗重试次数。Range 与完整下载继续由原生按文件协调 |
| [发件箱](../src/store/telegramStore.outboxController.ts)、待发投影和附件预览 | 发送绑定原账号、聊天和工作区信号。切换或退出后停止准备下一组，已提交但结果未知的条目留待核对。提交预览由原编辑器的发送任务释放 | 保留已接受的附件及已消耗的说明，只自动恢复确定可重试的条目 |
| [编辑器](../src/components/ConversationComposer.tsx)和[传输层](../src/telegram/tauriTransport.ts)的机器人查询 | 编辑器清理防抖计时，换查询时废弃旧页和游标。工作区取消时结束群机器人发现等待，禁止继续补查或回填用户缓存。模拟传输在会话更替时清空结果页 | 保留当前查询。选择结果时取该页的机器人和查询标识，加载下一页不改变前一页的发送参数 |
| [主窗](../src/app/App.tsx)的机器人启动链接与 Store 的机器人发送 | 工作区信号替换时释放启动等待和确认。即使退出失败且账号未变，旧请求也不能恢复确认、解除新请求的等待或改写发送统计 | 只为仍有效的成功发送记录原账号和聊天的发送量。迟到的发送结果不能清空新输入 |

### D · 调整界面与视口（P1）

- [x] **D1　减少入口中转。** [主窗](../src/app/App.tsx)保留工作区快捷键、会话切换准备和视口请求。由[消息通知](../src/notifications/useMessageNotifications.ts)、[通知路由](../src/notifications/useNotificationRouting.ts)、[主动下载](../src/hooks/useManagedDownloads.ts)、[侧栏搜索](../src/hooks/useSidebarSearch.ts)和[搜索导航](../src/hooks/useSearchNavigation.ts)直接读取所需状态。
  - **通过条件已满足。** [主窗重挂载](../tests/e2e/main-window.e2e.ts)后，搜索与通知各选中一次原聊天并定位目标消息。后退使未完成的搜索定位失效。主动下载只登记一次，重挂载不回写下载记录。`settingsOnly` 不安装主窗的消息订阅和通知点击监听。
- [x] **D2　共享消息操作。** [普通会话](../src/components/Conversation.tsx)与[频道讨论区](../src/components/ChannelDiscussionPanel.tsx)共用[消息菜单](../src/components/ConversationOverlays.tsx)、[多选工具栏](../src/components/MessageSelectionBar.tsx)、[转发流程](../src/hooks/useMessageForwarding.ts)和[操作权限](../src/utils/messageActionPermissions.ts)。两处保留各自的分页、草稿、导航和目标解析。
  - **通过条件已满足。** [同一组用例](../tests/e2e/message-multiselect.e2e.ts)在两处反向拖选后核对时间线顺序、复制内容和转发参数。频道原帖和评论同号时，转发和本地副本删除都使用评论所在群。复制附言不再改写多选内容，确认前撤权会关闭弹窗并保留选择。验证止于发送接口，转发中断仍单列。
- [x] **D3　按功能拆分 CSS。** [主题检查](../scripts/verify-theme-contract.mjs)和[动效检查](../scripts/verify-motion-contract.mjs)共用[样式扫描](../scripts/source-styles.mjs)，递归检查 `src` 下的 CSS。只有 `src/styles/themes.css` 可定义主题色板。[编辑器](../src/components/ConversationComposer.tsx)直接加载[命令、提及与内联查询样式](../src/components/composerSuggestions.css)，跨组件的弹出动效、头像和焦点规则留在全局。
  - **通过条件已满足。** 两类临时违规分别使对应命令失败，移除后均通过。35 条规则原样迁移，选择器优先级和组内顺序不变。开发环境中组件样式先于全局样式加载，生产构建中主窗样式在共享样式之后加载。两种环境下三个面板的计算样式、焦点、键盘选中与悬停高亮均与迁移前一致。常规视觉套件的既有差异见[独立待办](#独立待办)。
- [x] **D4　拆分滚动决策。** [滚动状态模型](../src/hooks/conversationScrollState.ts)决定进入位置和底部跟随，[阅读锚点](../src/utils/conversationReadingAnchor.ts)计算偏移补偿和稳定帧，[跳转历史](../src/hooks/conversationJumpHistory.ts)选择跳转方式和返回目标。[原协调器](../src/hooks/useConversationScroll.ts)保留 DOM 测量、请求失效检查和最终滚动执行权。
  - **通过条件已满足。** 三类决策均可脱离 DOM 重放。六个场景均通过几何断言。相册删除下方消息逐帧位移上限保持 1 px，生产构建的冷会话、空闲返回和连续 30 次热切换均通过[原性能预算](../tests/e2e/session-switch-performance.e2e.ts)。

**阶段验收已通过。** 连续上滚补页、异步媒体增高、底部新消息、删除、引用跳转返回及快速切换均已在同一环境验证，见[D4 视口与性能复核](#d4-视口与性能复核)。后续视口迁移遇到阅读位置漂移、重复定位或焦点丢失时暂停。

### E · 原生模块与交付验证（P2，验证工作从 A1 开始）

- [x] **E1　按变更需要整理 Rust。** [统一请求入口](../src-tauri/src/telegram/security.rs)保留白名单、通用检查与分派，[消息校验](../src-tauri/src/telegram/security/message.rs)区分普通目标、机器人回调和举报证据。普通目标要求非零聊天 ID 和正消息 ID，回调只要求两者非零。举报必须提供 `message_ids` 数组，可为空或包含最多 100 个正整数。[性能诊断](../src-tauri/src/telegram/performance.rs)负责事件和字段校验、分级及批量读写，[telegram.rs](../src-tauri/src/telegram.rs)保留命令入口和上传流程。
  - **通过条件已满足。** 同一组允许、拒绝样例在迁移前后结果一致。命令名、参数和返回值、允许范围、存储路径不变。更新流按序交付、整批确认，前端部分应用失败后停止消费，避免重复投递。Rust 格式、Clippy 与相关测试通过。
- [x] **E2　建立 Windows 长时间运行基线。** 固定设备、刷新率、数据集和构建。按相同步骤做两轮，每轮 60 分钟，每 10 分钟依序执行会话切换、最小化与唤醒、网络恢复、媒体播放和多窗口开关。
  - **通过条件已满足。** 两轮各 121 个定时样本、6 组场景全部通过核验。[逐轮记录](#e2-windows-长时间运行复核)包括切换耗时、积压、内存、文件租约、恢复结果及异常复现条件。复跑时缺数据或中途退出仍标为待验收。新增性能预算和调优另行决策。
- [ ] **E3　关联发布证据。** 按[版本与发布流程](release-versioning.md)选定一个 Windows 候选，关联版本、提交、制品哈希、变更记录、实际检查范围与跳过项。
  - **通过条件**　从候选制品可追溯到同一提交的构建、签名校验、原生冒烟、安装、升级、卸载及数据保留结果。必需检查缺失或失败时保持待验收。本地快速构建与浏览器记录单列。后续版本复用该流程，发布操作独立执行。

**阶段验收**　原生命令契约和存储路径保持兼容。可按制品追溯测试与升级结果。未执行的真实环境检查明确标注待验收。

### 独立待办

以下事项不阻塞当前编号，也不自动排入下一项。需要处理时单独安排，记录触发条件、影响和验收结果。没有复现的风险保留为待核查项。

| 事项 | 状态与范围 | 结束条件 |
| --- | --- | --- |
| 常规视觉快照 | `89903df` 上 390、768、1280 px 的正常和减弱动效共 6 项均与仓库快照不符，涉及音频卡片与消息布局。D3 前后 6 张实际截图逐像素一致 | 单独审查现有布局与快照差异，确认预期后复跑 `npm run test:e2e:visual`，保留原容差 |
| 复制与音频旧用例 | `89903df` 和 D3 均在 `composer.e2e.ts:399` 等待图片菜单的“复制”，在 `motion.e2e.ts:415` 等待消息内的 `.audio-spectrum` | 对照“复制图片”和“复制文本”分别验证剪贴板，改用当前播放器的持续动效验证切到后台暂停、返回恢复 |
| 转发中断 | 待核查。普通消息、本地保留副本和附加说明，覆盖准备期间及两个目标之间切号或退出失败 | 控制返回顺序，验证旧操作不再向下一目标发送、不改新工作区状态、已提交部分不重复发送。通过即结束，失败则按复现用例独立修复 |
| 消息文本拖选 | 已核清。C3 在 `ceb4220` 已能复现。D2 测得入场期间正文在取坐标到按下鼠标之间移动 291 px，原坐标落在图片上 | `62d237f` 复用虚拟消息定位，等待入场动效结束后再测量。保留真实鼠标拖选和点击列表、侧栏、输入框清除选区的断言，连续 3 次通过 |
| 论坛话题未读徽标 | 在 `86c31d5` 运行 `npm run test:e2e -- forum-topics.e2e.ts:140 --grep "390px .*refresh: false" --repeat-each=12`，12 次中有 1 次在第 188 行失败。延迟的已读请求返回后，群未读数已为 1，当前话题仍显示 3 | 固定新消息与已读返回的顺序，保留原断言，验证已读话题徽标消失、另一话题仍显示 1 |
| 管理员列表重复请求 | E2 每组在两个会话间往返 5 次，均记录 5 次 `getChatAdministrators/400`。[标签查询](../src/store/telegramStore.ts)只在成功后更新缓存时间，失败后再次进入可重新发起请求 | 用失败响应复现，核对适用的聊天类型、成员权限与重试频率，同时验证权限变化后能刷新标签 |

## 4. 兼容代码的退出条件

**A3 结论为全部保留。** [发布策略](../release-policy.json)规定最低兼容版本为 `0.5.0-rc.1`，当前缓存格式为 4，仅允许前向修复。下表对照 rc.1、rc.2 的版本提交 `d972ca1`、`a5014c0` 以及 `v0.5.0-rc.3` 至 `v0.5.0-rc.5` 标签。源码能确认各版本使用的接口和格式，实机升级仍待验收。

| 候选 | 生产调用与持久化边界 | 已有测试与退出条件 |
| --- | --- | --- |
| 普通聊天与论坛隐式游标 | rc.1/2 普通聊天、rc.3/4 普通聊天与论坛接口均无 `HistoryPageRequest` 参数。当前 [ConversationHistory](../src/store/conversationHistory.ts) 经[主 Store](../src/store/telegramStore.ts) 显式传入 `HistoryPageRequest`，本地已读代理透传。省略参数才使用 Tauri 普通聊天及论坛服务的 `historyCursors`、耗尽集合或 Mock 的 `historyOffsets`。这些是内存状态，快照另存 `historyContexts` | [历史窗口](../src/telegram/historyWindows.transport.test.ts)、[连接恢复](../src/telegram/tauriTransport.recovery.test.ts)和[话题服务](../src/telegram/tauriForumTopicService.test.ts)仍有省略参数的用例。先迁移这些调用及其他传输测试，在两套适配器复验刷新、双向翻页、请求去重、休眠淘汰和恢复，再收紧接口 |
| 独立视频窗口 | rc.3/4 调用原生命令打开根路径 `video-window.html`。当前 [Vite](../vite.config.ts) 和 [Rust](../src-tauri/src/video_window.rs) 指向 `windows/video-window.html`，[VideoWindow](../src/components/VideoWindow.tsx) 转接共享查看器。当前前端生产代码未直接调用旧窗口的打开和关闭命令。URL 携带窗口 ID，无独立视频数据迁移。[桥接](../src/media/videoWindowBridge.ts)仍服务于编辑器预览、播放器尺寸、讨论区请求与预览监听 | [路由与尺寸](../src/media/videoWindowBridge.test.ts)、[窗口分类](../src/utils/performanceMonitor.test.ts)只验证函数。需实测旧窗口跨升级存续、重载和关闭，特别核对根路径差异。确认无调用后再一并处理 HTML、Vite、Rust 注册和 [video-player-* 能力](../src-tauri/capabilities/video-window.json)，保留在用桥接 |
| 历史快照 | rc.1/2 写 v2，rc.3/4 写 v3，rc.5 写 v4。[缓存迁移](../src/store/telegramStore.cache.ts) 接受 v1–4，旧版普通消息、预览和话题列表重建，v1 发件箱置空。启动时独立读取的耐久草稿、附件草稿、发件箱优先，发送中断转为失败待核对 | [迁移](../src/store/telegramStore.modules.test.ts)、[生命周期](../src/store/storageLifecycle.test.ts)与[损坏恢复](../src/store/telegramStore.storageRecovery.test.ts)覆盖部分版本和异常。移除前需核对有效 v2 等历史样本、跨版本升级、中断重启和重复恢复，确认未发送内容完整且不会自动重发 |
| 旧附件批次 | rc.3/4 使用 IndexedDB v1 的无账号批次。当前[附件发件箱](../src/store/attachmentOutbox.ts)使用库 v2、批次格式 v1。启动时 `claimLegacy` 仅按附件草稿和发件箱引用认领无主批次。原生可用时读取同账号批次，核验文件指纹，原生缺失时先写入再删除对应 IndexedDB 项 | [附件测试](../src/store/attachmentOutbox.test.ts)覆盖账号隔离和指纹。仍须以旧库验证跨账号归属、写入失败、写后删前中断和重复认领。保留归属未知或仅有一份的未发送内容，数据迁移单独审查与提交 |

证据不足时保留旧路径并记录缺口。数据格式变更独立规划，不能夹带在目录整理、接口收窄或视口重构中。

以下命令可复跑 A3 的兼容性单测。

```powershell
npm test -- src/telegram/historyWindows.transport.test.ts src/telegram/tauriForumTopicService.test.ts src/telegram/tauriTransport.recovery.test.ts `
  src/store/conversationHistory.test.ts src/store/telegramStore.retention.test.ts src/media/videoWindowBridge.test.ts src/utils/performanceMonitor.test.ts `
  src/store/telegramStore.modules.test.ts src/store/storageLifecycle.test.ts src/store/telegramStore.storageRecovery.test.ts src/store/attachmentOutbox.test.ts
```

## 5. 验证与交接

下表提供复跑入口。已有测试未断言某项通过条件时，补充该场景的断言或实测记录。完整命令与诊断说明见[测试指南](testing.md)。浏览器套件沿用无头、静音、单 worker 配置。

| 改动 | 优先运行 | 重点观察 |
| --- | --- | --- |
| B1 搜索试点 | `npm test -- src/store/telegramStore.search.test.ts src/telegram/tauriSearchService.test.ts`，`npm run test:e2e -- search-pagination.e2e.ts search-profile.e2e.ts` | 旧查询不覆盖新结果，分页无重复 |
| B2 资料 | `npm test -- src/store/telegramStore.profile.test.ts src/telegram/profileTransport.test.ts`，`npm run test:e2e -- profile-refresh.e2e.ts search-profile.e2e.ts` | 成员分页与缓存一致，切换账号或关闭资料后旧结果不干扰当前视图 |
| B2 论坛 | `npm test -- src/store/telegramStore.forum.test.ts src/store/telegramStore.forumRead.test.ts src/store/forumUnreadState.test.ts src/telegram/tauriForumTopicService.test.ts`，`npm run test:e2e -- forum-topics.e2e.ts` | 末页探测、分页去重、权限、未读修正与话题草稿隔离 |
| B2 表情 | `npm test -- src/store/telegramStore.emoji.test.ts src/store/telegramStore.emoji.preparation.test.ts src/store/telegramStore.emojiSending.test.ts src/telegram/stickers.test.ts`，`npm run test:e2e -- stickers.e2e.ts sticker-ready.e2e.ts sticker-export.e2e.ts` | 目录分批返回、预览恢复、贴纸包刷新与导出 |
| B2 设备会话与发件箱 | `npm test -- src/store/telegramStore.session.test.ts src/store/telegramStore.outboxController.test.ts src/store/attachmentOutbox.test.ts`，`npm run test:e2e -- settings.e2e.ts:435 media-files.e2e.ts:5 media-files.e2e.ts:21 channel.e2e.ts:135` | 隐私规则与错误清除、离线重启、讨论区回复、附件重试和切换账号 |
| B3 发送者 | `npm test -- src/components/conversationMessages.test.ts src/components/replyPreview.test.ts src/store/telegramStore.retained.test.ts src/telegram/retainedMessages.test.ts`，`npm run test:e2e -- conversation-navigation.e2e.ts:120 message-actions.e2e.ts:91 composer-context.e2e.ts:237 retained-history.e2e.ts` | 缓存内外的回复身份、跨聊天同 ID、转发引用和用户提及 |
| B3 附件 | `npm test -- src/telegram/attachmentStaging.test.ts src/store/attachmentOutbox.test.ts src/telegram/tdRequestBroker.test.ts src/telegram/tauriTransport.test.ts src/media/outgoingAttachments.test.ts src/store/telegramStore.outboxController.test.ts`，`npm run test:e2e -- attachment-staging.e2e.ts media-files.e2e.ts:21 media-files.e2e.ts:54 media-files.e2e.ts:137 media-files.e2e.ts:204 media-files.e2e.ts:233 stickers.e2e.ts:105 stickers.e2e.ts:136 stickers.e2e.ts:165 sticker-export.e2e.ts:83` | 暂存复用、账号隔离、缩略图限额、离线重启、回复发送与贴纸点击 |
| B3 本地已读与 B4 回执请求 | `npm test -- src/telegram/localReadTransport.test.ts src/telegram/localReadBridge.test.ts src/telegram/localReadHistory.test.ts src/telegram/createTransport.test.ts src/telegram/tauriTransport.test.ts src/telegram/tdRequestBroker.test.ts src/store/telegramStore.forumRead.test.ts src/store/accountMetadata.test.ts src/store/preferencesStore.test.ts`，`npm run test:e2e -- local-read-state.e2e.ts accounts.e2e.ts` | 账号隔离、退订、持久化顺序、偏好切换、离线新增与话题计数收敛 |
| B4 回执与计数分页 | `npm test -- src/telegram/localReadHistory.test.ts src/telegram/localReadBridge.test.ts src/telegram/localReadTransport.test.ts src/telegram/tauriTransport.test.ts src/telegram/tdRequestBroker.test.ts src/telegram/tdUpdateStream.test.ts src/telegram/historyPager.test.ts src/telegram/historyWindows.transport.test.ts src/telegram/tauriForumTopicService.test.ts src/store/telegramStore.forumRead.test.ts`，`npm run test:e2e -- local-read-state.e2e.ts forum-topics.e2e.ts` | 消息到达与回执顺序、提及与回应、计数分页失效、缓存与游标隔离 |
| B 阶段控制器验收 | `npm test -- src/store/telegramStore.search.test.ts src/store/telegramStore.profile.test.ts src/store/telegramStore.forum.test.ts src/store/telegramStore.emoji.test.ts src/store/telegramStore.session.test.ts src/store/telegramStore.outboxController.test.ts` | 用有限的读写和传输接口独立构造六个控制器，复验搜索取消、迟到响应与分页去重 |
| C1 账号与连接 | `npm test -- src/store/telegramStore.recovery.test.ts src/store/telegramStore.test.ts src/store/conversationHistory.test.ts src/store/telegramStore.sendRecovery.test.ts src/telegram/tauriTransport.recovery.test.ts src/telegram/tauriTransport.test.ts src/telegram/tdUpdateStream.test.ts src/telegram/connectionRecoveryMonitor.test.ts src/telegram/tdRequestBroker.test.ts src/telegram/localReadTransport.test.ts src/telegram/localReadHistory.test.ts src/telegram/tauriTransport.session.test.ts`，`npm run test:e2e -- chat-management.e2e.ts:135 chat-management.e2e.ts:165` | 旧连接、请求和定时器失效，管理页只复用当前请求。普通群和超级群按各自权限验证 |
| C1 聊天创建 | `npm test -- src/store/telegramStore.recovery.test.ts src/store/telegramStore.test.ts src/telegram/localReadTransport.test.ts src/telegram/tauriTransport.session.test.ts src/telegram/tauriTransport.test.ts src/telegram/profileTransport.test.ts src/telegram/chatManagement.test.ts src/telegram/tdRequestBroker.test.ts`，`npm run test:e2e -- accounts.e2e.ts recovery.e2e.ts chat-management.e2e.ts:110 chat-list-actions.e2e.ts:227 chat-list-actions.e2e.ts:285 local-read-state.e2e.ts` | 旧结果不改变新请求的等待标志、聊天、选择或快照。重连保留有效请求。Rust 单测 `chat_photo_cannot_be_sent_to_a_closing_or_replaced_client` 检查原生发送归属 |
| C1 黑名单 | `npm test -- src/store/telegramStore.recovery.test.ts src/store/telegramStore.chatActions.test.ts src/telegram/mockTransport.contract.test.ts src/telegram/tauriTransport.session.test.ts src/telegram/tauriTransport.test.ts src/telegram/profileTransport.test.ts`，`npm run test:e2e -- accounts.e2e.ts recovery.e2e.ts settings.e2e.ts:171 settings.e2e.ts:28 chat-management.e2e.ts:476 chat-list-actions.e2e.ts:227` | 旧列表、写入确认与二次查询交错返回时，检查名单、等待标志、错误和返回值。验证旧用户资料不进入新连接缓存，设置页解除屏蔽只移除目标行 |
| C1 设备会话与隐私规则 | `npm test -- src/store/telegramStore.session.test.ts src/store/telegramStore.recovery.test.ts`，`npm run build`，`npx playwright test tests/e2e/settings.e2e.ts:435 --project=chromium` | 旧账号的设备列表、终止后的二次刷新、隐私规则读写和操作错误均按作用域失效。同一隐私项的后发写入淘汰旧读回包，设置页重开和同账号连接恢复重新读取 |
| C1 消息置顶 | `npm test -- telegramStore.test.ts telegramStore.recovery.test.ts tauriTransport.test.ts tauriTransport.session.test.ts usePinnedMessages.test.ts telegramStore.session.test.ts messagePermissions.test.ts channelDiscussion.test.ts mockTransport.contract.test.ts`，`npm run test:e2e -- accounts.e2e.ts recovery.e2e.ts message-actions.e2e.ts channel-discussion.e2e.ts` | 检查旧权限、确认、错误和列表迟到，验证同聊天同消息 ID 的隔离、通知参数、横幅跳转及新账号初始化慢于会话挂载时的补读 |
| C1 表情回应与投票 | `npm test -- telegramStore.test.ts telegramStore.recovery.test.ts tauriTransport.test.ts tauriTransport.session.test.ts channelDiscussion.test.ts mockTransport.contract.test.ts localReadTransport.test.ts localBlockedReactions.test.ts`，`npm run test:e2e -- accounts.e2e.ts recovery.e2e.ts message-actions.e2e.ts:244 message-actions.e2e.ts:452 channel-discussion.e2e.ts:451 channel.e2e.ts:268 media-albums.e2e.ts:6` | 交错返回回应、名单和投票结果，检查失败回滚、快照、原连接二次查询和事件发布。覆盖聊天、相册和讨论区的回应目标及投票、撤票 |
| C 账号、历史、发送 | `npm test`，`npm run test:e2e -- accounts.e2e.ts recovery.e2e.ts history-gap.e2e.ts history-retention.e2e.ts forum-topics.e2e.ts` | 对照第 2 节检查身份、顺序与持久化 |
| C1 原始消息与机器人按钮 | `npm test -- telegramStore.test.ts telegramStore.recovery.test.ts tauriTransport.test.ts tauriTransport.session.test.ts localReadHistory.test.ts channelDiscussion.test.ts clipboard.test.ts externalLinks.test.ts`，`npm run test:e2e -- accounts.e2e.ts recovery.e2e.ts settings.e2e.ts:598 chat-management.e2e.ts:365 chat-management.e2e.ts:431 channel-discussion.e2e.ts:451 message-lifecycle.e2e.ts` | 检查原生请求返回后更换连接、快照保存失败、同账号网络恢复、删除与同步订阅触发切换。验证两种复制入口、离开聊天、回调链接及同 ID 讨论区路由 |
| C1 消息编辑与删除 | `npm test -- telegramStore.test.ts telegramStore.recovery.test.ts telegramStore.sendRecovery.test.ts tauriTransport.test.ts tauriTransport.session.test.ts mockTransport.contract.test.ts channelDiscussion.test.ts messageActionPermissions.test.ts telegramStore.retained.test.ts telegramStore.integrity.test.ts tauriTransport.integrity.test.ts telegramStore.batchDelete.test.ts messagePermissions.test.ts tauriTransport.mentions.test.ts sharedMediaIndex.test.ts telegramStore.outboxController.test.ts`，`npm run test:e2e -- accounts.e2e.ts recovery.e2e.ts message-actions.e2e.ts:6 message-actions.e2e.ts:408 channel-discussion.e2e.ts:451 message-multiselect.e2e.ts composer-context.e2e.ts media-files.e2e.ts:204 search-profile.e2e.ts:361 message-removal.e2e.ts` | 检查切换、退出及失败、重连、错目标回包、批量权限变化和本地移除。55 项基线使用同一浏览器命令去掉最后两个文件参数 |
| C1 本地已读计数清理 | `npm test -- localReadTransport.test.ts localReadBridge.test.ts localReadHistory.test.ts telegramStore.forumRead.test.ts telegramStore.recovery.test.ts tauriTransport.session.test.ts localReadRecountQueue.test.ts`，`npm run test:e2e -- local-read-state.e2e.ts accounts.e2e.ts recovery.e2e.ts forum-topics.e2e.ts:346` | 核对旧连接数据、分页和定时器释放，重连后按原游标重新计数，群组迁移只查询目标聊天。验证论坛计数收敛、账号切换和唤醒 |
| C1 主 Store 已读与提醒 | `npm test -- telegramStore.test.ts telegramStore.forumRead.test.ts telegramStore.mentions.test.ts telegramStore.recovery.test.ts localReadTransport.test.ts localReadBridge.test.ts localReadHistory.test.ts forumUnreadState.test.ts channelDiscussion.test.ts`，`npm test -- tauriTransport.session.test.ts localReadHistory.test.ts localReadBridge.test.ts`，`npm run test:e2e -- local-read-state.e2e.ts accounts.e2e.ts recovery.e2e.ts forum-topics.e2e.ts:140 forum-topics.e2e.ts:346 message-actions.e2e.ts:784 message-actions.e2e.ts:862 message-actions.e2e.ts:900` | 检查旧请求迟到、话题切换、文件夹等待标志、群组迁移、提醒确认与新回应交错。模拟 IPC 在每个已读步骤返回后断开连接 |
| C1 媒体恢复、下载与播放 | `npm test -- telegramStore.cachedMedia.test.ts telegramStore.retained.test.ts telegramStore.recovery.test.ts mediaFileRestorer.test.ts mediaState.transport.test.ts tauriTransport.test.ts tauriTransport.session.test.ts tauriTransport.recovery.test.ts fileDownloadQueue.test.ts mediaStream.test.ts videoPlayback.test.ts audioPlayback.test.ts mediaPlayback.test.ts mediaViewerWindowBridge.test.ts downloadManager.test.ts`，`npm run test:e2e -- accounts.e2e.ts recovery.e2e.ts media-restoration.e2e.ts media-cache-restart.e2e.ts media-files.e2e.ts media-playback.e2e.ts media-windows.e2e.ts audio-message.e2e.ts media-prefetch.e2e.ts focus.e2e.ts:348 profile-refresh.e2e.ts` | 检查切换和退出失败后重新查找、关停失败阻止新请求、重连保留在途结果、旧音频与视频释放、同文件重复完成与取消后重试。浏览器基线去掉最后两个参数 |
| C1 文本、附件与表情发送 | `npm test -- telegramStore.sendRecovery.test.ts telegramStore.emojiSending.test.ts telegramStore.outboxController.test.ts telegramStore.recovery.test.ts telegramStore.test.ts telegramStore.retained.test.ts telegramStore.emoji.test.ts tauriTransport.sendRecovery.test.ts tauriTransport.test.ts tauriTransport.session.test.ts tauriTransport.mentions.test.ts attachmentStaging.test.ts tdRequestBroker.test.ts storageLifecycle.test.ts`，`npm run check`，`npm run test:e2e -- message-send.e2e.ts attachment-drafts.e2e.ts attachment-staging.e2e.ts attachment-drag-switch.e2e.ts` | 检查发送、附件分组确认、表情和离线发件箱是否绑定原账号与工作区。切换或退出时取消旧信号，已提交结果未知的条目保留人工核对状态，尚未提交的持久化写入可继续排空。附件暂存、手动保存和预览释放按同一会话核对 |
| C1 机器人命令、内联结果与启动链接 | `npm test -- telegramStore.test.ts telegramStore.recovery.test.ts telegramStore.sendRecovery.test.ts conversationActivity.test.ts tauriTransport.test.ts botStartLinks.test.ts mockTransport.contract.test.ts tauriTransport.sendRecovery.test.ts composerInsertion.test.ts tauriTransport.session.test.ts`，`npm run test:e2e -- chat-management.e2e.ts keyboard.e2e.ts attachment-staging.e2e.ts composer.e2e.ts:895`，`npm run check` | 验证群命令补查取消、换连接与同账号同步恢复、分页后选择首页、旧续页迟到、发送中输入新草稿、退出失败后再次启动及登录前识别不支持的链接 |
| C1 收尾 | `npm test -- src/store/telegramStore.recovery.test.ts src/store/telegramStore.sendRecovery.test.ts src/store/conversationHistory.test.ts src/store/mediaFileRestorer.test.ts src/telegram/localReadRecountQueue.test.ts src/telegram/tauriTransport.session.test.ts src/telegram/tauriTransport.recovery.test.ts src/telegram/tdUpdateStream.test.ts --silent` | 验证切号与退出失败、同步恢复、旧结果迟到、定时器与订阅释放。结合各分项记录核对责任表 |
| C2 目标与键 | `npm test -- src/store/conversationHistory.test.ts src/store/telegramStore.forum.test.ts src/store/telegramStore.drafts.test.ts src/store/channelDiscussion.test.ts src/store/telegramStore.modules.test.ts src/store/telegramStore.recovery.test.ts --silent` | 比较改造前后的旧键样本、草稿与回复归属，覆盖账号或聊天不同但 ID 相同的情形 |
| C2 发送与恢复 | `npm test -- src/store/telegramStore.test.ts src/store/telegramStore.pendingSends.test.ts src/store/telegramStore.outboxController.test.ts src/telegram/attachmentStaging.test.ts src/telegram/localReadBridge.test.ts src/telegram/mockTransport.contract.test.ts --silent` | 核对待发、重试、附件和桥接请求里的聊天、讨论线程根和被回复消息，检查普通聊天草稿是否保留 |
| C2 浏览器回归 | `npm run test:e2e -- accounts.e2e.ts recovery.e2e.ts history-gap.e2e.ts history-retention.e2e.ts forum-topics.e2e.ts composer-context.e2e.ts channel-discussion.e2e.ts:299 channel-discussion.e2e.ts:451` | 覆盖切号与恢复、历史缺页与淘汰、话题草稿、回复上下文和关联讨论组 |
| C3 列表、权限与快照 | `npm test -- telegramStore.pinnedChats.test.ts telegramStore.folders.test.ts messagePermissions.test.ts telegramStore.storageRecovery.test.ts telegramStore.recovery.test.ts` | 控制确认顺序、权限修订和写盘时机，核对最终顺序、失效结果及实际写入账号 |
| C3 独立规则 | `npm test -- chatListOrder.test.ts messagePermissionCache.test.ts snapshotScheduler.test.ts` | 脱离根 Store 交换新旧请求返回顺序，检查共享媒体权限失效、写入合并、失败恢复与取消 |
| C3 浏览器回归 | `npm run test:e2e -- folder-reorder.e2e.ts sidebar-persistence.e2e.ts accounts.e2e.ts message-actions.e2e.ts` | 桌面与窄屏拖排、确认与回滚、侧栏恢复、切号和消息菜单 |
| C4 消息变更 | `npm test -- telegramStore.integrity.test.ts telegramStore.retention.test.ts telegramStore.retained.test.ts conversationHistory.test.ts sharedMediaIndex.test.ts messageFileState.test.ts` | 逐步重放恢复、更新、删除和旧页返回，比较每次提交后的状态与订阅记录 |
| C4 浏览器回归 | `npm run test:e2e -- history-retention.e2e.ts retained-history.e2e.ts history-gap.e2e.ts search-profile.e2e.ts:5 search-profile.e2e.ts:361` | 普通聊天和话题补页、分离阅读窗口、重连与归档、共享媒体淘汰及批删 |
| C5 读取与发送 | `npm test -- telegramStore.forumRead.test.ts localReadTransport.test.ts telegramStore.drafts.test.ts telegramStore.pendingSends.test.ts telegramStore.outboxController.test.ts telegramStore.sendRecovery.test.ts attachmentStaging.test.ts` | 统计远端刷新次数、实际提交次数，核对切号后旧确认、持久化与重试状态 |
| D1 主窗编排 | `npm test -- notificationRouting.test.ts downloadManager.test.ts telegramStore.search.test.ts tauriTransport.session.test.ts desktopNotifications.test.ts messageNotificationPolicy.test.ts accountMetadata.test.ts useConversationNavigation.test.ts`，`npm run test:e2e -- notification-window.e2e.ts media-files.e2e.ts search-profile.e2e.ts main-window.e2e.ts conversation-entry.e2e.ts:361 conversation-navigation.e2e.ts:66 conversation-navigation.e2e.ts:120 conversation-navigation.e2e.ts:284 channel-discussion.e2e.ts:299` | 比较重挂载前后的订阅、消息定位、下载登记与写入次数。检查设置窗隔离、迟到的搜索定位、通知先选中再加载，以及链接和讨论返回 |
| D2 消息操作 | `npm test -- messageClipboard.test.ts messageActionPermissions.test.ts messageSelection.test.ts messagePermissionCache.test.ts mediaAlbums.test.ts clipboard.test.ts`，`npm run test:e2e -- message-actions.e2e.ts message-multiselect.e2e.ts channel-discussion.e2e.ts focus.e2e.ts media-album-selection.e2e.ts` | 两处对照选择范围、复制文本、转发参数和拒绝条件，检查焦点、相册成员权限及菜单关闭后的取消 |
| D3 组件样式 | `npm run theme:check`，`npm run motion:check`，`npm run test:e2e:visual`，`npm run test:e2e -- composer.e2e.ts:1030 composer.e2e.ts:268 composer.e2e.ts:895 keyboard.e2e.ts:39 chat-management.e2e.ts:195 chat-management.e2e.ts:258 chat-management.e2e.ts:286` | 留存违规样例检查结果。按[面板用例](../tests/e2e/composer.e2e.ts#L1030)在 390 和 1280 px 下打开三个面板，待进场和加载提示结束后，对照命令与提及的键盘选中、内联查询的悬停截图 |
| D4 决策与删除 | `npm test -- conversationScrollState.test.ts conversationBottomState.test.ts conversationReadingAnchor.test.ts conversationJumpHistory.test.ts telegramStore.test.ts telegramStore.batchDelete.test.ts telegramStore.recovery.test.ts mediaAlbums.test.ts`，`node node_modules/playwright/cli.js test message-removal.e2e.ts --grep "smoothly drops upper messages .album" --repeat-each=3` | 重放定位、补偿和返回决策。连续与间隔 80 ms 删除各三次，核对每轮的 `album-frames.json`，下方消息每帧距初始位置不超过 1 px，上方回落不反弹 |
| D4 视口 | `npm run test:e2e -- history-reading-stability.e2e.ts history-scroll.e2e.ts conversation-navigation.e2e.ts message-removal.e2e.ts`，`npm run test:e2e -- conversation-entry.e2e.ts conversation-stability.e2e.ts:163 conversation-stability.e2e.ts:577 conversation-stability.e2e.ts:604` | 复核连续上滚、媒体增高、底部新消息、删除、引用跳转与返回。连续切换 24 次后核对最终会话、末条消息和连续 8 帧距底值 |
| D4 性能 | `npm run test:e2e:performance`，PowerShell 下 `$env:NOTGRAM_SWITCH_COLD_TEST='1'` 后运行 `npm run test:performance:switch` | 串行执行，保留生产构建的 `COLD_SWITCH_METRICS` 与 `SESSION_SWITCH_METRICS`。核实 8 个冷会话、空闲 60 秒返回和 30 次热切换全部执行 |
| E1 原生边界 | `cargo test --locked --offline --manifest-path src-tauri/Cargo.toml --lib -- telegram::security:: telegram::update_delivery:: telegram::runtime_log:: telegram::tests:: telegram::performance:: diagnostics::`，`npm test -- src/telegram/tdUpdateStream.test.ts src/telegram/tdRequestBroker.test.ts src/telegram/tdlibRequests.test.ts src/utils/performanceMonitor.test.ts src/utils/performanceMonitor.lifecycle.test.ts src/release/diagnostics.test.ts`，`npm run check` | 对照[命令注册](../src-tauri/src/lib.rs)、签名与允许范围。核对消息目标、举报条数、性能日志整批拒绝与清空、更新积压顺序及部分失败停流 |
| E1 隔离恢复补测 | `npm run verify:tdlib -- -RequirePinnedHashes`，`cargo test --locked --offline --manifest-path src-tauri/Cargo.toml --lib -- --ignored --exact telegram::tdlib_runtime::tests::native_recovery_requests_reach_tdlib` | 需要固定版本运行库及本机 API 配置。在隔离目录和回环代理下核对 TDLib 接收恢复请求，真实账号联网恢复另验 |
| E2 Windows 长时间运行 | 按[原生长测步骤](native-smoke.md#e2-windows-long-run)准备 Smoke，运行 `npm run verify:tdlib -- -RequirePinnedHashes`、`node --test scripts/verify-native-soak.test.mjs`、`npm run test:native-soak`。复核用 `npm run test:native-smoke -- -Mode VerifySoak -RunDirectory .native-smoke/<运行名>` | 同一进程连续两轮，排除预检。核对可执行文件和 DLL 哈希、采样完整性、场景顺序及原生连接日志。分轮报告异常 |
| E3 候选追溯 | [候选核对流程](release-versioning.md#windows-candidate-evidence)、[签名核验](../scripts/verify-windows-signatures.ps1)、[安装与升级验证](../scripts/test-release-lifecycle.ps1)及下列候选检查 | 按制品哈希关联实测记录。仅检查归档、同版覆盖或隔离测试包均不能证明正式候选跨版本升级通过 |
| 跨层或原生变更 | `npm run check`，按影响执行[原生冒烟](native-smoke.md)中的 Clean 与 Existing 场景 | `check` 仅检查 E2E 类型。真实 TDLib、WebView2、文件与窗口行为需原生证据 |
| 发布候选 | `npm run check:release`、`npm run test:e2e`，按发布流程补齐签名和生命周期验证 | 记录真实执行范围，不能用旧制品结果代替 |

**交接记录**　逐项记录基线或实现提交、验证命令所在行、结果和未验范围。历史记录中的下一步仅反映当时安排，当前任务以文首状态为准。按职责提交可单独验证的变更。大体积日志与测试产物放在仓库已有的忽略目录，记录中不写入账号标识、消息内容或凭据。

| 任务 | 验证基线或实现提交 | 已验证结果 | 未验证范围与下一步 |
| --- | --- | --- | --- |
| 初始架构审查 | `d4ff186` | 前端 2,003 项通过，Rust 194 项通过、1 项按配置忽略 | 未运行完整 E2E、真实账号及安装升级验收。下一步执行 A1 |
| A1 | `8d0c5eb` → `cc561fa`，测试修正 `d4a189b` | `npm run check` 通过，前端 2,003、Rust 194 项通过。B1 两组单测 16 项通过。按上表运行搜索 E2E，首次 25 通过、1 失败，单跑 `search-profile.e2e.ts:184` 复现。按 `f10e8e0` 修正资料提及前缀断言并校验链接后 26/26 通过。导入明细两次一致 | Rust 的 `native_recovery_requests_reach_tdlib` 需本地运行库和 API 配置，按原规则忽略。已有 Vite 大分块和 Windows 链接器输出警告。未跑全量 E2E、真实账号及升级验收 |
| A2 | `cc561fa` → `38a0a98` | `npm run check` 新增 6 项脚本测试通过，7 条例外匹配。隔离目录实测纯类型样例退出 0，两种反向导入均报文件和行号、退出 1。前端和 Rust 结果与 A1 一致 | B3 迁移对应调用时逐条撤销例外 |
| A3 | `38a0a98` | 核对最低兼容版本至 rc.5 的源码与生产调用。第 4 节 11 个测试文件、149 项通过 | 全部保留。原生窗口升级、历史数据中断与重复恢复待实机验证。下一步执行 B1 |
| B1 | `a518368` → `b3c3749` | 搜索两组单测 19 项、Mock E2E 26 项通过。包含主 Store 的三组单测共 164 项通过，覆盖条件切换、取消后迟到响应、跨聊天分页去重及首屏提交时机 | 测试只提供两个查询方法。主 Store 对外动作和两套适配器契约保持不变 |
| B2 资料 | `b3c3749` → `5e16ea8` | 资料两组单测 14 项通过。搜索与资料合计 33 项 Mock E2E 通过。8 个越界访问反例均被 TypeScript 拒绝。导入统计与 A1 一致。`npm run check` 通过，脚本 6 项、前端 2,010 项、Rust 194 项通过 | 原生恢复测试按 A1 配置忽略 1 项，仍有大分块及链接器提示。未跑全量 E2E、真实账号及升级验收。下一步处理论坛 |
| B2 论坛、表情、设备会话与发件箱 | `4045096` → `4951811`、`9baa8a1`、`3195e84`、`fe15884` | 上表对应的 11 个单测文件由 139 项增至 149 项，全数通过。Mock E2E 64 项通过。TypeScript 拒绝 17 个越界样例。导入统计与 A1 一致。`npm run check` 通过，脚本 6 项、前端 2,020 项、Rust 194 项通过 | 原生恢复测试按 A1 配置忽略 1 项，仍有大分块及链接器提示。未跑全量 E2E、真实账号及升级验收。下一步执行 B3 |
| B3 发送者与附件 | `bdd0187` → `87688d4`、`2cde4e0` | 例外从 7 条降至 4 条，重新注入已移除的 3 条导入均被拦截。按 A1 口径共 351 个文件，静态运行时 1,477、纯类型 335、动态 13。上表两组单测 91 和 200 项通过，Mock E2E 25 项通过。`npm run check` 通过，脚本 6 项、前端 2,028 项、Rust 194 项通过 | 原生恢复测试仍忽略 1 项，仍有大分块及链接器提示。附件的原生调用使用模拟桥接，未跑真实账号、升级及全量 E2E。下一步迁移本地已读与回执策略 |
| B3 本地已读与 B4 首批回执请求 | `5b4f75e` → `a1549e8`、`8657703`、`a14362f` | 7 处旧导入均被拦截。两次扫描一致，共 352 个文件，静态运行时 1,478、纯类型 336、动态 13。上表单测从 240 项增至 249 项，Mock E2E 前后均 11/11 通过。4 项请求测试与旧断言并跑通过后迁移，`tauriTransport.test.ts` 中 `as unknown as TestableTransport` 从 133 处降至 129 处。`npm run check` 通过，脚本 6 项、前端 2,037 项、Rust 194 项通过 | 原生恢复测试仍忽略 1 项，保留大分块和链接器提示。IPC 使用模拟响应，未跑真实账号、升级及全量 E2E。下一步继续 B4 |
| B4 回执与计数分页 | `3bf9f03` → `15ceba8` | 相关单测基线 267 项，新旧并跑 282 项，移除 10 个旧用例后 272 项通过。模拟旧回执覆盖、误发消息、缓存污染及两种游标误推进，5 种故障均触发新断言。六个控制器独立测试 85 项通过，Mock E2E 前后均 38/38 通过。`npm run check` 通过，脚本 6 项、前端 2,042 项、Rust 194 项通过 | `localReadHistory.test.ts` 已移除私有访问，`tauriTransport.test.ts` 中同口径转换从 129 处降至 121 处，剩余用例随对应业务迁移。未改生产代码。原生恢复测试仍忽略 1 项，保留大分块和链接器提示。未跑全量 E2E、真实账号及升级验收 |
| C1 账号切换、原生连接和群管理 | `ea17ef5` → `a0c5ffe`、`b39fdd3`、`4e06bab`，测试修正 `dafa4ae` | 相关单测从 11 个文件 433 项增至 12 个文件 457 项。C 组 Mock E2E 前后均 59 项通过，加入群管理后 61/61 通过。`npm run check` 通过，脚本 6 项、前端 2,066 项、Rust 194 项通过 | 原生恢复测试仍忽略 1 项，保留大分块和链接器提示。原生桥接使用模拟 IPC，未跑全量 E2E、真实账号、WebView2 及升级验收。下一步继续 C1 |
| C1 聊天创建 | `fb06871` → `b29307b`、`6af8b1f` | 复现旧请求清除新等待状态、已读时重新发布旧聊天及连接替换后继续创建的问题。上表 8 个文件 403 项通过，Mock E2E 前后均 32/32 通过。`npm run check` 通过，脚本 6 项、前端 2,087 项、Rust 195 项通过 | 原生恢复测试仍忽略 1 项，保留大分块和链接器提示。原生头像选择只验证模拟请求与 Rust 发送检查，未跑真实账号、系统选择框、WebView2、升级和全量 E2E。下一步继续 C1 黑名单 |
| C1 黑名单 | `77d68d6` → `4f17d2f`、`6c96bcd`、`f7cf5d2` | 复现旧查询覆盖错误、提前结束加载、跨连接查询与用户缓存污染，以及 Mock 共用名单和快照。上表 6 个文件从 231 项增至 253 项，全数通过。Mock E2E 前后均 26/26 通过，另跑 `settings.e2e.ts:435` 通过。`npm run check` 通过，脚本 6 项、前端 2,109 项、Rust 195 项通过 | 原生恢复测试仍忽略 1 项，保留大分块和链接器提示。原生桥接使用模拟 IPC，未跑真实账号、WebView2、升级和全量 E2E。下一步继续 C1 设备会话与隐私规则 |
| C1 设备会话与隐私规则 | `47bb234` | 控制器增加账号、连接和操作代际校验，安全设置在切换、重连、重开和终止刷新时拒绝迟到结果。`telegramStore.session.test.ts` 与 `telegramStore.recovery.test.ts` 共 56 项通过，`npm run build` 通过，`settings.e2e.ts:435` 通过 | 未跑全量 E2E、真实账号、WebView2、升级和原生冒烟验收。 |
| C1 消息置顶 | `47bb234` → `6ab6fef`、`6f64108`、`6141665`、`8c24c83`，测试修正 `a6781d2` | 上表 9 个文件 439 项通过。置顶分页改用公开接口，私有字段转换从 121 处降至 120 处。`npm run check` 通过，脚本 6 项、前端 2,138 项、Rust 195 项通过，原生恢复测试仍忽略 1 项。Mock E2E 基线 42/47，最终 44/48，3 项置顶用例均通过 | 4 项基线失败见下文。原生请求使用模拟 IPC，未跑全量 E2E、真实账号、WebView2 和升级验收。下一步核对表情回应与投票 |
| C1 表情回应与投票 | `1dc3d15` → `dead24d`、`a0573c3`、`8edc80f`，测试修正 `3334eec` | 上表 8 个文件由 453 项增至 472 项，全部通过。原生传输的 3 项测试迁至公开接口，私有字段转换由 120 处降至 117 处。Mock E2E 从 27/28 到 28/28，最终复跑全过。`npm run check` 通过，脚本 6 项、前端 2,157 项、Rust 195 项通过 | 原生恢复仍忽略 1 项，保留大分块和链接器提示。使用模拟 IPC，未跑全量 E2E、真实账号、WebView2 和升级验收。下一步核对原始消息读取与机器人按钮回调 |
| C1 原始消息与机器人按钮 | `f50f68d` → `ebe367d`、`74cb86e`、`f75e3ca`、`2c4403d` | 上表 9 个文件从 442 项增至 460 项，全数通过。Mock E2E 从 27/27 增至 32/32。`npm run check` 通过，脚本 6 项、前端 2,175 项、Rust 195 项通过 | 原生恢复仍忽略 1 项，保留大分块和链接器提示。使用模拟 IPC，未跑全量 E2E、真实账号、WebView2 和升级验收。下一步核对消息编辑与删除 |
| C1 消息编辑与删除 | `5b7eea1` → `344bf2b`、`f99ea95` | 16 个文件 591 项单测通过。两项传输测试迁至公开接口，私有字段转换由 117 处降至 115 处。`npm run check` 通过，脚本 6 项、前端 2,202 项、Rust 195 项通过。Mock E2E 基线与最终复跑均为 55/55，扩大回归首轮 67/70，失败项复跑 2/3 通过。 | 原生恢复仍忽略 1 项，保留大分块和链接器提示。原生桥接使用模拟 IPC，未跑全量 E2E、真实账号、WebView2 和升级验收。下一步继续 C1 消息重试 |
| C1 消息重试 | `6137c36` | 新增重试归属单测 4 项，覆盖跨聊天同 ID、发件箱保存失败回滚、发送中条目防重复排队，以及账号切换后 TDLib 重试迟到的成功和错误。`npm run check` 通过，脚本 6 项、前端 2,206 项、Rust 195 项通过。 | 未跑全量 E2E、真实账号、WebView2 和升级验收。 |
| C1 历史分页清理 | `158eaae` | `ConversationHistory` 在 `clear`、`discard` 和 `invalidate` 时收束未完成的空首屏等待，并按聊天清理同步重试。新增 2 项历史生命周期测试和 1 项重试队列测试。定向回归 52 项通过，相关 Store/Transport 回归 355 项通过，`npm run build` 通过。 | 未跑全量 E2E、真实账号、WebView2 和升级验收。下一步继续核对 C1 读取、媒体与发送清理交接 |
| C1 本地已读计数清理 | `b15165e` → `1b06c18` | 新增 12 项测试。定向单测由 237 项增至 249 项，全部通过。Mock E2E 改动前后均为 30/30。`npm run check` 通过，脚本 6 项、前端 2,221 项、Rust 195 项通过 | 原生恢复测试仍按配置忽略 1 项，保留大分块及链接器提示。未跑全量 E2E、真实账号、WebView2 和升级验收。下一步核对主 Store 的已读请求与提醒确认 |
| C1 主 Store 已读与提醒 | `1fffe21` → `03a0a23`、`d17c21e`，测试修正 `a0e6e58` | 新增 16 项 Store 和 3 项原生传输模拟测试。9 个文件从 368 项增至 384 项，桥接与会话组 85 项通过。Mock E2E 基线 36/37，修正后两轮均为 37/37。最终 `npm run check` 通过，脚本 6 项、前端 2,240 项、Rust 195 项通过 | 原生恢复仍按配置忽略 1 项，保留大分块与链接器提示。未跑全量 E2E、真实账号、WebView2 和升级验收。下一步核对 C1 媒体清理 |
| C1 媒体恢复、下载与播放 | `c0ca9de` → `5cf84f2`、`82d88d8`，测试修正 `3082a1b` | 15 个文件的定向测试从 429 项增至 449 项，全部通过。新增音频迟到注册与工作区清理用例。Mock E2E 基线 86/92，修正并扩大范围后 101/101。最终 `npm run check` 通过，脚本 6 项、前端 2,260 项、Rust 195 项通过 | 1 项原生恢复测试需要指定版本的 TDLib 与本机 API 配置，按配置忽略。保留大分块与链接器提示。未跑全量 E2E、真实账号、WebView2 和升级验收。下一步核对发送清理 |
| C1 文本、附件与表情发送 | `b801674` | 发送及发件箱定向测试从 595 项增至 632 项，全部通过。新增旧会话信号、附件暂存账号、原生上传客户端和待发队列生命周期测试。发送与附件浏览器套件 39/39 通过。npm run check 通过，脚本 6 项、前端 2,279 项、Rust 195 项通过 | 保留既有大分块、链接器提示和 1 项按配置忽略的原生恢复测试。宽范围浏览器清单包含与本轮无关的贴纸和恢复用例，曾受环境噪声影响，最终采用直接发送与附件套件作为验收。未跑真实账号、WebView2 和升级验收。 |
| C1 机器人命令、内联结果与启动链接 | `87d3464`、`d2e4d74`、`e0e7369` | 定向单测从 549 项增至 570 项，全部通过。传输测试对 `TestableTransport` 的强制转换从 115 处降至 110 处。定向浏览器回归 38/38 通过。`npm run check` 通过，脚本 6 项、前端 2,300 项、Rust 195 项通过 | 仍有大分块和 Windows 链接器提示，1 项原生恢复测试按配置忽略。未跑全量 E2E、真实账号、WebView2 或升级验收。转发中断已单列 |
| C1 收尾 | `a685aca` | 对照最初计划 `8d0c5eb` 核查 17 个子项和 32 条资源记录。复核 Store 切号、退出和同步恢复与 Transport 重置的差异。上表 C1 收尾 8 个文件 295 项通过，另跑 `npm test`，190 个文件 2,300 项通过。C1 已验收 | 本轮未重跑浏览器、Rust 或实机检查。相册删除位移待 D4 按原有 1 px 上限复核，快照调度归 C3，发送确认归 C5 |
| C2 目标与键基线 | `a685aca` | 上表 C2 的 6 个文件 234 项通过。确认普通聊天和话题键由 `historyScopeKey`、`topicKey` 和会话组件分别构造，讨论草稿以频道与帖子为键 | 仅完成改造前基线。下一步统一三类目标的构造与解析，按 C2 条件复验 |
| C2 目标与键、发送与恢复 | `86c31d5` → `0975328` | 上表 C2 目标与键从 234 项增至 248 项，发送与恢复 218 项，全部通过。覆盖话题迁移后的清空、同 ID 隔离、讨论草稿恢复、旧附件归属及嵌套回复重试。`npm run check` 通过，脚本 6 项、前端 2,319 项、Rust 196 项通过 | 保留大分块和 Windows 链接器提示，1 项原生恢复测试按配置忽略。未跑真实账号、WebView2 原生冒烟及安装升级 |
| C2 浏览器回归 | `86c31d5` → `0975328` | 上表 C2 浏览器回归改造前和最终复跑均为 75/75。中间一次为 74/75，390 px 话题未读徽标在基线也可复现，见[独立待办](#独立待办) | 使用 Mock 与无头 Chromium，未跑完整 E2E。下一项为 C3 |
| C3 列表、权限与快照 | `ceb4220` → `b370922`、`8c6ee74`、`7894e59` | 上表 C3 两组单测 8 个文件 182 项通过。Mock 浏览器回归 51/52，文件夹排序、侧栏持久化、切号和消息权限操作通过。文本拖选失败在基线连续复现，见[独立待办](#独立待办) | 未跑全量 E2E、真实账号、WebView2 和升级验收。下一项为 C4 |
| C4 消息变更 | `7e3d1bc` → `ebf2ee1` | 上表 C4 定向单测从 104 项增至 108 项，全部通过。Mock 浏览器回归 13/13。`npm run check` 通过，脚本 6 项、前端 2,338 项、Rust 196 项通过 | 原生恢复测试 1 项按配置忽略，保留构建分块与 Windows 链接器提示。未跑全量 E2E、真实账号、WebView2 及升级验收。下一项为 C5 |
| C5 读取与发送 | `e9b41c9` → `65fd4c9` | 上表 C5 定向单测 7 个文件从 148 项增至 154 项，全部通过。复用 C1 文本、附件与表情发送的 Mock 浏览器回归，39/39 通过。离线附件重启用例改为等待发件箱排空，保留单次上传和内容核对。`npm run check` 复跑通过，脚本 6 项、前端 2,344 项、Rust 196 项通过 | 原生恢复测试 1 项按配置忽略，保留构建分块与 Windows 链接器提示。未跑全量 E2E、真实账号、WebView2 及升级验收。阶段 C 已验收，下一项为 D1 |
| D1 主窗编排 | `0f77f84` → `7b39dd8`、`345e7d8` | 原定向单测 85/85、Mock 浏览器 36/36。新增用例在迁移前复现通知监听反复注册、重挂载回写下载记录，以及后退后旧搜索结果切走会话。上表扩大回归单测 120/120，Mock 浏览器复跑 45/45。`npm run check` 通过，脚本 6 项、前端 2,344 项、Rust 196 项通过 | 首轮扩大回归中通知定位用例在 `page.evaluate` 报 Promise 被回收，原用例单独连跑 3 次及整组复跑均通过。原生恢复测试 1 项按配置忽略，保留构建分块和 Windows 链接器提示。未跑全量 E2E、真实账号、WebView2 及升级验收。下一项为 D2 |
| D2 消息操作 | `dac054f` → `62d237f`、`8b609c3`、`870c2fa` | 原 4 个文件的 Mock 浏览器基线为 59/61。修正拖选定位，按实际解码的预览地址核对讨论区照片来源，相关 3 项各连跑 3 次通过。新增用例复现跨聊天同号误引、附言复制被拦截和撤权后仍显示确认框。最终定向单测 42/42，含相册和本地副本删除的浏览器回归 81/81。`npm run check` 复跑通过，脚本 6 项、前端 2,346 项、Rust 196 项通过 | 首次检查中 `localReadHistory.test.ts` 收藏夹用例等待更新确认超时，单跑原文件 15/15，未修改该用例。原生恢复测试 1 项按配置忽略，保留构建分块和 Windows 链接器提示。未跑全量 E2E、真实账号、WebView2 或升级验收。下一项为 D3 |
| D3 组件样式 | `89903df` → `886bf93`、`c9ff6ab` | 临时组件中分别植入旧主题选择器、未知色标和颜色字面量，或固定时长、宽度过渡和定位关键帧。两组均只有对应检查退出 1，移除后两项退出 0。上表定向回归 8/8。390 和 1280 px、浅色正常动效与深色减弱动效、开发与生产各 12 组，24 组面板截图均为 0 像素差异 | 常规视觉 0/6，扩大回归 48/50，均为基线已有失败。未更新快照。生产宽窗浅色内联查询的整窗图仅在面板外视频区域有 9 个像素单通道相差 1。`npm run check` 首轮 `localReadHistory.test.ts` 等待更新确认超时，原文件单跑 15/15，整套复跑通过，前端 2,346 项、Rust 196 项通过，1 项忽略。未跑全量 E2E、真实账号、WebView2 或升级验收 |
| D4 视口与性能 | `1db305f` → `211f4ad`、`c20eb41`、`f03d56d`、`76d636e`、`aad434a` | 上表定向单测 8 个文件 332 项通过。四个视口文件 62/62，补充回归 12/12，性能套件 8/8，生产切换 2/2。相册两种时序各连跑 3 次，752 个样本中下方消息最大位移 0 px。`npm run check` 通过，脚本 9 项、前端 2,355 项、Rust 196 项通过 | 需固定版 TDLib 及本机 API 配置的原生恢复测试仍忽略 1 项。保留构建分块和 Windows 链接器提示。未跑全量 E2E、真实账号、WebView2 或升级验收。下一项为 E1 |
| E1 原生边界 | `ecb43a1` → 测试 `2f1a2b9` → 校验 `a7b1b40`、诊断 `c633b9f` | Rust 定向基线 44 项，补测后在原实现及两次迁移后均为 48/48。前端定向 64/64，含 12,800 条更新按序消费、整批确认及部分失败停流。性能日志每批最多 50 条，任一项无效时整批拒绝，读取最近 240 条，清空不影响运行日志。153 项请求白名单、`telegram.rs` 的 18 个命令及注册、上传和日志路径与基线一致。两次 `npm run check` 均通过，脚本 9 项、前端 2,355 项，Rust 由 196 项增至 200 项 | 默认忽略的 1 项原生恢复测试经固定库哈希核验后单独通过。保留构建分块和 Windows 链接器提示。未跑全量 E2E、Clean 与 Existing 真实账号及 WebView2 冒烟、安装升级和长时间验证。下一项为 E2 |
| E2 Windows 长时间运行 | 启动修复 `8354141`，采集 `799df87` → `0974385` → 实测 `4bd9e16`，窗口分组复核 `fdef14a` | 见[E2 逐轮记录](#e2-windows-长时间运行复核)。两轮共 242 个定时样本、120 次切换，退出码 0，自动核验及独立复核均通过。核验脚本 4/4，启用 `native-soak` 的 Rust Telegram 测试 68 项通过、1 项忽略。最终 `npm run check` 通过，前端 2,355 项、Rust 201 项通过、1 项忽略 | 未跑全量 E2E、完整 Clean 与 Existing 清单、签名及安装升级。下一项为 E3 |
| E3 Windows 候选追溯 | 复核基线 `24fedd6`，候选 `97e3e19`，升级脚本修复 `b68dd8c` | [候选记录](#e3-windows-候选证据复核)关联 9 个附件、两份构建元数据与生命周期记录。便携启动探测、替换和数据保留有通过记录 | **待验收**。签名与检查未通过，缺原生冒烟及安装版生命周期实测。后续脚本修复不改变已发布制品的结论 |

#### E3 Windows 候选证据复核

2026-12-23 核对 [Windows x64 候选 v0.5.0-rc.5](https://github.com/Baneik/Notgram/releases/tag/v0.5.0-rc.5)（2026-09-18）。本地与远端附注标签均指向 `97e3e19d4b9795381d17e2d189966d7dbd2a8bae`，与[变更记录](https://github.com/Baneik/Notgram/blob/97e3e19d4b9795381d17e2d189966d7dbd2a8bae/CHANGELOG.md#L8)、安装包和便携包的构建元数据、生命周期记录一致。两份元数据均声明干净工作树和 `x86_64-pc-windows-msvc`。该提交早于本次重构。

| 制品或证据 | 实测 SHA-256 |
| --- | --- |
| [NSIS 安装包](https://github.com/Baneik/Notgram/releases/download/v0.5.0-rc.5/Notgram-0.5.0-rc.5-windows-x64-setup.exe) | `9eb3d6188f766c1a058a89664bd0ed17da3e932db9b0b7ebde625126f6cd92ee` |
| [安装包构建元数据](https://github.com/Baneik/Notgram/releases/download/v0.5.0-rc.5/Notgram-0.5.0-rc.5-windows-x64-installer-BUILD-METADATA.json) | `47a1e1c533aa8906dc347da66712f0a6c85e9c662830ff957f9204692ab1c136` |
| [便携 ZIP](https://github.com/Baneik/Notgram/releases/download/v0.5.0-rc.5/Notgram-0.5.0-rc.5-windows-x64-portable.zip) | `e2c5da58856a0020603328da2324b4988704551b1401fbeb1d11a39223d8baee` |
| ZIP 内 `BUILD-METADATA.json` | `f4b2059e0423d38e98ddc1b0515166b86e6e6f9ae2134fdcf659a44901cc0fc9` |
| ZIP 内 `Notgram.exe` | `24e948f6c7fda0e85d52fda9590875525310a89cac26e847019a0fc9698002a2` |
| [生命周期记录](https://github.com/Baneik/Notgram/releases/download/v0.5.0-rc.5/Notgram-0.5.0-rc.5-windows-x64-lifecycle.json) | `7655792e35bb2b4a71d49da25f9465d0be979f7e812ead034d8b284dbfbe734b` |

9 个附件与发布页摘要逐项一致。ZIP 和生命周期 JSON 的 `.sha256` 文件、记录中的安装包与 ZIP 哈希、ZIP 内 15 项载荷均匹配。安装清单列出 5 项，其中 4 项有独立附件。`LICENSE.txt` 未单独上传，清单摘要与 ZIP 内许可和该提交的 Git 原文一致。两包的依赖清单及发布策略分别相同。原始附件与复核日志仅放在本机忽略目录 `artifacts/e3-97e3e19/`。

| 检查 | 该候选的结果和证据边界 |
| --- | --- |
| 构建与检查 | 便携元数据记录 Tauri 构建通过、仓库检查失败。独立检出 `97e3e19`，`release-preflight.ps1 -RequireTag` 通过。`npm run check:release` 通过版本、策略、主题与动效后因英日各 5 个未用翻译键退出 1。另跑 `npm test`，1,332 通过、3 失败，均在 `tauriTransport.chatPositions.test.ts`。`VITE_TELEGRAM_TRANSPORT=tauri` 的 `npm run build` 与 `npm run test:e2e:types` 通过。发布说明记录 Rust 143 通过、1 忽略，本次未重跑 Rust 或重新打包 |
| 浏览器 | 发布说明记录 581 项，首次通过 555 项，重试另通过 2 项，仍失败 24 项。本次 `npm run test:e2e -- --list` 核对 54 个文件、581 项，未重跑浏览器。此项只反映 Mock 环境 |
| 签名 | `Get-AuthenticodeSignature` 实查 NSIS、便携主程序和 4 个 DLL 均为 `NotSigned`，无签名者和时间戳。便携运行库通过 `verify-tdlib.ps1 -RequirePinnedHashes`。本机未配置证书指纹，`-RequireSigning` 预检和签名核验脚本均在检查输入时停止。该版未推进签名更新渠道 |
| 原生冒烟 | 发布说明明确未做真实账号 WebView2 验收。未找到该提交通过 `Verify` 的 Clean 或 Existing 记录，两项均待验收 |
| 便携版 | 发布时的生命周期记录中 `startup`、`replacement`、`dataRetained` 均为 `passed`。覆盖启动探测、同包替换与哨兵文件保留。本次只复核记录，未启动下载的程序 |
| 安装版 | `mode=artifact-only`，`transition=same-version-replacement`，旧包哈希为空。安装启动、原位升级、卸载、数据保留、显式清理均为 `not-run`。本次未运行安装包，不能推断这些行为 |
| 本地构建 | 本机同版本号的快速便携包来自其他提交。E2 的 `4bd9e16` 是未签名长测专用构建，两类均不计入发布验收 |

**升级脚本复核**　旧脚本在升级前用候选版本校验已安装的旧程序，模拟 `rc.4` 返回自身版本时被拒。修复后按阶段核对版本，并区分同源码、仅覆盖打包版本的隔离样例。Windows PowerShell 运行 `Invoke-Pester -Script scripts/test-release-lifecycle.Tests.ps1 -EnableExit`，6 项模拟测试通过。未执行真实安装或账号操作。

#### E2 Windows 长时间运行复核

2026-12-23 在同一台 Windows 10.0.28000 x64 机器上运行，Ryzen 7 9850X3D、16 个逻辑处理器、约 31.3 GiB 内存、GTX 660、1920 × 1080。每次原生采集均为 120 Hz。使用干净提交 `4bd9e16` 的未签名 release 构建，TDLib `022d602`，可执行文件 SHA-256 为 `2c601b541d56f6bd8c17d2a1ddb3d609445afc6a412c595acad2642b22ac2a26`。本机运行名为 `e2-20261223T120627775Z-4bd9e16`，仅在忽略目录保留二进制、运行清单、原始日志及汇总。

隔离 Smoke 使用已登录测试账号，仅操作 `test` 分组的两个非论坛会话，预检锁定同一条视频及文件身份，实时更新继续到达。预检不计入结果。同一进程连续运行，第二轮沿用第一轮的缓存和资源状态。各轮从第 0 分钟开始每 10 分钟执行一组，每组往返 5 次。每 30 秒采样，含首尾，末次留 1 秒余量。两轮实测时长均为 3,601,002 ms。

| 轮次 | 样本 / 缺失 | 切换 P50 / P95（ms） | 更新积压峰值 / 结束（条） | 工作集（MiB） | 私有字节（MiB） | 主窗 JS 堆估计（MiB） | 活动播放租约 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 121 / 0 | 172.2 / 196.5 | 32 / 0 | 74.57 → 78.04 → 72.60 | 24.92 → 33.60 → 32.43 | 30.25 → 32.13 → 20.02 | 0 → 1 → 0 |
| 2 | 121 / 0 | 173.6 / 205.6 | 29 / 1 | 72.60 → 75.74 → 68.49 | 32.44 → 36.01 → 30.01 | 20.02 → 34.66 → 23.35 | 0 → 1 → 0 |

- **切换**　两轮各 60 条 `ui_conversation_switch.messagesVisibleDurationMs` 均与性能日志逐条相符，含过渡，按最近秩取分位数。主窗均未聚焦。按原生窗口状态，第一轮未最小化 30 次、最小化 30 次，P95 为 194.0、199.4 ms。第二轮分别为 20、40 次，P95 为 206.4、201.7 ms。WebView2 均报告文档可见，不能据此推断前台体感或与 D4 派发预算直接比较。
- **恢复**　每轮 6/6 组均观察到最小化后恢复、所选会话保留、TDLib 等待网络后重新就绪且恢复流程空闲、前端在线、视频推进至少 2 秒、查看器关闭后租约归零、设置窗显示后关闭。部分组开始时窗口已最小化。仅切换测试客户端的网络类型，未断开主机网卡或测试系统睡眠。
- **积压与内存**　积压峰值在发布时统计各订阅窗口排队和已交付待确认的更新总数。第二轮末次为 0 条排队、1 条待确认，退出前无后续样本可确认其归零，其余 241 个定时样本均为零。箭头依次为起点、观测峰值、终点。工作集及私有字节仅含原生进程，未计 WebView2 子进程。租约按活动播放所有者计。两轮数据不足以排除内存泄漏。
- **异常**　两轮各有 30 次 `getChatAdministrators/400`，见独立待办。`getRepliedMessage/404` 分别有 1、6 次，集中在各轮约第 35 分 33 秒和第 4 分 10 秒。两轮分别记录 16、23 次掉帧事件，第二轮另有 11 次视觉抖动、2 次长帧及 1 次 114 ms 长任务，复查时重点观察第二轮第 3 组切换附近。接收循环统计错误数均为 0，尚未确认请求失败与帧耗时的因果关系。
- **排除记录**　早期 `799df87` 在首轮约 7 分 30 秒的组间检查中断，旧记录无法定位具体条件。改为固定预检视频、区分数据集失败步骤后，从新目录重跑完整两轮。此前一次 `npm run check` 在 `localReadHistory.test.ts:44` 失败，未改断言，单文件连续 3 次及完整复跑均通过。

#### D4 视口与性能复核

`1db305f` 上四个文件一次通过 61/61，但相册单独跑 3 次有 1 次位移 11.80 px，距底仍为 0。两张照片的退场时间相差超过清理缓冲时，先清掉一张会让另一张短暂展开为单图。错开 80 ms 的回归还复现了上方消息反向移动。`211f4ad` 让同一相册内重叠退场的照片一起移出布局。消息仍立即从历史中移除，独立计时器保留兜底清理。开发性能基线 7/8，热切换时单帧读取列表高度 14 次，超过 12 次上限。`c20eb41` 复用本次尺寸通知的测量值，跳过无待显示日期时的检查，单项连续 5 次通过。

同一台 Windows 机器使用 Node 24.18.0、Playwright 1.62.1、无头静音 Chromium 和单 worker。下表为 Mock 生产构建实测，耗时单位为 ms。冷会话和空闲返回依次列出派发、输入、定位，热切换依次列出帧间隔、派发、输入、响应的 P95。

| 场景 | 基线 `1db305f` | D4 `aad434a` | 原预算 |
| --- | --- | --- | --- |
| 8 个冷会话各指标最大值 | 16.5 / 0.9 / 59.4 | 15.0 / 1.0 / 59.1 | 各小于 40 / 8 / 150 |
| 空闲 60 秒返回 | 12.3 / 0.8 / 61.3 | 12.5 / 0.8 / 68.0 | 各小于 40 / 8 / 150 |
| 30 次热切换 P95 | 8.4 / 8.7 / 0.5 / 11.4 | 8.4 / 7.7 / 0.5 / 10.5 | 各小于 22 / 16.7 / 8 / 40 |
| 热切换最长帧 / 长任务数 / 文本重测次数 | 8.5 / 0 / 0 | 8.5 / 0 / 0 | 最长帧小于 40，后两项均为 0 |

#### 早期阶段复核记录

C1 机器人回归基线中，论坛回应跳转单独运行 3 次均失败。模拟群的两条未读提及优先于回应，管理弹窗还会独立重读话题。`52d5322` 只调整测试数据，预载回应目标、隔离未读提及并让两处话题列表读取同一份数据。保留原断言，单独复跑 3 次均通过。

C1 媒体基线的 6 项失败中，5 项更新了用例。照片恢复核对实际显示的预览与恢复后的源文件，遮罩测试显式滚入和滚出视口。大图文档先检查打开预览没有触发手动保存，再点击下载并核对主窗与查看器进度。独立查看器按[无入场动画的约定](media-playback.md)检查原图就绪。语音已改用波形，760 px 窗口检查波形宽度和音乐音量控件边界，音乐音量条的 68 px 下限在 1366 px 窗口验证。剩余的相册说明用例在 Escape 关闭弹窗时遇到页面已关闭，未改该用例，单组与扩大回归均复跑通过。

C1 已读回归在基线复现了 `message-actions.e2e.ts:784` 的提醒跳转失败。原用例只向 Store 注入消息，Mock 缺少定位和确认所需的记录。`a0e6e58` 改由模拟传输发布实时消息和提及计数，保留最新目标高亮和提醒清除断言，单跑连续 3 次通过。完整检查中 `localReadHistory.test.ts:260` 的话题搜索用例有一次超时。该文件在 `1fffe21` 和当前实现各连续 3 次通过，完整检查复跑通过，未改超时或断言。

C1 编辑与删除扩大回归时，论坛阅读恢复和托盘积压回放分别遇到页面上下文销毁、无活动会话，单独复跑均通过。当时的相册删除用例在工作分支和 `5b7eea1` 均出现下方消息短暂位移，基线连续 3 次复现约 12 px。D4 沿用 1 px 上限，见[D4 复核记录](#d4-视口与性能复核)。

C1 原始消息与按钮测试复现了旧连接回填缓存、离开聊天后打开链接、切换失败后复制旧内容及显示旧提示。与浏览器测试并行时，`localReadHistory.test.ts` 的 `viewMessages` 用例有一次未等到更新批次确认。该文件单独连续 4 次通过，后续定向及完整检查也通过，未调整等待时间或断言。

C1 回应测试在 `1dc3d15` 上因按钮和时间的中心差为 3.5 px 失败，后续操作未执行。`5b8cc52` 已调整按钮与表情尺寸，并将普通相册回应移至共享底栏。`3334eec` 按当前设计检查按钮高度、表情字号、时间底边间距和相册底栏位置，保留回应者菜单及取消回应操作。上表投票用例在基线位于第 462 行，修正后位于第 452 行。上轮的讨论区视频封面、文本选区和提醒跳转未纳入本轮定向验收。

C1 置顶横幅测试原先直接置顶首屏之外的消息，首次调用返回 `false`。`a6781d2` 先补页并断言两次置顶成功，保留跳转与视口断言。`8c24c83` 新增慢切换补读，单跑连续 3 次通过。键盘编辑在中间一轮失败，基线和当前实现单跑各 4 次通过，最终整组通过该项。仍失败的 4 项均在 `47bb234` 复现，分别是 `channel-discussion.e2e.ts:676` 的视频封面，以及 `message-actions.e2e.ts` 的回应布局（244）、文本选区（620）和提醒跳转（794）。行号以 `8c24c83` 为准。

C1 追加的两项群管理 E2E 在 `ea17ef5` 上也因旧对话框名称失败。`dafa4ae` 按现有管理导航和确认流程验证，超级群检查成员限制、默认权限和最近操作，普通群检查功能边界、邀请编辑与批量审批。

B3 本地已读验证时在 `5b4f75e` 复现了 3 项失败。`a1549e8` 修复了启动补清理误删其他账号记录、覆盖损坏数据，以及旧账号回执被拦截后在新账号执行本地已读的问题。沿用原有元数据键和存储格式。

B3 验证时在 `bdd0187` 复现了 4 项既有失败。`b6a8a0b` 改为在已打开的菜单选择转发，并通过上滚继续暂停的历史恢复。`2cde4e0` 按空附件栏的实际拖放状态验证首个文件。`63171ed` 修复了贴纸预览切换时按下目标被移除导致的点击丢失，保留回复目标断言。

**出现回归时**，停止继续迁移，保留复现用例，先用相同环境对照变更前的提交。未发布变更只回退受影响的独立改动，保护其他工作和用户数据。已发布版本遵循前向修复策略，使用更高版本交付修复，禁止降级覆盖数据或移动已发布标签。
