# render-agent

[Pi 接入 ModelGW 与三镜成片验收](docs/pi-modelgw.md) · 三镜 H3 已实测，语言模型需平台启用。

AIGC 视频服务中的渲染 Agent。沿用**五层架构、八个业务模块**，以 Node.js + TypeScript 单服务内嵌 Pi SDK。支持用户独立输入与场记协作，完整 MVP 交付一条视频、实际提示词和制作清单。M0–M2 已实现任务管理和[镜头规划预览](docs/m2-planning.md)。[M3 FrameFlow 执行器](docs/frameflow.md)已接入第 4 阶段作业和 OBS 提示词交付，默认关闭，待真实总线联调。[M4 H3 视频生成与下载](docs/m4-generation.md)已接入，默认关闭，已完成测试环境单镜生成。[M5 候选选用与局部重做](docs/m5-selection.md)已接入，默认自动选用全段，无人工审核环节。[M6 合成与交付](docs/m6-delivery.md)支持按选段导出无声 MP4、读取制作清单和业务签收。

**[本地启动与 API 示例](docs/local-development.md)**　Node.js 22.19+，运行 `npm ci`、`npm run check`、`npm run dev`。

**[M7 单条提示词到成片](docs/m7-acceptance.md)**　测试环境已完成一次 H3 生成、OBS 下载、选段、合成与本地签收。运行 `npm run m7` 可检查配置项，不提交生成。

## 两个验收节点

| 里程碑 | 交付目标 | 验收依据 |
| --- | --- | --- |
| M3 · FrameFlow 第 4 阶段 | 读取创意与上游清单，发布 `prompt.txt` 和 `manifest.json` | 总线可查单、核验摘要并交给下一阶段。此作业不发起视频生成 |
| M7 · 完整制片 MVP | 逐镜生成、自动选用与选段、局部返工、合成和正式交付 | 当前核准成片及随附资料可访问，业务回执匹配 |

M 编号标识能力验收项，双组并行，首轮即交付真实成片，无需等待 M3 总线联调。总线阶段编号与开发里程碑独立。第 5 阶段由谁调用视频模型待确认，完整制片可从独立入口验收。第 6 阶段自动质检由总线另行调度。

[单服务与八模块映射](docs/architecture.md#单服务实现映射) · [M3 FrameFlow 执行器配置与接入](docs/frameflow.md) · [M0–M7 开发计划](docs/development-plan.md)

**跨场景设计原则。** 所有设计都要能解释没有行业模板时如何运行。汽车广告只是一组演练数据。新增题材时，先检查已有能力能否通过要求、规则和素材组合复用。参见[通用设计边界与验收案例](docs/architecture.md#通用设计边界与验收案例)。

## 团队阅读入口

| 想了解什么 | 从这里开始 |
| --- | --- |
| 后端 MVP 如何分成两组、第一轮怎样交付真实成片 | [实施路线图与工作单](docs/mvp-roadmap.md) |
| 系统由谁组成、模块如何交接、协议和时序如何读 | [技术总览](docs/tutorial-simple/README.md) |
| MVP 和完整架构差在哪里，每项新增能力如何接入 | [架构对比与模块扩展指南](docs/tutorial-simple/architecture-guide.md) |
| 从一条任务追到具体镜头，模拟重投、退回和交付异常 | [联调演练与数据速查](docs/tutorial-simple/walkthrough.md) |

## 首版最小方案

八模块职责和标准输入结构已通过设计评审。渲染组先维护纯文本 v1，场记真实格式在接入层适配。首版按单服务、一个文生视频模型、自动选用和直接拼接设计，用户可以独立输入文字。参考图和外部视频输入预留到后续版本。

| 核心设计 | 直接查阅 |
| --- | --- |
| [总体架构与设计缺口](docs/architecture.md) | [职责分工](docs/architecture.md#八个模块分别解决哪些问题) · [完成度](docs/architecture.md#51-mvp-详细设计完成度) · [待定问题与评审案例](docs/architecture.md#6-mvp-设计缺口与评审案例) |
| [输入输出协议](docs/mvp-handoff.md) | [两种提交方式](docs/mvp-handoff.md#21-同一条广告的两种输入) · [字段省略](docs/mvp-handoff.md#22-省略字段会怎样) · [回执](docs/mvp-handoff.md#43-最终交付与确认) |
| [镜头规划与执行请求](docs/mvp-shot-plan.md) | [跳过条件](docs/mvp-shot-plan.md#11-两种入口同一套判断) · [完整计划](docs/mvp-shot-plan.md#3-可交给执行模块的完整输出) · [生成前后检查](docs/mvp-shot-plan.md#4-生成前预防与生成后修正) |
| [人工反馈与局部重做](docs/mvp-feedback.md) | [定位问题](docs/mvp-feedback.md#1-从一句反馈定位到具体画面) · [返工范围](docs/mvp-feedback.md#3-首版怎样局部重新生成) · [持续改进](docs/mvp-feedback.md#5-如何用人工反馈持续改进) |

### 先用一条 12 秒汽车广告验收

此案例用于核对执行次数和返工范围。第一轮开发同步接入真实模型，按[真实成片签收清单](docs/mvp-roadmap.md#第一轮签收清单)验收。真实任务的时长与规格由模型能力和提交方确认。

若使用 H3，A1 的 3 秒为剪辑目标，须另行确认取段方案。假设项目允许直接生成正式候选，车型为通用曜石蓝 SUV。A1 入隧道 3 秒、A2 出隧道 4 秒、A3 棚拍 5 秒，三镜均由文字生成。按 24 fps 直接拼接为 288 帧。A2 首秒前标可见，合成后要复查成片第 72 至 95 帧。

若三个候选首次通过，示例共三次视频生成、一次合成。只退回 A2 且没有其他依赖变化时，保留已审的 A1、A3。交付以匹配的业务回执为准。真实模型的支持范围仍需验证。

## 专项设计

需要扩展能力时再查下表。示例有各自的模型、素材与授权假设，预演和分层制作均不属于首版必经步骤。

| 主题 | 详细设计 |
| --- | --- |
| 模块协作 | [规划、模型分工与流程走查](docs/extensions/planning-and-runtime.md) |
| 汽车广告 | [产品一致性、连续性和三维制作](docs/extensions/car-ad-rendering.md) · [常见问题由谁修正](docs/extensions/car-ad-rendering.md#25-发现偏差后交给谁) |
| 图片与外部片段 | [素材角色、传输与首尾帧约束](docs/extensions/reference-inputs.md) |
| 诊断与知识 | [问题分类、规则引擎和策略库](docs/extensions/diagnosis-and-rules.md) |
| 数据规范 | [统一场景描述与渲染执行计划](docs/extensions/scene-and-plan.md) |
| 路线决策 | [组合搜索与参考素材方案](docs/extensions/route-selection.md) |
| 调度依赖 | [步骤模板与整片任务图](docs/extensions/templates-and-dag.md) |

## 保留的评审议题

独立任务缺少分镜时的定稿权限、声音和字幕的首版范围仍待确认。审核、付费授权、异常恢复及真实服务接入见[分阶段确认清单](docs/architecture.md#52-分阶段确认清单)。Benchmark 独立跟踪。
