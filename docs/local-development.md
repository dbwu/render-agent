# 本地运行与数据库迁移

生成后的操作见 [M5 选段](m5-selection.md)和 [M6 合成与交付](m6-delivery.md)。

当前服务实现任务受理、版本查询和取消。启动时创建并释放一个无工具 Pi 会话，不调用语言模型或视频模型。提交后为 accepted，显式调用[规划接口](m2-planning.md)可生成 RenderPlan，并可能调用已配置的语言模型。默认关闭 [M3 FrameFlow 执行器](frameflow.md)，演示作业停在 queued。开启后后台异步执行第 4 阶段。当前仅供可信本机开发，[M4 H3 接入](m4-generation.md)需另行开启，开启后重启会自动恢复已批准作业。M3 使用固定项目与 Bearer 令牌，生产身份体系与多用户权限尚待对接。

## 启动与检查

使用 Node.js 22.19+（本地验证 22.23.5）。在仓库根目录运行以下 PowerShell 命令。

```powershell
npm.cmd ci
npm.cmd run check
npm.cmd run build
npm.cmd start
```

开发时可用 `npm.cmd run dev` 直接启动 TypeScript。默认监听 127.0.0.1:8080。另开终端执行以下请求。

```powershell
$base = 'http://127.0.0.1:8080'
Invoke-RestMethod "$base/health"
Invoke-RestMethod "$base/ready"
$body = @{
  type='render.submit'
  schema_version=1
  project_id='CAR'
  task_id='DEMO-01'
  revision=1
  shots=@(@{prompt='清晨湖面'}, @{prompt='小船驶出画面'})
} | ConvertTo-Json -Depth 5
Invoke-RestMethod "$base/v1/render/tasks" -Method Post -ContentType 'application/json; charset=utf-8' -Body $body
Invoke-RestMethod "$base/v1/render/tasks/DEMO-01"
Invoke-RestMethod "$base/v1/render/tasks/DEMO-01/cancel" -Method Post -ContentType 'application/json' -Body '{"revision":1}'
```

## HTTP 约定

| 接口 | 语义 |
| --- | --- |
| GET /health、GET /ready | 进程及 Pi 会话初始化结果、存储表可访问性。均不证明推理额度或远端连通性 |
| POST /v1/render/tasks | [v1 完整信封](mvp-handoff.md)。调用方提供稳定 task_id，首次 revision=1。接受 full_prompt、shots 或两者 |
| GET /v1/render/tasks/{task_id} | 返回最新状态和输入。可附 ?revision=1 查询历史 |
| POST /v1/render/tasks/{task_id}/cancel | 必须携带当前 revision。旧版取消返回 409。重复取消不增加 seq。已取消任务重新制作需新编号 |
| POST /v1/jobs | [FrameFlow 执行器](frameflow.md)。固定 version，开启后校验上游、生成提示词并发布清单。仅受理 render 阶段 |
| GET /v1/jobs/{job_id} | 读取当前项目的作业状态 |
| POST /v1/jobs/{job_id}/cancel | 本地取消草案，等待总线正式约定 |

新建 202，同键同内容重投 200，同键不同内容或跳版 409。非法输入 400，项目不符 403，记录不存在 404。任务状态按 revision 和 seq 判新旧。首次缺少镜头 ID 时按 S1、S2 等分配并跳过已用编号。修订必须提交完整快照和明确镜头 ID。任务 revision 与总线 attempt 独立。HTTP 受理不授予付费权限。

## 配置与存储

- `HOST`、`PORT` 控制监听地址。单实例通过 `RENDER_PROJECT` 绑定项目，默认 CAR 仅供样例。项目过滤不能替代鉴权。不要把接口暴露到公共网络。
- 未设置 `DATABASE_URL` 时，PGlite 自动在 `RENDER_DATA_DIR`（默认 .data/postgres）创建本地库，单进程独占目录。显式设置为 `memory://` 仅适用于临时验证。
- 使用外部 PostgreSQL 时，先通过外部 Liquibase 对目标库执行 [001.sql](../schemas/render-service/changelog/001.sql) 和 [002.sql](../schemas/render-service/changelog/002.sql) 及 [003.sql](../schemas/render-service/changelog/003.sql)、[004.sql](../schemas/render-service/changelog/004.sql)、[005.sql](../schemas/render-service/changelog/005.sql)、[006.sql](../schemas/render-service/changelog/006.sql)，再设置 `DATABASE_URL` 启动服务。服务不迁移外部库。CI 通过 psql 在独立空库验证 SQL 和 HTTP 契约。设置 `TEST_DATABASE_URL` 会向该库写入固定测试记录，只能使用全新的一次性测试库。
- Pi 使用进程内会话，关闭扩展、工作区上下文和默认工具。可在启动前指定可信模型配置，示例如下。配置文件和密钥不要写入仓库。

```powershell
$env:PI_MODELS_PATH = 'D:\Code\aigc_kanban\pi\agent\models.json'
$env:PI_PROVIDER = 'modelarts'
$env:PI_MODEL = 'deepseek-v4.1-flash-1214'
npm.cmd start
```

如使用 Qwen，将后两项改为 `qwen4` 和 `qwen4-35b-a3b`。不指定模型也可离线创建空会话。Pi 启动检查只验证配置识别和工具边界。

## 代码入口

[HTTP 路由](../src/app.ts) 调用①[输入校验](../src/modules/task/input.ts)和④[任务状态机](../src/modules/orchestrator/tasks.ts)。[FrameFlow 适配器](../src/adapters/frameflow.ts)单独保存阶段作业。[Pi 会话](../src/agent/runtime.ts)供②③[镜头规划](../src/modules/planner/plan.ts)与[提示词组装](../src/modules/strategy/prompt.ts)使用。④⑤⑥已接入 H3 与[候选选段和局部重做](m5-selection.md)，⑦⑧保留类型契约，按[实施计划](development-plan.md)逐步实现。

Docker 构建使用仓库根目录。镜像内监听 0.0.0.0，调试时仅映射本机端口，并为数据目录挂载可写卷。

```powershell
docker build -t render-agent:local .
docker run --rm -p 127.0.0.1:8080:8080 -v render-data:/app/.data render-agent:local
```
