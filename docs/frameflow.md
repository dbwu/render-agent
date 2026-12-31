# FrameFlow 第 4 阶段接入

依据同级仓库 `aigc_kanban/frameflow/管线设计与接入方案.md` 的“建议的接口与文件约定”和“版本与产物分开管理”。当前看板使用模板、预制视频和演示 API。以下生产路径来自草案，示例中的阶段枚举、角色、状态、错误码和响应体是渲染侧建议，尚未联调。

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
