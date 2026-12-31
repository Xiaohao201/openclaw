# RabbitMQ 多节点运行与迁移指南

集群默认关闭。单机和原队列保持原有行为。多个 OpenClaw Worker 各自在本地处理文件。业务后端直发分片，RabbitMQ 选择每个分片的活动消费者，MySQL 决定执行权和最新已提交版本。MinIO 保存会话快照、附件和业务成果。换节点后，Worker 按清单恢复文件，无需共享挂载。

**升级提醒**　此版本已移除内置 Relay。先暂停生产者，等原队列、分片、控制消息、回调及正在执行的任务全部处理完，停掉旧消费者。旧版已提交但未送达的完成事件要先核对。补建完成通知表，更新生产者和 Worker，移除 relay 字段。旧配置 relay 为 true 会被拒绝。尚未改造的上游可先保留单机部署。

## 1. 准备存储及数据库

默认在写连接的默认库查找 `openclaw_sessions` 和 `openclaw_completions`。如果集群表和历史表同在另一个库，将两台节点的 `cluster.useHistoryDatabase` 设为 `true`，并显式设置 `LOBSTER_HISTORY_DATABASE`。节点沿用写连接的主机和账号，在该库执行租约与完成通知操作。未配置历史库时拒绝启动。已有部署切换前先核对两张集群表的位置及数据，不能让新旧节点使用不同的会话表。

在这种部署中，`historyDb.database` 和 `writerDb.database` 保持业务库，业务查询仍使用原默认库。技能表在独立库时设置 `SKILLS_MYSQL_DATABASE`，沿用读连接的主机和账号。迁移进程的 `MYSQL_DATABASE` 必须填历史表和两张集群表所在的同一个库。单独设置 `LOBSTER_HISTORY_DATABASE` 不会切换迁移器的数据库。

- 使用 MySQL 8 的同一个可写主库。在选定的集群库分别执行 `migrations/cluster.sql` 和 `migrations/completions.sql`，已有会话表只需执行后者。历史表、会话表、通知表均使用 InnoDB。插件启动会检查这三张表，不会自动创建它们。跨库历史表必须位于同一实例，给写账号提供跨库的读写权限。建议历史表以 user_id、session_id、id 建联合索引。
- 在现有 MinIO 创建两个私有桶，例如 `openclaw-prod` 和 `openclaw-archive`。运行桶只授权 Worker 对 `openclaw/v1/*` 执行 GetObject、PutObject。归档桶仅授权离线管理员对 `openclaw/archive/v1/*` 执行相同操作。禁止匿名访问和自动过期，独立备份 MySQL 及对象数据。不要复用公开下载桶或管理员密钥。单机 MinIO 仍有单点故障风险。
- 每个租户部署使用独立 namespace、私有存储和队列权限。同一部署内 user_id 和历史记录 id 均须全局唯一。禁止让浏览器直接生产消息。仅允许认证后的业务后端写入历史记录、topic 和队列。相同 namespace 的所有聊天节点使用同一个 Mercure Hub。
- 每个会话在各节点的本地 Workspace 下使用 `.openclaw/cluster/<scope>/`。scope 由 namespace、用户、窗口派生。`uploads`、`runs` 和附件索引按清单恢复，当前轮次只写自己的 `runs/<historyId>/`。旧文件按只读管理。工具权限要限制在本次会话的目录内，勿向模型暴露 MinIO 密钥。路径检查无法取代操作系统权限或沙箱隔离。
- 所有节点使用相同版本的模板、Skills、模型配置和系统提示。不要共享 Gateway 状态目录、运行中的 JSONL、认证、会话索引和浏览器配置。USER.md、MEMORY.md 和本机偏好不会同步。
- 运行时单对象最多 100 MiB，常规附件下载上限 60 MiB。每窗口清单最多 512 个资料文件、512 MiB。仅同步已登记附件、附件索引和 runs 允许的成果。任意脚本、项目目录和中间状态不实时共享。完整迁移归档单独保留这些文件，按 8 MiB 分块。

## 2. 选择分片分配方式

### 自动分配（多台 Windows 电脑共用配置）

适合所有聊天 Worker 都能订阅全部分片的部署。各台电脑可使用同一份私有 `.env` 和 `cluster.json`。在 `openclaw.json` 的 `plugins.entries.rabbitmq-consumer.config` 下设置 `"cluster": { "$include": "./cluster.json" }`，也可以直接内嵌下方对象。已有用户只修改分片分配方式，保留自己的存储设置和会话路由。

```json
{
  "enabled": true,
  "autoBalance": true,
  "namespace": "prod",
  "shardCount": 4,
  "useHistoryDatabase": true,
  "storage": {
    "kind": "minio",
    "endpoint": "https://minio.example.internal:9000",
    "region": "us-east-1",
    "bucket": "example-private",
    "prefix": "oc-live"
  }
}
```

1. 所有节点连接同一 RabbitMQ、同一个 MySQL 写库及同一 MinIO 运行前缀。保留队列基础名、namespace、分片总数、历史库、密钥和其他插件设置。不要把配置文件、备份或密钥提交到 Git。
2. 先更新代码。等本机任务结束再停本机 Worker，在 `cluster.json` 中删除 `workerId` 和 `shards`，加入 `"autoBalance": true`。所有其他引用也移除后，`.env` 可删除 `OPENCLAW_WORKER_ID` 和 `OPENCLAW_PRIMARY_SHARDS`。自动模式忽略这两项。每次启动由主机名和随机后缀生成进程标识，同名电脑也可使用。每台电脑仍使用本地独立的状态目录。
3. 首次启动若缺少 `openclaw_workers`，自动模式会在会话表所在库尝试建表。没有 `CREATE` 权限时管理员可提前执行 [workers.sql](./migrations/workers.sql)。新表运行时只需 `SELECT`、`INSERT`、`UPDATE`，过期位置会复用。原有表的权限要求保持不变。
4. 启动这台 Worker，确认所有聊天和控制队列都有订阅，再依次升级其余节点。新旧模式混用期间分工可能不均。全部升级后，在日志中查找 `[CLUSTER] Auto balance`、`online` 和 `preferred`。它们表示期望分工，实际活动消费者以 RabbitMQ 的 active 标志为准。回退时逐台恢复原本配对的手动配置和环境变量，注册记录会自动失效，无需删除表或重新迁移。

每个 Worker 订阅全部聊天分片及各自的控制队列。全部聊天订阅就绪后，每 5 秒向写库登记一次，按队列基础名和 namespace 区分集群。正常退出立即注销，异常中断后记录按数据库时间 20 秒过期。RabbitMQ 检测到连接中断后可直接接管，重新分配偏好无须阻塞消息投递。注册表查询失败或名单过期时仅暂停主动交接，保留现有订阅。处理新消息仍需要会话数据库可用。

在线节点按标识排序，依次轮流分配分片。以四个分片为例，一台时全部由它处理，两台时各两个，三台时按 2、1、1 分配，四台时各一个。更多节点作为备用。自动模式支持 1 至 32 个分片。不要因增减节点修改分片总数，否则会改变已有会话的路由。仅在订阅数量与在线名单一致、该队列没有积压且本机在途任务结束后交接。持续繁忙的队列会延迟交接。相同会话始终发往同一分片，均衡的是分片数量，实际消息量和耗时可能不同。独立工作流服务队列保持原订阅规则。

### 手动分配（保留旧配置）

也支持同一个私有 MinIO 桶中的两个独立文件夹。在下面的 storage 中设置共享桶名和 `"prefix": "oc-live"`，迁移时将 OC_MINIO_BUCKET 和 OC_ARCHIVE_BUCKET 设为同一个桶，并分别设置 OC_MINIO_PREFIX=oc-live 和 OC_ARCHIVE_PREFIX=oc-backup。两台 Worker 只配置运行前缀，运行账号只授权 `oc-live/v1/*`，归档账号只授权 `oc-backup/v1/*`。不要授予整桶访问。已有数据的部署应保持原前缀，切换配置不会搬迁已有对象。未设置前缀的双桶示例沿用原有对象路径。

保留已有的 rabbitmq、historyDb、writerDb、mercure 配置。在插件的 `plugins.entries.rabbitmq-consumer.config` 下增加 cluster。节点 A 的示例如下。

```json
{
  "cluster": {
    "enabled": true,
    "namespace": "demo",
    "workerId": "worker-a",
    "shardCount": 2,
    "shards": [0, 1],
    "storage": {
      "kind": "minio",
      "endpoint": "https://minio.example.internal:9000",
      "region": "us-east-1",
      "bucket": "openclaw-prod"
    }
  }
}
```

节点 B 只需修改 workerId 为 worker-b，同样订阅 [0, 1]。所有节点使用唯一 workerId。每个分片都要有至少两个订阅者才能自动接管。单活消费者只保证一台节点接收该分片，并不保证两台节点平均分配工作。检查 RabbitMQ 控制台的 active 标志。prefetch 按分片生效，请按节点容量配置。根据最长任务和预取量设置 consumer_timeout。

Worker 使用环境变量 `OPENCLAW_CLUSTER_ACCESS_KEY_ID` 和 `OPENCLAW_CLUSTER_ACCESS_KEY_SECRET`，临时凭据还需 `OPENCLAW_CLUSTER_SESSION_TOKEN`。填入真实 S3 API 源地址及区域，不能填写 Console、桶路径或登录页。MinIO 使用路径寻址和条件写入，已存在的同名对象必须内容相同。默认要求 HTTPS。仅在隔离内网可显式设置 `allowInsecureHttp: true` 并使用私有 IPv4 HTTP。请评估明文暴露风险，生产优先 TLS。

每轮以 MySQL 的版本和快照摘要为准。MinIO 模式按摘要检查本地缓存，缺失时下载，冲突时拒绝覆盖。每节点最多缓存 1024 个快照路径，不自动清理磁盘文件。运维清理需避开正在执行的轮次。新部署请先按[批量迁移指南](./migrations/MINIO.md)演练。

### Windows 双机手动测试（保留四个分片）

1. 两台电脑使用同一版本的代码。在运行 OpenClaw 的 Windows 账户下，用资源管理器打开 `%USERPROFILE%\.openclaw`。通过安全渠道复制该目录中的 `.env` 和 `openclaw.json`。如果 `cluster` 使用 `"$include": "./cluster.json"`，请一并复制同目录的 `cluster.json`。不要把私有配置提交到 Git。
2. 在两台电脑的 `.env` 中都设置 `RABBITMQ_QUEUE=MessageProxy_test`。如果项目目录也有 `.env`，同步该值。检查 `openclaw.json` 中的 `plugins.entries.rabbitmq-consumer.config.rabbitmq.queue`，显式设置的值优先，也应为 `MessageProxy_test`。
3. 保留 `namespace: "prod"`、`shardCount: 4` 和 `shards: [0, 1, 2, 3]`。若 `workerId` 引用环境变量 `OPENCLAW_WORKER_ID`，在第二台电脑的 `.env` 里改成独立的值，例如 `test-worker-02`。若直接填写了 `workerId`，请修改该字段。检查本机的工作区及插件路径。
4. 重新启动两台测试 Worker。测试发送端使用下节的 `routeTurn`，基础名传 `MessageProxy_test`。每条消息只发送到计算出的一个分片，即 `MessageProxy_test.prod.0` 至 `MessageProxy_test.prod.3`，取消消息发送到对应的 `.control` 队列。检查每个分片都有两个订阅者，其中一个处于活动状态。

**双机分工与接管**。两台都订阅全部四个分片。在各自的私有环境配置中，A 设置 `OPENCLAW_PRIMARY_SHARDS=0,1`，B 设置 `OPENCLAW_PRIMARY_SHARDS=2,3`。两个列表应互补。每台只配置自己优先处理的分片。留空时沿用 RabbitMQ 的默认单活选择。这个选项仅供两台 Worker 配对使用，不要给第三台沿用相同分工。

一台掉线后，RabbitMQ 检测到连接失效便将其分片交给另一台。备用节点每 5 秒检查主队列。发现两个订阅者、没有积压且本机在途处理已完成时，备用节点取消并重新注册自己的聊天订阅，让主节点接回。持续有积压时会推迟交回。控制队列始终独立消费。观察主队列的 active 标志并用多个新窗口验证，同一个会话始终路由到同一分片，分片各半不保证请求量各半。切换前让旧任务完成，避免将跨机中断误解成可无损重放。

仅修改队列基础名会保留原来的会话映射。若仍连接原 MySQL 和 MinIO，测试消息可以修改原始数据。联调前请核对存储目标，并使用专用测试用户、会话及历史记录。

### 旧部署兼容

仍在使用 NAS 的部署可以保留 `{"kind":"nas","root":"/mnt/openclaw-demo"}`、共享挂载以及管理员预置的 `.openclaw-namespace`。不要混用 MinIO 和 NAS Worker。旧版 v2 清单依赖原挂载，无法直接改配置切换。旧版 v1 对象若在其他存储里，也不会自动复制。

旧版目录模式仍可将 storage 设为 `{"kind":"directory","root":"/mnt/oc-private"}`。它将业务文件保留在各节点本地，接管时从私有对象目录复制。旧版 OSS 模式同样仍可用。示例如下。

```json
{
  "kind": "oss",
  "region": "cn-beijing",
  "endpoint": "https://oss-cn-beijing.aliyuncs.com",
  "bucket": "example-private-cluster"
}
```

OSS 使用 S3 兼容接口、HTTPS 和虚拟主机寻址。先用私有测试 Bucket 验证授权。通过服务环境提供 OPENCLAW_CLUSTER_ACCESS_KEY_ID、OPENCLAW_CLUSTER_ACCESS_KEY_SECRET，临时凭据另需 OPENCLAW_CLUSTER_SESSION_TOKEN。只授权专用前缀 openclaw/v1/，避免使用面向用户下载的凭据。凭据到期前轮换并重启。NAS 模式无需 OSS 集群凭据，原有附件来源、文件分享和归档可继续独立使用 OSS。

## 3. 后端直发与故障处理

上游先提交历史行，再按同一会话 id 递增顺序发布。每条聊天和取消消息必须提供 id、user_id、session_id。用户 ID 使用 1–48 位小写 ASCII 字母、数字、下划线或短横线。会话 ID 大小写必须统一。禁止仅以大小写区分同一用户的窗口。分片不会重排上游乱序的历史记录。

Node.js 后端可复用本插件根目录的 `routing.ts`，它只依赖 Node 内置模块。以下示例使用已有的 ConfirmChannel，生产者还须监听 return、处理发布失败并在重试时保持同一历史 id。

```ts
import { routeTurn } from "./routing.js";

const routing = { namespace: "demo", shardCount: 2 };
const turn = { userId: "42", sessionId: "window-a", historyId: 101 };
const queue = routeTurn("MessageProxy", routing, turn);
const control = routeTurn("MessageProxy", routing, turn, "cancel");
// queue = MessageProxy.demo.1, control = MessageProxy.demo.1.control
const body = { id: 101, user_id: "42", session_id: "window-a", message: "继续分析" };
channel.sendToQueue(queue, Buffer.from(JSON.stringify(body)), {
  persistent: true,
  mandatory: true,
  contentType: "application/json",
});
await channel.waitForConfirms();
```

- 其他语言使用 `JSON.stringify([namespace, String(userId), sessionId.toLowerCase()])` 的紧凑 UTF-8 字节，计算 SHA-256，前 8 位十六进制按无符号整数对 shardCount 取模。预热消息没有 session_id 时使用 warmup 作为路由会话名。
- 分片队列名为 base.namespace.index，持久化并设置 x-single-active-consumer 为 true。取消队列名追加 .control，持久化即可。存在的队列需要与声明参数一致。切换分片数前排空聊天和控制队列。配置死信策略，身份缺失、目标分片错误等无效消息会被拒绝且不重新入队。没有死信策略的队列会丢弃这些消息。
- MySQL 租约为 60 秒，每 15 秒续约。过期持有者不能提交。节点断开时备用消费者接管，可能需要等待租约到期。已经派发但结果不明的操作不会自动重做，检查 history_messages.metadata 中的 clusterReviewRequired、rabbitRunId、clusterWorker、completionStatus 和 cancelRequested。Stop 无法撤销已发生的外部操作。
- 成功的对话回复、快照清单及待发 done 在同一事务中提交。文本流收尾后通知后台发送，Worker 提前退出时通知最迟在提交 120 秒后进入可重试状态。发送失败 60 秒后重新领取，成功后删除。持续故障会积压，请监控 openclaw_completions 的数量、attempts 及 next_attempt。完成通知允许重复，前端按 historyId 去重，并在收到 done 或重连后从数据库刷新结果。中间文本、错误和取消事件仍是即时推送，不保证重放。

## 4. 已有会话及版本升级

已使用集群目录模式的会话无需重新导入。相同 namespace、相同根目录下，NAS 模式在首次接管时读取 v1 快照及附件并写入独立业务目录，下一次成功领取执行权后即使用 v2 清单。v2 依赖同一 NAS 目录，旧版 Worker、directory 和 OSS 模式不能直接接管。不同存储之间不会自动搬运对象，已有 OSS 会话可继续使用原 OSS 配置。升级前备份数据库及对应的共享文件，停止旧版消费者，不能混用版本。

### 从原单机批量迁移到 MinIO

请使用[批量迁移工具](./migrations/MINIO.md)。工具支持只读盘点、迁移计划、全量归档、旧版会话核对、按窗口导入、重跑、校验和恢复。无法核实的窗口会出现在复核报告中。单机批量导入不转换已生效的 NAS v2 清单。

### 兼容单窗口导入

仅在需要沿用旧的单窗口工具时使用本节。先停止发布并等待任务结束，保留只读备份。`seed.ts` 只接受最后一次已完成并保存回答的冻结快照。旧版普通 JSONL 请使用上面的批量工具。

在原机器准备一份本地 JSON，cluster 为目标节点的完整配置。files 明确列出这个窗口需要保留的相对路径，别加入其他会话的文件。

```json
{
  "cluster": {
    "enabled": true,
    "namespace": "demo",
    "workerId": "seed",
    "shardCount": 2,
    "shards": [0],
    "storage": {
      "kind": "minio",
      "endpoint": "https://minio.example.internal:9000",
      "region": "us-east-1",
      "bucket": "openclaw-prod"
    }
  },
  "conversation": {
    "userId": "42",
    "sessionId": "window-a",
    "historyId": 101,
    "stateDir": "/srv/example/state",
    "workspace": "/srv/example/workspace-rabbitmq-42",
    "files": ["uploads/file1-sales.xlsx", "runs/101/report.docx"]
  }
}
```

从仓库根目录运行 `pnpm exec tsx extensions/rabbitmq-consumer/migrations/seed.ts migration.json`。通过 MYSQL_HOST、MYSQL_PORT、MYSQL_DATABASE、MYSQL_USER、MYSQL_PASSWORD 指定同时包含两张表的测试或目标写库。工具按默认会话布局读取 stateDir 下的 agents/rabbitmq-42/sessions/window-a/101.completed.jsonl。自定义会话路径和跨库历史表需要先单独适配。迁移工具始终建立 v1 清单，NAS Worker 会在首次接管时转换。每份 JSON 迁移一个窗口，已初始化或正在使用的会话不会被覆盖。切换后先用新节点验证原文件、上一轮细节和继续修改报告。

## 5. 可选的多服务协作（默认关闭）

普通多机聊天无需配置 workflow。协作模式要求可信业务后端在一个事务中预建父、子历史行，在父行 metadata 写入 clusterPlan，再只发布父消息。不要把用户提交的 metadata 原样写入该字段。所有协调节点都需配置相同的 allowed。下例可直接放在 cluster 内。

```json
{
  "workflow": {
    "allowed": ["news", "market", "review"],
    "services": [],
    "timeoutSeconds": 1800
  }
}
```

专用执行节点可用空的 shards、同一份 allowed 和自身负责的 services，例如 ["news","market"]。每类服务使用 base.namespace.jobs.service 持久队列，按服务配置运行环境和工具权限。每种服务的单活消费者仍可并发执行不同任务。任务类型应对应部署中真实存在的消费者。

父行 id 为 100 时的 metadata 示例：

```json
{
  "clusterPlan": [
    { "id": 101, "service": "news", "after": [] },
    { "id": 102, "service": "market", "after": [] },
    { "id": 103, "service": "review", "after": [101, 102] }
  ]
}
```

每个子行使用与父行相同的 user_id，session_id 依次为 wf-100-101、wf-100-102、wf-100-103。业务后端为每个子行填写独立的 message 和所需资料引用。子任务不会自动继承父会话、上传附件、登录态或用户选择的工具。前端应隐藏内部窗口和记录。每个子任务独立计费，先评估预算。

最多 12 个步骤，依赖只能指向前面已声明的步骤。101、102 可并行，103 收到两者的摘要和文件。最终由原父会话汇总。每步摘要最多 3000 字符，依赖文件复制到本轮 runs 目录的 inputs/子任务编号/ 下。子任务消息不直接推送到聊天界面。当前没有自动生成计划、自动扩容或任意嵌套委派。用户主动停止时会请求撤销其余未完成任务，协调节点失联时由重投恢复。不要将需要无条件重试的发送、付款等操作交给模型。

## 6. 灰度与回滚

1. 用独立测试库、队列和存储检查路由。确认两台 Worker 都订阅目标分片，只有一个活动消费者。
2. 上传小表格并生成报告，停掉活动节点，在备用节点继续修改。再测试重复投递、错误分片、两窗口并发、取消、存储中断和 Mercure 故障后补发。
3. 切换失败时暂停生产者并排空任务。若已写入 v2 清单，保留本版 NAS 读取能力，不能直接换回旧程序。回滚前核对新旧数据差异，用一致的数据库与存储备份恢复，并保留切换后的业务数据。不要直接删除共享对象或批量重投旧消息。
4. 集成测试仅使用本机回环地址、独立测试库 `cluster_test`、测试桶 `cluster-private` 和 `cluster-archive`。准备好固定测试账号后，设置 `OC_TEST_MYSQL_PORT`、`OC_TEST_RABBIT_PORT`、`OC_TEST_MINIO_PORT`，运行 `pnpm test extensions/rabbitmq-consumer`。禁止配置生产连接。
