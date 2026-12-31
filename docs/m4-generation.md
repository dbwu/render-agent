# M4 · 从 RenderPlan 到 H3 候选视频

以同级仓库 `aigc_kanban/aigc模型平台信息` 中的 ModelGW 调用约定、NSP 机机鉴权、H3 视频生成、视频查询及取消删除文档为依据。仅支持独立制片、纯文字、逐镜单段生成。FrameFlow 第 4 阶段不会调用视频模型。测试环境单镜 480P 已实测，详见 [M7 验收记录](m7-acceptance.md)。

## 本地测试

执行 `npm ci`、`npm run build` 和 `npm test`。测试使用本地 HTTP 网关和自制的 4 秒蓝色视频 tests/blue.mp4，无需团队凭据或付费。测试检查请求映射、NSP 签名、任务号、重启、重复提交、取消、失败和文件探测。外部 PostgreSQL 按顺序应用 [001](../schemas/render-service/changelog/001.sql)、[002](../schemas/render-service/changelog/002.sql)、[003](../schemas/render-service/changelog/003.sql)、[004](../schemas/render-service/changelog/004.sql)、[005](../schemas/render-service/changelog/005.sql)、[006](../schemas/render-service/changelog/006.sql) 迁移。PGlite 默认自动初始化。

## 配置

H3 默认关闭。启用后会自动恢复本项目、同一网关地址下已批准但尚未完成的任务。启动前核对数据库、网关环境和授权范围。凭据由环境注入，不写入仓库。

| 环境变量 | 约定 |
| --- | --- |
| RENDER_ENABLE_H3 | 显式设为 true 后启用生成接口和后台轮询 |
| MODELGW_BASE_URL | 获准的 HTTPS 网关源地址，只含协议、主机与端口。HTTP 只允许本机 127.0.0.1 测试 |
| MODELGW_NSP_APPID、MODELGW_NSP_SECRET | 按平台分配填写。只有平台明确未开启 NSP 时才可不配密钥并设置 MODELGW_AUTH=none |
| MODELGW_OBS_ORIGINS | 允许下载的 OBS HTTPS 源地址，多个使用英文逗号分隔。拒绝重定向和未列出的域名 |
| RENDER_API_TOKEN | 本地操作方共享令牌，至少 24 字符。启用后除健康检查外所有接口都要携带 Bearer 令牌 |
| RENDER_MAX_SHOTS | 单次计划的镜头数量上限，1–100。另需传本次批准的 max_shots |
| RENDER_MODEL_PROFILE | 启用 H3 默认 mh3Cinema。已保存的 TEXT@1 模拟计划不能直接付费执行，需新版本重新规划 |
| RENDER_VIDEO_DIR | 默认 .data/videos。请使用可持久保存的目录 |

本版面向可信单操作方，授权编号是可追溯的操作记录。令牌持有者可以发起付费请求。镜头次数上限不能代替金额额度、平台审批或多用户权限控制。网关文档未提供实际结算接口，费用需另行对账。不要向公网开放。

## 一次真实联调

以下命令只在已获授权、完成环境配置并启动服务后执行。示例确认会生成两段各 4 秒的含音频视频。授权编号须取自本次实际批准记录，勿用新编号绕过未知调用。

```powershell
$headers = @{Authorization="Bearer $env:RENDER_API_TOKEN"}
$base = 'http://127.0.0.1:8080/v1/render/tasks'
$task = 'H3-01'
$body = @{
  type='render.submit'
  schema_version=1
  project_id='CAR'
  task_id=$task
  revision=1
  output=@{fps=24; size_px=@(864,480)}
  shots=@(
    @{id='A1'; prompt='清晨，薄雾覆盖湖面，固定全景。'; duration_seconds=4},
    @{id='A2'; prompt='清晨，同一片薄雾中的湖面，近景拍摄一艘白色小船。'; duration_seconds=4}
  )
} | ConvertTo-Json -Depth 6
Invoke-RestMethod $base -Headers $headers -Method Post -ContentType 'application/json; charset=utf-8' -Body $body
$preview = Invoke-RestMethod "$base/$task/plan" -Headers $headers -Method Post -ContentType 'application/json' -Body '{"revision":1}'
if ($preview.status -ne 'planned') { throw '请先处理规划问题' }
$preview.plan | ConvertTo-Json -Depth 8
```

核对提示词、时长、分辨率档位和授权后再提交。**下列 POST 会触发付费作业。**

```powershell
$approval = @{
  revision=1
  plan_ref=$preview.plan_ref
  authorization_id=$env:RENDER_APPROVAL_ID
  max_shots=2
  resolution='480P'
  generate_audio=$true
} | ConvertTo-Json
Invoke-RestMethod "$base/$task/generate" -Headers $headers -Method Post -ContentType 'application/json' -Body $approval
Invoke-RestMethod "$base/$task/generations?revision=1" -Headers $headers
Invoke-RestMethod "$base/$task" -Headers $headers
```

逐镜状态到 succeeded 后，GET `/v1/render/tasks/{task_id}/shots/{shot_id}/video?revision=1` 读取本地候选。下载示例：

```powershell
Invoke-WebRequest "$base/$task/shots/A1/video?revision=1" -Headers $headers -OutFile ./A1.mp4
```

## 执行与恢复

1. 同一项目、任务、版本、镜头只创建一次生成尝试。审批编号在项目内只能绑定一版计划。同内容重投复用记录，改变批准内容返回 409。批准范围不足、非 H3 计划、非整秒或不支持的画幅均阻止提交。
2. 后台每 5 秒领取一项操作，同一任务按镜头顺序执行。先持久化实际请求、attempt_id 和提交意图，再 POST /modelgw/v1/video_generation。单段仅支持 4–15 整秒，generate_audio 必须为 true。分辨率档位和计划画幅共同决定请求，实际尺寸、时长、帧率以下载探测为准。
3. 通过 GET /modelgw/v1/query/video_generation 查询同环境的外部任务。GET 本地 generations 只读取持久化进度。请求诊断号不能代替外部任务号。5xx 或断线有有效任务号时继续查单，无编号时置 unknown，阻止后续派发。提交中断超 4 分钟同样标为 unknown。此时按提交时间和诊断号向平台查证，不自动补单。
4. POST `/v1/render/tasks/{task_id}/cancel`，正文 `{"revision":1}`。本地取消立即阻止待提交镜头，已提交镜头继续核对。仅在刚查到 queued 时尝试一次 DELETE。执行中的任务可能继续计费。查询与删除不具原子性，若期间进入终态，平台可能删除任务记录，返回 deleted 将如实保留。409 或取消响应丢失时继续查询，不重复 DELETE。迟到结果不改变本地取消状态。
5. 成功后直接流式下载 content.url，不转发网关凭据。上限 256 MiB，FFprobe 检查视频轨和包、读取时长尺寸和帧率，按 SHA-256 存档。下载失败重新查单取链接，累计三次后停止，不重新生成。签名链接不写入数据库。文件探测不能替代逐帧解码和人工选片。
6. [M5](m5-selection.md) 自动选用归档候选，选段齐全后进入 ready_to_compose。M6 合成另行实现。无需人工审核。当前查询失败会保留已知外部任务号并持续轮询，长期 404、过期凭据或未知受理需人工处理。
