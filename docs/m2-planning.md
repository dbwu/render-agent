# M2 镜头规划与预览

一份已受理的 v1 快照对应一份预览。独立制片提交任务只登记原文，调用方显式请求规划才可能调用语言模型。规划不会生成视频或批准费用。FrameFlow 作业在启用执行器后也会复用规划。

## 本地演练

按[本地启动说明](local-development.md)启动服务，使用默认项目 CAR、默认模拟能力 TEXT@1。在另一个 PowerShell 窗口运行：

```powershell
$tasks = 'http://127.0.0.1:8080/v1/render/tasks'
$body = @{
  type='render.submit'
  schema_version=1
  project_id='CAR'
  task_id='M2-AD'
  revision=1
  output=@{fps=24; size_px=@(1920,1080); duration_seconds=12}
  full_prompt='12 秒写实广告，主车为曜石蓝 SUV。第一镜 3 秒，入隧道。第二镜 4 秒，出隧道，前 1 秒保持前标可见。第三镜 5 秒，棚拍。'
} | ConvertTo-Json -Depth 6
Invoke-RestMethod $tasks -Method Post -ContentType 'application/json; charset=utf-8' -Body $body
$result = Invoke-RestMethod "$tasks/M2-AD/plan" -Method Post -ContentType 'application/json' -Body '{"revision":1}'
$result.plan | ConvertTo-Json -Depth 10
Invoke-RestMethod "$tasks/M2-AD/plan?revision=1"
```

预期状态 planned，method 为 rules。三镜范围分别为 [0,72)、[72,168)、[168,288)，整片 288 帧。第二镜提示词包含全片主体与本镜要求。实际生成前还需由④⑤核实能力和授权。

## 三条规划路径

| method | 适用输入 | 处理方式 |
| --- | --- | --- |
| direct | 已有 shots | 保留 id、顺序和逐镜原文，不调用 Pi。共同描述按需带入每镜，明确分镜冲突请求确认 |
| rules | 未配置语言模型，或非 ModelGW 提供方且有明确镜号 | 提取镜头边界、秒数和共享描述。无明确分镜时保留为单镜候选，无法确定时返回问题 |
| pi | 仅 full_prompt、已指定 PI_PROVIDER 与 PI_MODEL，且没有镜号或提供方为 modelgw | 使用独立 Pi 会话，请求结构化拆镜、补充描述、检查项和疑问。ModelGW 对明确镜号也会调用模型并核验切点，可能产生推理费用 |

Pi 配置见[模型配置](local-development.md#配置与存储)。只使用代码内置规划指令，无文件工具和自动重试。解析时校验 JSON 结构、上下文和每段 source 按序拼回原文、显式秒数有原文依据。补充描述与检查项仍需人工复核。规则只覆盖常用中文镜号和阿拉伯数字秒数，不能判断所有自然语言冲突。Pi 输入上限 32000 字符，M2 单次预览最多 100 镜。

## 状态与版本

- POST /v1/render/tasks/{task_id}/plan 要求当前 revision。首次请求等待计算并返回结果，同版执行中重投返回 202 planning，完成后重复请求复用持久化结果。历史版本只读。GET 同路径可加 ?revision=1。
- 返回体包含任务状态、seq、plan_ref、issues 和 plan。plan 保存原文、method、模型配置、输出规格、总帧数及逐镜 source_prompt、prompt、range、review 和 action。generate 表示候选请求已装配。TEXT@1 为示例配置。设置 RENDER_MODEL_PROFILE=mh3Cinema 后校验 4–15 整秒，不擅自修改时长。
- M2 增加 planning、planned 两个本地预览状态。缺少输出尺寸、fps 或镜头时长，时间冲突或不支持参考素材时返回 needs_input。整版暂缓，保留各镜草案但不附 request。修订请提交下一版完整要求。
- Pi 输出无效或调用失败时状态 failed。规划中取消会阻止迟到结果写入，已发出的模型请求可能仍计费。旧版迟到结果仅归旧版。进程异常退出后，超过两分钟再次 POST 同版会标记 PLANNING_UNKNOWN，不自动重调。核对外部记录后按需提交新版本。
- 外部数据库在启动前按顺序应用 [001.sql](../schemas/render-service/changelog/001.sql) 和 [002.sql](../schemas/render-service/changelog/002.sql)。本地 PGlite 自动应用。测试使用真实 Pi SDK 和本机模拟的流式响应，不访问付费模型。
