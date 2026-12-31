# M6 · 从选段清单到成片签收

沿用 [M4 的 H3 开关和 Bearer 令牌](m4-generation.md)。在项目根目录执行 `npm.cmd ci` 安装 FFmpeg 和 ffprobe，保留平台可选依赖。内嵌库启动时自动升级。外部 PostgreSQL 在 004 之后执行 [005.sql](../schemas/render-service/changelog/005.sql)。数据库和 `RENDER_VIDEO_DIR` 需一起持久化。

## 本地取件和签收

任务提交、规划、授权生成后，等待 [M5 清单](m5-selection.md) 进入 `ready_to_compose`。默认每镜自动选用全段，无人工审核。下面的 PowerShell 示例将任务 ID 和版本改成实际值即可。合成请求同步返回 [render.result](mvp-handoff.md#43-最终交付与确认)，不调用模型。

```powershell
$origin = 'http://127.0.0.1:8080'
$task = 'AD-12'
$rev = 1
$uri = "$origin/v1/render/tasks/$task"
$headers = @{ Authorization = "Bearer $env:RENDER_API_TOKEN" }
$list = Invoke-RestMethod "$uri/selections?revision=$rev" -Headers $headers
if ($list.status -ne 'ready_to_compose') { throw $list.status }
$body = @{ revision=$rev; seq=$list.seq; audio_policy='video_only' } | ConvertTo-Json
$result = Invoke-RestMethod "$uri/compose" -Headers $headers -Method Post -ContentType 'application/json' -Body $body
$manifest = Invoke-RestMethod ($origin + $result.manifest_ref) -Headers $headers
$file = "$($result.delivery_id).mp4"
Invoke-WebRequest ($origin + $result.video_ref) -Headers $headers -OutFile $file
if ($manifest.delivery_id -ne $result.delivery_id -or (Get-FileHash $file).Hash -ne $manifest.video.sha256) { throw 'Delivery mismatch' }
$manifest | ConvertTo-Json -Depth 20 | Set-Content "$($result.delivery_id).json" -Encoding utf8 -ErrorAction Stop
$ack = @{ type='render.ack'; schema_version=1; project_id=$result.project_id; task_id=$task; revision=$rev; delivery_id=$result.delivery_id }
Invoke-RestMethod "$uri/ack" -Headers $headers -Method Post -ContentType 'application/json' -Body ($ack | ConvertTo-Json)
```

- ⑥按 SHA-256 核验源文件。⑦按计划顺序解码，源帧和成片帧区间均从零起算、左闭右开。每段按源平均帧率换算到目标帧率并四舍五入，等比缩放、补黑边、硬切。仅支持明确指定的无声 H.264 MP4，不混音、不加字幕。未固定总长时按选段重建时间轴。输入明确指定 `output.duration_seconds` 时若帧数不符返回 409。
- ⑦用 ffprobe 检查解码错误、视频编码、尺寸、帧率、帧数和时长。清单记录交付编号、计划引用、选段序号、成片摘要和实测规格，以及每镜的源摘要、候选编号、源区间、成片区间、实际模型参数和 Prompt。整片 Prompt 由实际逐镜请求按顺序整理。
- ⑧只在当前版本和选段序号仍匹配时发布。任务进入 `awaiting_ack`。响应丢失可用 `GET /v1/render/tasks/{task_id}/delivery?revision=1` 取回同一结果，也可重发原合成请求。仅匹配当前项目、任务、版本和交付编号的回执能转为 `delivered`。重复签收返回 `replay: true`，不会推进序号。
- 待签收时改选、退回、重做、取消或提交新版本会使旧链接和回执失效。已签收版本不可再改选或取消。导出失败保留原选段，修复素材或参数后重试即可。发布前若已改选，需刷新清单。未引用的文件暂不自动回收。

## 运行边界

单进程一次导出一条，忙时返回 409。最多 16 镜，每段至多 60 秒，目标不超过 60 fps、长边 4096、总像素 4096 × 2160，宽高均为偶数。FFmpeg 超时 180 秒，单次探测超时 30 秒。适用于短片和恒定帧率素材。HTTP 取件与回执共用开发令牌，限可信调用方。独立接收方认证、总线通知和真实 H3 联调仍待完成。

`npm.cmd run check` 包含模拟网关到签收的集成测试与真实 FFmpeg 逐帧切点测试，无需模型凭据。
