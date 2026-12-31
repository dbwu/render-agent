# M7 · 单条提示词到成片的验收

本页记录首轮单镜验收。后续已完成三镜真实生成，配置及结果见 [Pi 与 ModelGW 三镜验收](pi-modelgw.md)。

## 验收结论

本次在 ModelGW 测试环境按授权提交一次 H3。通过本地任务受理、规则规划、真实模型生成、查单、OBS 下载、M5 选段、M6 合成和本地接收器签收。规划未调用付费语言模型。FFmpeg 本地合成，未调用远端拼接接口。真实费用以平台账单为准。

> 清晨，一辆无品牌的曜石蓝 SUV 从山间公路隧道平稳驶入晨光，车身掠过一条金色光带。低机位前侧方跟拍，远山薄雾，湿润路面映出车灯，真实汽车广告摄影，稳定连续运镜，车辆比例自然，无文字、无水印。

| 检查项 | 结果 |
| --- | --- |
| 网关与请求 | 测试端口 7862，mh3Cinema，480P，16:9，4 秒，generate_audio=true。此轮提交与查询无需 NSP |
| 下载 | 原片 864×480，24 fps，107 帧，约 4.458 秒，H.264 和 AAC。通过返回的短期 URL 下载，无需单独 OBS AK/SK |
| 时间轴 | 直接全段导出触发 DURATION_MISMATCH。保留原片，按实际源帧率选择 [0,96)，再合成一次 |
| 输出 | 864×480，24 fps，96 帧，4 秒，无声 H.264 MP4。接收器比对摘要、候选、提示词和实测媒体规格后签收，最终为 delivered |
| 画面抽检 | 车辆驶出隧道，湿路、山雾和跟拍可见。画面出现车牌样式字符，晨光偏冷，不能承诺无字或品牌一致 |
| 尚未验收 | 两镜及以上真实付费生成、真实 Pi 推理、真实 FrameFlow 联合调度与 OBS 写权限、外部 PostgreSQL、视频库及质检。测试网关 GET /modelgw/v1/models 返回 200 且 data 为空 |

本地三镜回归采用模拟网关及可逐帧辨识的色块素材。三次请求分别生成 4、4、5 秒，第一镜截取 3 秒。检查 [0,72)、[72,168)、[168,288) 三段和中镜退回后重做的范围，确认原交付回执失效。色块检查只验切点，实际车辆前标可见性仍需真实多镜验收。

## 启动条件

按 [本地开发说明](local-development.md) 安装 Node.js 22.19+、执行 npm ci 和 npm run build。服务使用独立的持久目录，客户端只访问本机。执行 `npm run m7` 仅显示环境变量是否存在，不提交作业，不验证凭据有效性。

| 范围 | 配置 |
| --- | --- |
| 核心 | 服务与接收器共用 RENDER_PROJECT、PORT 和至少 24 字符的 RENDER_API_TOKEN。令牌可用本地密码管理器生成，不能提交仓库 |
| H3 | 见 [M4](m4-generation.md)。如网关启用 NSP，注入 MODELGW_NSP_APPID、MODELGW_NSP_SECRET。仅确认无需鉴权的环境使用 MODELGW_AUTH=none |
| Pi | 单镜固定时长可直接走规则。自由文本智能拆镜需 PI_PROVIDER、PI_MODEL，按模型来源提供 PI_MODELS_PATH 和厂商凭据。推理另计资源 |
| 总线 | 独立制片无需 FrameFlow 及桶写凭据。真实第 4 阶段另需 [M3](frameflow.md) 的固定版本、项目、服务令牌、OBS 端点、桶、AK/SK、可选临时令牌及同一 run 的上游清单 |
| 数据库 | 内嵌 PGlite 自动迁移。外部 PostgreSQL 需 DATABASE_URL 和 001 至 006 迁移。TEST_DATABASE_URL 只能指向一次性空库 |

以下是这次测试的服务配置示例。只允许实际确认过的下载源，域名变化需重新核实。启动服务会恢复数据库里已经授权的任务，不要切换授权环境或丢弃数据库。

```powershell
# 终端一。先以安全方式注入 RENDER_API_TOKEN
$env:RENDER_PROJECT = 'M7'
$env:RENDER_ENABLE_H3 = 'true'
$env:RENDER_MAX_SHOTS = '1'
$env:RENDER_MODEL_PROFILE = 'mh3Cinema'
$env:RENDER_DATA_DIR = '.data/m7-service-db'
$env:RENDER_VIDEO_DIR = '.data/m7-service-media'
$env:MODELGW_BASE_URL = 'https://model-cn-east-3.myhuaweicloud-koodrive.com:7862'
$env:MODELGW_AUTH = 'none'
$env:MODELGW_OBS_ORIGINS = 'https://obs-koodrive-sh1.obs.cn-east-3.myhuaweicloud.com'
npm.cmd start
```

## 接收器

终端二使用与服务端相同的 RENDER_API_TOKEN、项目和端口。以下命令仅在另获单次生成授权后执行。使用本次批准的唯一编号和任务名，保持与首轮一致的数据库。默认 30 分钟轮询超时，停止客户端不会取消已经受理的网关任务。

```powershell
$env:RENDER_PROJECT = 'M7'
$env:M7_TASK_ID = Read-Host '本次任务名称'
$env:M7_AUTHORIZATION_ID = Read-Host '本次生成授权编号'
$env:M7_PROMPT = '清晨，曜石蓝 SUV 平稳驶出山间隧道。低机位前侧跟拍，湿润路面倒映车灯，连续运镜。'
npm.cmd run m7 -- --live
```

脚本只允许单镜、480P、4 秒。默认取前四秒，若已选段符合长度则保留。素材过短或已调整但长度不符时停止，不补帧、不重生成。完成后检查 `.data/m7-results/<delivery_id>/` 下的 film.mp4、manifest.json、result.json、verification.json 和 receipt.json。可用 M7_OUTPUT_DIR 指定接收目录。

在生成已获受理后，使用原任务号和原库执行 `npm.cmd run m7 -- --resume`。此操作查询进度、选段、合成、下载并签收，不发起模型生成。状态未知时按 attempt_id 核账，禁止更换任务号盲目重试。验收接收器仅代表本机测试端，不代表生产接收方签收。

## 回归

`npm.cmd run check` 使用本地模拟网关和真实 FFmpeg，不向真实模型提交。覆盖三镜返工和单镜 HTTP 验收命令，另见 [M3](frameflow.md)、[M5](m5-selection.md)、[M6](m6-delivery.md)。
