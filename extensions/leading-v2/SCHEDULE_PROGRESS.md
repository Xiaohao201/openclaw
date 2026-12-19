# 定时任务实时进度对接

本实现对接 2026 年 12 月 19 日《夙衡定时任务实时进度对接说明》，位于
Xiaohao201/openclaw 仓库的 leading-v2 插件，交付目标为 v1 和 v2 分支。
只改执行端；工作台 GET /api/workbench/schedule-progress、预计耗时、报告架、
未读和跨日展示由网站负责。本仓库不调用该只读接口。

## 部署前准备

数据库负责人审阅并在 schedule_tasks 所在业务库应用 `schedule-progress.schema.sql`。
服务不自动建表。执行账号需要新表 SELECT、INSERT、UPDATE 权限，网站只需读取
约定的公开列。两个附加内部字段 writer_id、closed 用于拒绝其他写入者和收尾后的更新；
closed 不表示入箱，网站仍必须匹配有效 history_messages 正文。
随原文提到的 schema.example.sql 和 events.example.json 未随本次 DOCX 提供，
本目录 SQL 是依据正文约定编写的评审稿，需要双方核对后采用。

沿用已有业务库连接及 LOBSTER_HISTORY_DATABASE 历史库选择。仅部署一个调度所有者，
不支持多个副本同时领取计划；原调度器的内存队列不提供分布式租约。
本次未执行生产 DDL、迁移或服务重启，也未连接真实测试账号进行外部投递。

默认开启上报；设置 LEADING_V2_SCHEDULE_PROGRESS=0 并重启服务可关闭快照上报。
既有定时执行、计费和报告写入继续工作。缺表或上报失败不会导致重跑任务。

## 代码与真实信号

| 位置                                                  | 职责                                                                          |
| ----------------------------------------------------- | ----------------------------------------------------------------------------- |
| src/schedule/scheduler.ts / tick、runOne              | 入队时分配 runId，保存原 nextRunAt 和 firedAt，传给执行器，排队取消及最终失败 |
| src/schedule/run-progress.ts / ScheduleProgress       | 每轮独立快照、单调版本、事件去重、只重试上报                                  |
| src/schedule/progress-store.ts / writeProgress        | 验证计划归属，原子更新完整快照，版本和写入者隔离，终态保护                    |
| src/schedule/agent-progress.ts / observeAgentProgress | 按确切模型 runId 过滤实际生命周期、工具和文本输出事件                         |
| src/schedule/actions/agent-prompt-action.ts           | 稳定幂等键派发、等待执行、生成正文、传递报告元数据                            |
| src/notify/transports/db-history.ts                   | 正文提交成功后再通知刷新                                                      |
| src/notify/mercure.ts / sendScheduleProgress          | 私有主题 lobster/user/uid，仅发送 type=schedule_progress                      |

公开阶段为 queued、started、tool、tool_done、writing、generated、failed、cancelled。
不凭工具名称、思考事件或时间推测 collecting、analyzing、exporting；缺少可信业务回执时
保留最后阶段。重复工具回执按工具调用编号去重，普通聊天和其他模型运行不会串入。
每一步仅包含 stage、at，不写模型文本、用户输入、工具参数、原始返回或错误堆栈。
不追加 due、fired、delivered。

排队心跳为 25 秒；智能体等待接口每个 30 秒窗口确认后续报。等待 RPC 失败或取消请求
发出后不继续假装确认执行。generated 后保留监控，交付结束停止续报。
模型执行期限仍从实际派发起算 30 分钟，排队时间不会压缩执行额度。
进度行先提交再推送；通知失败只重试同一快照。每 25 秒重试尚未成功的上报，
收尾后最多连续失败 4 次，最终保留警告日志，避免缺表时无限积累。

旧 crawl_refresh_create 路径会传递同一运行元数据到持久化待通知记录；成功查询远端
状态后才续报，最终失败或停止不生成报告回执。采集服务未提供细分步骤，因此不推测
具体取数阶段。进程重启后原进度快照仍可读取，待通知记录继续轮询并关联报告；
旧写入句柄不自动重建，不用新写入者覆盖旧进度。此时以实际最终报告恢复完成状态，
中间阶段可能保持待确认，需要后续远端执行权恢复协议才能续写。

## 验证与联调

本地使用模拟运行、数据库和推送测试，不代表已完成真实环境联调。
`pnpm test extensions/leading-v2` 覆盖成功、失败、取消、上报断线恢复、
版本保护、同计划多轮隔离、私有推送、空正文及入箱通知顺序。
`src/schedule/run-progress.test.ts` 中的 test-task/test-user 为脱敏合成样例，
成功时间线 queued → generated，失败时间线 queued → started → failed，
断线样例先拒绝写入，25 秒后恢复同一个 runId；这些不是生产采样记录。

正式联调使用两个测试账号和专用计划，关闭真实邮件及外部投递，分别采集成功、
失败、断线恢复的 taskId/runId/firedAt、数据库快照和最终报告，交由网站核验。
重点检查 90 秒无有效更新仅显示待确认、generated 不提前完成、其他账号/运行/空正文
不能完成当前轮次，以及跨午夜后报告箱与报告架的日期归属。
