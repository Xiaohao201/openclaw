# OpenClaw 双 Worker 与 MinIO 迁移操作手册

## Windows 图形版

可将 `OpenClaw-Migrate.exe` 单独复制到保存旧数据的 Windows x64 主机。内置运行时，无需命令行或项目源码。核对旧服务账号实际使用的状态目录、归档内容、MinIO 地址及前缀。请在可信隔离网络内使用。

1. **在线预迁移**。仅填归档账号和密钥，旧服务可继续运行。按需重复执行，跳过会话锁、已知被锁的记录及扫描期间变化的部分文件。写入按内容寻址的分块和独立浏览索引，不连接 MySQL，不生成恢复凭据。每次重新检查目标，无需本机缓存。已删除文件的旧分块可能保留在私有归档中，不自动清理。
2. **最终增量同步**。备份文件和数据库，暂停新请求并排空在途写入，停止新旧 Worker 写入，勾选停写确认。填写 MySQL 写库信息，执行同步。严格重扫全部来源，按最新历史创建计划，复用已有分块并上传差异及归档清单。此步不发布会话。可在未预传的情况下直接从这一步开始。若提示锁未释放，点“扫描本机”定位并核实，勿直接删锁。
3. **校验并完成迁移**。检查“可续聊”和“待复核”，填写运行账号和密钥，保持停写。工具先核对计划，并完整回读归档校验内容，再核对源和历史，逐窗口写入和验证运行数据，最后复查来源。预传主要减少归档上传量，完整扫描、回读及运行数据初始化仍耗时。逐窗口提交允许断点重试，整批不具备单事务回滚能力。失败时不要启动新 Worker，保持停写并根据提示重试。若重开程序，重新执行第 2 步。已切换并开始接收新消息后不要重放旧计划。

校验通过后通过“打开记录目录”保管计划和归档凭据。在“凭据与恢复”页可用凭据回读或恢复到新目录。只有第 3 步校验成功并核对待复核记录后才启动新 Worker。若只做离线备份，停止写入后先点“扫描本机”，再点“仅归档”。

图形版固定使用历史库 `agentscope_service`，采用显式的 `all-local` 归档范围，覆盖状态目录内的 `agents/*/sessions`、`sessions`、`workspace` 和 `workspace-*`。工作区内的隐藏文件也会归档。外部自定义路径须另行核对。完整归档请用本版或兼容版本恢复。仅将匹配历史表的 RabbitMQ 窗口及归属明确的文件发布给 Worker。下文的命令行操作使用原有 RabbitMQ 范围。

### 浏览和下载

在原机或另一台 Windows x64 电脑填归档账号和密钥，点“归档文件浏览器”。选择本机记录，或点“读取文件”导入 `online-*.txt` 浏览凭据或 `receipt-*.txt` 正式凭据。浏览器仅需归档前缀的 GetObject 权限，无需 MySQL 和运行密钥。旧版只有预传分块时，需在原机用新版重新预传一次，按仍存在的源文件生成索引。单凭旧分块无法可靠恢复原始路径。

可按文件名、路径、用户 ID 或会话 ID 检索。会话别名依赖有效的会话索引。支持预览聊天 JSONL、文本、图片、PDF 和 XLSX 第一张工作表的缓存值。下载前按分块及整文件校验，目录导出保留子目录和空目录。在线凭据指向单独的索引对象，只覆盖当轮稳定文件，不能用于整机恢复或发布会话。请备份需要保留的每个版本的凭据。

维护者构建时在 Windows x64 上安装 Windows 10/11 SDK，准备当前 Node.js 版本对应的官方 `LICENSE` 为输出目录中的 `NODE-LICENSE.txt`。将非机密的 `endpoint`、`bucket`、`namespace`、`runtime` 和 `archive` 五个字符串写入独立预设 JSON，最后两个字段为桶内前缀。运行 `node extensions/rabbitmq-consumer/migrations/windows/build.mjs <输出目录> <预设文件>`。只分发 EXE 和使用说明，构建目录包含本机编译路径。

适用于原单机 RabbitMQ 用户目录和现有 MySQL 历史库。新 Worker 使用各自的本地磁盘，按需从 MinIO 取回会话及业务文件。无需 NFS、SMB 或新的调度服务。命令以 PowerShell 7 为例，所有主机、桶名、账号均为示例。请先在隔离环境演练。

## 1. 确认范围

- 原始归档包含 `OC_STATE/agents/rabbitmq-*/sessions` 和 `OC_WORKSPACES/rabbitmq-*` 下的所有常规文件及空目录。包含旧版 JSONL、恢复记录、会话索引、工作区记忆、脚本、隐藏目录和可能存在的 Git 历史。归档桶可能包含敏感信息。只向受信任的离线管理员授权。
- 归档保留文件字节和相对目录，按 8 MiB 分块并验证 SHA-256。遇到符号链接、硬链接、设备、不可移植路径会停止。文件权限、时间戳、NTFS 附加数据流、Gateway 其他状态、浏览器、其他渠道和数据库不在归档内。另做独立文件系统和 MySQL 备份。
- 可续聊的窗口只激活已核实的最新会话和归属明确的成果。每条历史消息仍由原 MySQL 保存。不会把所有旧文件作为模型上下文，也不会把同一用户所有窗口的附件合并。工作区里的 Skills、模板、USER.md 和 MEMORY.md 仍需按部署策略配置，Worker 不从归档桶自动执行代码。
- 本工具使用默认会话路径、同库的 `history_messages` 和 `openclaw_sessions`。如使用自定义 session.store、其他代理目录、多台旧写入机或已有集群 NAS v2 清单，请先完成来源核对。本工具不把 v2 原地转换为 MinIO。禁止直接更改已运行的 v2 节点的存储类型。

## 2. 准备 MinIO 和数据库

当业务表、历史表和技能表分库时，迁移器的 `MYSQL_DATABASE` 仍须指向同时包含历史表和集群表的库。两台 Worker 的业务连接默认库可以保持不变。设置 `cluster.useHistoryDatabase: true`，指定 `LOBSTER_HISTORY_DATABASE` 为迁移库，使用 `SKILLS_MYSQL_DATABASE` 指定技能库。请先核对写库连接能访问目标库，读连接可读取技能和历史记录。

可使用同一私有桶内的两个顶层目录。若选用同桶部署，在第 4 节为 OC_MINIO_BUCKET 和 OC_ARCHIVE_BUCKET 填同一个桶名，额外设置 OC_MINIO_PREFIX 和 OC_ARCHIVE_PREFIX。两个前缀必须不同，各为一个 1 至 63 字符的目录名，使用小写字母、数字、下划线和连字符，以字母或数字开头，不带斜杠。两台 Worker 的 cluster.storage.prefix 都使用 OC_MINIO_PREFIX。运行账号仅授权 `<运行目录>/v1/*`，归档账号仅授权 `<归档目录>/v1/*`，两者均使用 GetObject 和 PutObject。检查桶策略、用户及组策略，防止其他业务或匿名访问这两个目录。下文默认双桶示例不需要设置前缀。

1. 从 MinIO 管理员处确认 S3 API 源地址、端口、TLS 证书和 region。浏览器的 9001 控制台及 /browser 路径不能用作 API。不要猜测 9000 一定可用。
2. 新建私有运行桶 `openclaw-prod` 和私有归档桶 `openclaw-archive`。关闭匿名访问，勿设置自动过期。前者仅需在 `openclaw/v1/*` 下 GetObject、PutObject。后者仅需在 `openclaw/archive/v1/*` 下同样的权限。请使用不同的受限密钥，Worker 永远只拿运行桶密钥。系统使用条件写入 If-None-Match，重复对象会回读对比。确认代理转发签名和条件请求头。单机 MinIO 仍有单点故障风险。
3. 备份 MySQL 8。在写库的默认数据库中执行随附 `cluster.sql` 和 `completions.sql`。它们用 CREATE TABLE IF NOT EXISTS 创建两张表。确认历史表和这两张表都是 InnoDB，历史 id 全局唯一，建议有 (user_id,session_id,id) 索引。迁移账号只需对历史表 SELECT，对会话表 SELECT、INSERT、UPDATE。不要给模型或浏览器开数据库权限。
4. 准备两台相同版本的 OpenClaw。使用本次修改后的完整仓库，包含未提交的新插件文件和锁文件。每台安装 Node.js 22.14+ 及仓库指定的 pnpm，在根目录运行 `pnpm install --frozen-lockfile` 和 `pnpm build`。独立工具包只含迁移器、部署说明和配置样例，不会替换主程序。若从仓库运行迁移器，可将下面的 `node $Tool` 替换为 `pnpm exec tsx extensions/rabbitmq-consumer/migrations/minio.ts`。

## 3. 在原机只读盘点

在解压后的工具目录内运行。若工作区父目录不同，请修改 OC_WORKSPACES。路径必须是绝对路径。该步骤不需要数据库或 MinIO 密钥。

```powershell
$Tool = (Resolve-Path -LiteralPath .\openclaw-minio.mjs).Path
$env:OC_STATE = Join-Path $HOME '.openclaw'
$env:OC_WORKSPACES = Join-Path $env:OC_STATE 'workspace'
node $Tool inventory
if ($LASTEXITCODE -ne 0) { throw '盘点未完成' }
```

请核对 sessionTrees、workspaces、files、bytes、looseJsonl 和 completedSnapshots。会话文件数不等于可续聊窗口数。原机自定义路径请先核实覆盖范围。

## 4. 停写并设置环境

暂停后端推送新任务，等待旧队列、回调、正在执行的任务和消费者未确认消息归零。停止所有旧 Worker 和可能改动对应目录的定时任务。做一次一致的数据库及文件快照。不要手动删除锁来绕过检查。建议使用新的受限 PowerShell 进程，迁移完成后关闭。

```powershell
$env:OC_NAMESPACE = 'demo'
$env:OC_MINIO_ENDPOINT = 'https://minio.example.internal:9000'
$env:OC_MINIO_REGION = 'us-east-1'
$env:OC_MINIO_BUCKET = 'openclaw-prod'
$env:OC_ARCHIVE_BUCKET = 'openclaw-archive'
$env:MYSQL_HOST = 'mysql.example.internal'
$env:MYSQL_PORT = '3306'
$env:MYSQL_DATABASE = 'example_history'
$env:MYSQL_USER = 'example_migrator'
$env:MYSQL_PASSWORD = Read-Host 'MySQL password' -MaskInput
$env:OPENCLAW_CLUSTER_ACCESS_KEY_ID = Read-Host 'Runtime access ID' -MaskInput
$env:OPENCLAW_CLUSTER_ACCESS_KEY_SECRET = Read-Host 'Runtime secret' -MaskInput
$env:OPENCLAW_ARCHIVE_ACCESS_KEY_ID = Read-Host 'Archive access ID' -MaskInput
$env:OPENCLAW_ARCHIVE_ACCESS_KEY_SECRET = Read-Host 'Archive secret' -MaskInput
$Plan = Join-Path $HOME ('oc-plan-' + [guid]::NewGuid() + '.json')
```

临时凭据另需对应的 OPENCLAW_CLUSTER_SESSION_TOKEN 和 OPENCLAW_ARCHIVE_SESSION_TOKEN。私有 CA 用 NODE_EXTRA_CA_CERTS 指向受信任的证书文件，勿禁用证书验证。仅在隔离网络内且明确接受明文传输风险时，才用私有 IPv4 的 HTTP 源地址、迁移环境 `OC_ALLOW_INSECURE_HTTP=1` 和两台 Worker 的 `allowInsecureHttp: true`。MySQL 脚本使用普通 TCP，请在受信任的本机网络或安全隧道内运行。

## 5. 生成并检查计划

```powershell
node $Tool plan $Plan
if ($LASTEXITCODE -ne 0) { throw '计划生成失败' }
$Report = Get-Content -Raw -Encoding UTF8 -LiteralPath $Plan | ConvertFrom-Json
$Report.review | Group-Object reason | Select-Object Name,Count
$Report.candidates | Select-Object userId,sessionId,historyId,checkpointPath
$Report.archiveOnly | Select-Object -First 30
```

plan 只查询数据库、读取源目录，在源目录之外新建私有 JSON。计划含用户和会话标识、源路径、摘要、目标信息，不含密钥或消息正文。不要公开、手改或覆盖它。

- candidates 为本次将激活或已完全匹配的窗口。仅接受数据库最新行已回答、未取消且无需复核的记录。冻结文件必须与索引、窗口、最新历史 id 及完成状态一致。原始 JSONL 还要满足会话头、父子链、正常结束、最后回答与数据库摘要一致。转换保留原始文件字节，不重命名旧文件。
- review 为不会激活的窗口。latest-not-completed 表示最新行未完成、取消或待核实。missing-source 和 index-or-transcript-review 需要找回原始索引、快照或核实记录链。legacy-answer-mismatch 可能由历史回复经过清洗引起。ambiguous-legacy-index 和 case-collision 需要排查重复映射。already-initialized-or-busy 需要核查现有版本或租约。不要伪造完成状态。先保持这些窗口只读，核查来源后重新生成计划。未解决前不要让业务后端向这些窗口派发消息。
- archiveOnly 包含所有仅保留在完整归档里的文件，例如其他工具会话、旧轮次、未分配的附件及脚本。只有 runs 下类型允许且在历史表中匹配同一用户和同一窗口的成果才自动绑定。运行时每对象最多 100 MiB，每窗口最多 512 个资料文件、合计 512 MiB，超额转复核。

如需显式绑定已核实来源的旧上传文件或附件索引，可准备一个独立 JSON。每条记录的 files 相对于该用户的工作区，只能包含 uploads 下的单层文件和允许的附件证据路径。索引引用的正文、原文也需要一并列入。

```json
[{ "userId": "42", "sessionId": "window-a", "files": ["uploads/file1-sales.xlsx"] }]
```

将文件绝对路径作为 plan、apply、verify 三条命令的最后一个参数，并换一个新计划路径。不需要补充文件时直接使用本文命令。

## 6. 执行并逐项校验

以下操作会向两个 MinIO 桶写数据，并初始化合格窗口的数据库会话记录。仅在审核计划和备份后执行。允许带 review 项执行，未通过复核的窗口只归档。

```powershell
node $Tool apply $Plan
if ($LASTEXITCODE -ne 0) { throw '迁移未完成，保持停写' }
node $Tool verify $Plan
if ($LASTEXITCODE -ne 0) { throw '校验失败，保持停写' }
$Receipt = $Report.receipt
node $Tool verify-archive $Receipt
if ($LASTEXITCODE -ne 0) { throw '归档校验失败' }
```

apply 会重算计划，发现源文件、窗口或目标变化就停止。先完整上传归档、逐块回读校验，再按窗口发布运行对象，回读成功后有条件地初始化空会话。不会改写 history_messages、覆盖非空会话或删除本地文件。单窗口原子提交，并非全库原子切换。中断后保持停写，按同一计划重跑即可，已提交的窗口须完全匹配。若源已改变，保留旧计划和备份，查清原因后换新计划。verify 必须在新 Worker 接收流量前运行。

只有 archiveVerified 为 true、verifiedWindows 与候选数一致，且所有 review 窗口已处理或隔离后，才可切换。请离线妥善保存计划及 receipt。需要单独做文件归档时，可以在停写后只运行 `node $Tool archive`，无需 MySQL 或运行桶凭据，记录输出的 receipt。归档不能代替 MySQL 备份。

## 7. 恢复演练和切换

```powershell
$Restore = Join-Path $HOME ('oc-restore-' + [guid]::NewGuid())
node $Tool restore $Receipt $Restore
if ($LASTEXITCODE -ne 0) { throw '恢复演练失败，请保留现场' }
```

restore 仅依赖归档配置、密钥和 receipt，目标父目录必须存在，目标本身必须不存在。它会核对恢复文件及目录。恢复结果保留了旧索引中的原始绝对路径，不能直接当成新运行节点启动。目标目录可能含敏感信息，请用受限账户保存。

1. 两台机器使用独立的 OPENCLAW_STATE_DIR、配置路径和本地工作区。将各自的 worker-a.json 或 worker-b.json 片段并入 `plugins.entries.rabbitmq-consumer.config`。启用插件，禁用 localDebug 和旧 relay，保留 RabbitMQ、writerDb、historyDb、Mercure、模型和 Skills 相关配置。两台规格相同，workerId 必须唯一。核对 namespace、桶、API、region 和迁移计划完全一致，Worker 仅注入运行桶凭据。
2. 各机运行 `node openclaw.mjs config validate`，再启动 `node openclaw.mjs gateway run --bind loopback`。启动会往运行桶写入或校验一个可复用的探测对象。确认两个分片都各有两名消费者且每片只有一名活动消费者。两个分片可能由同一节点负责。
3. 业务后端按随附 routing.ts 直发，先提交历史行，再按会话内 id 递增顺序发送，处理 publisher confirms、mandatory 和退回消息。取消消息走对应控制队列。详细规则见 CLUSTER.md。旧单队列生产者不能直接配合新分片。
4. 仅放行测试窗口。先让 A 读取上一轮详情并生成报告，停掉 A，确认 B 能继续对话并读取同一份报告。重复投递已完成 id，确认无重复执行，检查 done 回调。确认无误再逐步恢复业务。存储不可用、外部动作结果不明时，检查 clusterReviewRequired，不自动重做。
5. 若需回滚，先停写和排空。新集群尚无新业务数据时可恢复旧配置、原文件和对应数据库快照。若已有新轮次，先保存并核对新增历史和对象，再做一致性恢复。不要直接覆盖原数据库、删除对象或批量重投。
