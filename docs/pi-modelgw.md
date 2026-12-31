# Pi 接入 ModelGW 与三镜验收

依据同级 aigc_kanban 仓库的《ModelGW-对话》《ModelGW-模型列表》《ModelGW机机鉴权》。Pi 在同一进程注册 modelgw 提供方，每次规划使用隔离会话。适配器向 /modelgw/v1/chat/completions 提交非流式文本消息，读取 choices[0].message.content，转成 Pi 事件。只在 qwen4-35b-a3b 请求中设置 reasoning_effort=none。复用 H3 的网关地址及 NSP 签名，每次生成独立请求 ID、时间戳和随机盐。Pi 的本地费用计数没有平台报价，结算以平台记录为准。

## 配置

沿用 [M7](m7-acceptance.md) 的服务端配置，把 RENDER_MAX_SHOTS 调至 3。先在获准的环境中查询 GET /modelgw/v1/models，选择 data 中可用的 id。若开启鉴权，需由平台提供 MODELGW_NSP_APPID 和 MODELGW_NSP_SECRET。密钥仅注入服务端。不要把签名、密钥或 OBS 临时链接保存进仓库。

```powershell
$env:RENDER_MAX_SHOTS = '3'
$env:PI_PROVIDER = 'modelgw'
$env:PI_MODEL = Read-Host '当前环境已启用的语言模型 ID'
npm.cmd ci
npm.cmd run build
npm.cmd start
```

配置后所有仅有 full_prompt 的请求都可能触发推理，包括明确给出镜号的请求。结构化 shots 保留直接规划路径。显式镜号不能合并或改动切点。没有镜号时，Pi 根据语义划分原文。模型只能使用原文有依据的时长，不能凭总长任意分配。检查原文、顺序、时长、镜头约束后，逐镜组合公共描述、动作和模型补充内容。模型拒绝、响应不完整或结构校验失败会阻止后续生成。需要规则规划时明确移除 PI_PROVIDER 和 PI_MODEL 后重启，勿重投状态未知的任务。

## 三镜运行

在接收器终端设置与服务端一致的 RENDER_PROJECT、RENDER_API_TOKEN 和 PORT。以下命令会使用规划模型并最多提交三次 H3，须有对应授权。每镜固定 4 秒、480P、原片含音频。一次授权对应一个任务和数据库。

```powershell
$env:M7_TASK_ID = Read-Host '新任务标识'
$env:M7_AUTHORIZATION_ID = Read-Host '本次三镜授权编号'
$env:M7_PROMPT = '总时长12秒，清晨雪山湖畔，同一艘红色单帆木船，写实电影摄影，薄雾和金色晨光，无字幕，无文字。第一镜4秒，航拍广角缓慢前推，红帆船从画面左侧驶入平静湖面，远处雪山倒映。第二镜4秒，贴近水面侧向跟拍，船头破开水波，红帆迎风鼓起，水珠在阳光下闪烁。第三镜4秒，镜头从船尾上方缓慢升高拉远，红帆船驶向雪山，身后留下金色波纹。'
npm.cmd run m7 -- --three-live
```

已有生成记录时使用 `npm.cmd run m7 -- --three-resume`。接收器自动选取每段前四秒，校验三份候选摘要、实际提示词、切点、文件摘要和实测视频规格后签收。输出位于 .data/m7-results 下。单镜命令 --live 和 --resume 保留原行为。

## 本轮结果

- 测试环境 7862 模型列表返回空数组。文档示例 deepseek-v4.1-flash-1214 及通过 Pi 请求的 qwen4-35b-a3b 都返回 HTTP 400 unknown model。开发环境 7860 列表返回 401。真实语言模型效果待平台开通后验证。
- 使用获授权的规则规划执行以上提示词，三次真实 H3 均成功，每段 107 帧。各取前 96 帧，按 [0,96)、[96,192)、[192,288) 拼接。最终 864×480、24 fps、12 秒、无声 H.264，通过本地签收。独立文生视频存在船型和人物跨镜差异。
- 离线回归使用真实 Pi SDK、模拟 ModelGW 对话和视频响应、真实 FFmpeg，覆盖逐镜优化、签名、未知模型拦截、三镜生成和恢复签收。运行 `npm.cmd run check` 不消耗真实模型额度。
