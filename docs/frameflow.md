# FrameFlow 第 4 阶段接入

依据同级仓库 `aigc_kanban/frameflow/管线设计与接入方案.md` 的“建议的接口与文件约定”和“版本与产物分开管理”。当前看板使用模板、预制视频和演示 API。以下生产路径来自草案，示例中的阶段枚举、角色、状态、错误码和响应体是渲染侧建议，尚未联调。

## M3 执行器运行说明

本地已实现第 4 阶段异步作业与 OBS 读写，真实总线、真实桶与对方的解析程序待联合验证。默认不开启执行器，原有本地演示入口只保存排队记录。开启后仅处理启用期间以同一项目、桶和固定版本提交的作业，旧演示作业不会自动执行。

1. 在项目根目录执行 `npm.cmd ci` 和 `npm.cmd run build`。内嵌库启动时自动升级。外部库需先顺序应用 [001 至 006](../schemas/render-service/changelog)。
2. 从服务端密钥管理注入 `FRAMEFLOW_TOKEN`（至少 24 字符）、`FRAMEFLOW_OBS_AK`、`FRAMEFLOW_OBS_SK`。临时凭据另设 `FRAMEFLOW_OBS_SECURITY_TOKEN`。授予上游对象读权限及本阶段输出前缀的读写权限。确保读取不存在的输出对象时能区分 404 和权限错误。
3. 下面使用示例项目和桶，端点需改为所在区域的 HTTPS OBS 服务端点，不带桶名或路径。按需配置 [Pi](m2-planning.md)，不需要开启 H3。

```powershell
$env:FRAMEFLOW_ENABLED = 'true'
$env:RENDER_PROJECT = 'P1'
$env:FRAMEFLOW_BUCKET = 'demo'
$env:FRAMEFLOW_VERSION = 'V3'
$env:FRAMEFLOW_OBS_ENDPOINT = 'https://obs.example.invalid'
npm.cmd start
```

将下方示例请求保存为 UTF-8 的 job.json，先在对应 OBS 路径准备三份清单和实际文件。在另一个具有令牌的终端执行以下命令。

```powershell
$url = 'http://127.0.0.1:8080/v1/jobs'
$headers = @{ Authorization = "Bearer $env:FRAMEFLOW_TOKEN" }
$job = Invoke-RestMethod $url -Headers $headers -Method Post -InFile ./job.json -ContentType 'application/json'
Invoke-RestMethod "$url/$($job.job_id)" -Headers $headers
```

查询接口返回作业状态及关联的 `task_id=ff-<job_id>`。上游校验通过后才能通过 `GET /v1/render/tasks/{task_id}/plan` 读取内部计划。启用 H3 时独立任务接口使用 `RENDER_API_TOKEN`，jobs 使用 `FRAMEFLOW_TOKEN`，应配置不同令牌。只开 M3 时两类接口均使用 FrameFlow 令牌，适用于单个可信项目。总线任务由执行器管理，禁止通过独立任务接口修改或触发生成。取消使用 `POST /v1/jobs/{job_id}/cancel`。已完成作业保持终态。

### 当前实现约定

- `stage=render`。上游依次为 writer（兼容 screenwriter）、director、script-supervisor（兼容 script_supervisor）。目录、版本、尝试编号和清单身份必须一致。拒绝跨项目、跨 run、Latest 和任意外链。
- 清单均使用下文 v1 结构，input_digest 与文件 sha256 为 64 位小写十六进制。第一项分别为 script、storyboard、continuity，key 为对应角色名加 .txt，mime 为 text/plain，正文为 UTF-8。导演可追加最多 32 张 frame，路径如 frames/001.png，order 从 1 连续递增，支持 PNG、JPEG 和 WebP。校验文件摘要和图片签名，保存引用及顺序，不解读图片。单份文本或清单上限 64 KiB，单图 8 MiB，作业总计 64 MiB。
- 使用 M2 的 TEXT@1 规划，内部时间轴暂按 24 fps、1920×1080 处理。支持看板的分镜行，如 `00–03s 驶入隧道`、`03–07s 驶出隧道` 和 `07–12s 棚拍`，要求从零开始且连续。缺少时长等必要信息时作业失败，不自行补写。提示词按镜头以空行分隔，格式如 `S1 [3s] ...`。本阶段不调用 H3。
- 本地输入摘要为 JSON 数组 `[prompt, version, 三份原始清单的有序SHA256数组, "TEXT@1", 24, 1920, 1080]` 紧凑 UTF-8 编码的 SHA-256。上游 input_digest 仅验证格式，跨团队的摘要算法仍需联调。
- 每秒轮询，领取租约 3 分钟。存储异常最多自动补试两次，间隔 2 秒。恢复时复用已保存的输入和计划，逐个读回核对文件，拒绝覆盖冲突内容。规划结果未知时停止并报告错误。取消阻止后续发布和成功登记，已发出的网络请求可能仍会完成。只有 succeeded 返回的 manifest_uri 可供下游消费。
- `node_modules\.bin\tsx.cmd --test tests/frameflow.test.ts` 运行离线专项测试，使用嵌入式数据库、模拟对象存储及真实 SDK 签名，不依赖真实凭据。

## 谁调用谁

| 调用方 | 入口 | 责任 |
| --- | --- | --- |
| 发布流程 → 总线 | `POST /v1/releases` | 登记 stage、version、published_at、revision、executor_ref、schema_version，发布版本不可覆盖 |
| 看板或上游 → 总线 | `POST /v1/runs` | 总线创建 run，解析 Latest 并固定版本。重试仍使用固定版本 |
| 总线 → 本服务 | `POST /v1/jobs` | 持久化受理记录后返回 job_id，异步执行 |
| 总线 → 本服务 | `GET /v1/jobs/{job_id}` | 首版轮询状态及清单引用。认证回调留待需要时接入 |

上表后两项由渲染执行器实现。看板的 `/pipeline/api/*` 属于演示界面。本页覆盖 M3，第 4 阶段成功仅表示产物可核验，推进下一阶段由总线决定。

## 与完整制片的衔接

- ①将 jobs 的 prompt 与上游清单中的文字映射到[制片 v1](mvp-handoff.md) 的 full_prompt、shots 和来源记录。保留总线标识与内部任务版本的对应关系。总线 version 固定执行器发布版本，不能代替需求修订号。
- ④按 job_id 投影阶段状态供查询。总线 attempt 表示一次阶段重试，单镜生成尝试另有编号和外部 task_id。重投第 4 阶段不会触发视频重做。⑧发布阶段清单，GET 成功不产生整片 render.ack。
- 若总线指定本服务承接第 5 阶段，须另行约定输入、生成授权、视频库登记及 video_id 返回方式。以第 4 阶段清单锁定来源，先核验摘要和参数，再由④发起唯一的生成流程。OBS 地址本身不能充当第 6 阶段需要的视频编号。若由其他执行器承接，本服务只交付提示词。
- 独立制片使用 render.submit、render.status、render.result、render.ack，按当前版本和交付编号核对回执，无需先创建 FrameFlow run。

## 一次提交与查单

以下假设项目 P1 已由可信身份确定。示例中 upstream_manifests 用有序 URI 数组表示，实际结构和授权方式待确认。

```json
{
  "run_id": "PL-0128",
  "stage": "render",
  "version": "V3",
  "attempt": 1,
  "prompt": "清晨，曜石蓝 SUV 入隧道 3 秒、出隧道 4 秒、棚拍 5 秒。",
  "upstream_manifests": [
    "obs://demo/projects/P1/runs/PL-0128/writer/V1/attempt-1/manifest.json",
    "obs://demo/projects/P1/runs/PL-0128/director/V2/attempt-1/manifest.json",
    "obs://demo/projects/P1/runs/PL-0128/script-supervisor/V1/attempt-1/manifest.json"
  ],
  "output_prefix": "obs://demo/projects/P1/runs/PL-0128/render/V3/attempt-1/"
}
```

建议受理返回 `{"job_id":"RJ-128","status":"queued"}`。查询成功示例如下。

```json
{
  "job_id": "RJ-128",
  "status": "succeeded",
  "manifest_uri": "obs://demo/projects/P1/runs/PL-0128/render/V3/attempt-1/manifest.json"
}
```

1. 校验调用方、项目、固定版本和允许的读写前缀。按上游清单核对 run、阶段、版本、文件角色、顺序、类型及摘要。禁止越界路径或跨项目读取。引用复用其他 run 的产物需总线提供可验证的授权及输入匹配关系。
2. 按角色读取编剧、导演和场记文本，保留来源。场记已有明确分镜时沿用边界，创意补充共同要求。图片仅保留引用和顺序，硬要求仅能从图片获取时报告缺口。不得将图片当成已解析文本。
3. 调用[规划与校验](architecture.md#单服务实现映射)。示例应保留 A1/A2/A3 的 3、4、5 秒目标和共同车型颜色。最终提示词的分镜分隔方式需与第 5 阶段联调。若指定 H3 逐镜直接生成且禁止裁剪，3 秒低于单段 4 秒下限，返回约束冲突，不能改成 4 秒冒充达标。
4. 先写 `prompt.txt` 并校验实际字节，再写同目录 `manifest.json`，最后登记成功。内部 RenderPlan 默认不对外发布。总线复核清单后再启动视频生成。

```json
{
  "schema_version": 1,
  "run_id": "PL-0128",
  "stage": "render",
  "version": "V3",
  "attempt": 1,
  "input_digest": "<规范化输入摘要>",
  "files": [
    {"role":"prompt","key":"prompt.txt","mime":"text/plain","sha256":"<提示词文件字节摘要>"}
  ]
}
```

清单中的 key 相对于 output_prefix。摘要为示意占位。输入摘要建议覆盖创意、按序上游内容摘要、固定版本及有效执行参数，规范化算法与总线统一。文件摘要基于实际上传字节，避免换行转换造成差异。

## 作业状态与故障处理建议

正常路径为 `queued → running → publishing → succeeded`。失败返回 `failed`、错误类别、涉及的镜头或文件及是否可重试。取消生效后为 `cancelled`。结果不明时进入 `reconciling`，先查证再决定是否恢复。

| 场景 | 本服务行为 |
| --- | --- |
| 同一请求并发或受理响应丢失 | 对项目、run_id、stage、version、attempt 建唯一约束。相同请求指纹返回原 job_id，正文或输出前缀变化则报冲突。人工重试由总线增加 attempt 并换目录 |
| 实例重启或多个副本竞争 | 持久化请求指纹、输入快照、状态、领取租约和已校验结果。原子领取，写入前核验租约及取消标记，旧实例不能覆盖新结果 |
| 模型请求超时 | 保存调用凭据，优先查证，无法确认时报告未知并转人工处理，禁止盲目重复调用 |
| 文本已上传，清单未写 | 核对已有文件摘要，从已保存结果补写清单，无需重跑 Pi。摘要冲突停止发布 |
| 清单已写，状态未更新 | 核对本次尝试和实际文件，匹配后恢复成功。总线只消费成功且核验通过的清单 |
| 取消或旧结果晚到 | 取消入口待总线确认。停止新增调用，尽力中断在途工作，发布前再次检查。迟到产物留在原 attempt，不推进下游 |

[返回项目入口](../README.md) · [开发计划与验收](development-plan.md)
