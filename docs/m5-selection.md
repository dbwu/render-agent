# M5 · 自动选用、选段和单镜重做

本版不设人工审核、审批人或待审状态。④编排模块收到⑥已归档且能读出视频帧的候选后，自动选用该候选的全段。不会评价画面质量。所有镜头均有选段后进入 `ready_to_compose`。此状态表示选段清单齐全，尚未执行 M6 裁剪、转码、拼接或交付。

## 接口

沿用 [M4 的配置及 Bearer 令牌](m4-generation.md)。以下路径均相对 `/v1/render/tasks/{task_id}`。所有写操作以当前 revision、任务 seq 和目标 attempt_id 为准。先查清单获取 seq，写入后刷新，过期写入返回 409。生成期间只读。历史输入版本只读。

| 方法及相对路径 | 语义 |
| --- | --- |
| GET /generations?revision=1 | 按镜头、尝试序号列出候选。attempt_id 是版本标识，attempt_no 从 1 开始。重做记录含 parent_attempt_id。相同文件摘要也可能对应不同尝试 |
| GET /selections?revision=1 | 按计划顺序返回清单。selected 含素材、实际 Prompt、版本和源帧区间，缺选返回 null |
| GET /shots/{shot_id}/video?revision=1 | 读取当前选用的完整源文件，缺选返回 404。加 attempt_id 可读取指定历史候选，包括已退回的版本 |
| POST /shots/{shot_id}/select | 改选未退回的成功候选，或调整当前选段。省略 source_range 恢复全段 |
| POST /shots/{shot_id}/reject | 必填 reason，退回指定成功候选并保留原因。该版本不可再选。若它正被选用，仅清空本镜选段，状态变为 needs_selection |
| POST /shots/{shot_id}/regenerate | 新的 authorization_id 只允许一次单镜生成，可用 prompt 替换本次生成文字。返回 202 与新 attempt_id，相同请求重投返回 200 和原编号。相同授权改内容返回 409 |

### 选段

例如对 96 帧原片取第 12 至 83 帧，提交左闭右开的区间。起点从 0 计，必须满足 0 ≤ start < end ≤ FFprobe 实测视频帧数。空区间、负数、非整数和越界返回 400。planned_range 是 M2 的成片目标区间，source_range 是该版本原片的帧区间。二者可能时长不同，[M6](m6-delivery.md)按实际选段重建时间轴并核对帧率与成片规格。

```json
{"revision":1,"seq":8,"attempt_id":"a817e953-f46d-470b-9c56-000000000002","source_range":[12,84]}
```

### 退回与局部重做

退回、改选、选段均不调用模型。下例依次退回并重做同一镜头。示例编号仅作说明，实际请求使用查询值。退回后必须刷新 seq。

```json
{"revision":1,"seq":9,"attempt_id":"a817e953-f46d-470b-9c56-000000000002","reason":"主体出画过早"}
```

下列请求会触发一次付费生成，需要独立的费用授权编号。可直接以现有候选为基础生成另一版，无需先退回。当前版本仅允许替换单镜文字，沿用原请求的时长、分辨率、画幅及音频设置。改变分镜边界或跨镜约束应走新 revision。

```json
{"revision":1,"seq":10,"attempt_id":"a817e953-f46d-470b-9c56-000000000002","authorization_id":"approved-redo-02","prompt":"保持侧面跟拍，主体全程完整入画。"}
```

④只登记该镜的新尝试。成功后自动选新片全段，旧源区间不套用到新片。失败保留原选用记录（已退回则仍缺选），可改选其他可用候选或另获授权重试。同一任务一次只执行一轮生成。结果未知时沿用 M4 的查证流程。不会自动重做相邻镜头。

## 升级与测试

外部 PostgreSQL 在 003 之后执行 [004.sql](../schemas/render-service/changelog/004.sql)。PGlite 启动时自动迁移。历史 awaiting_review 任务转为 needs_selection，旧候选保留原编号。首次显式选用旧档时从文件读取实际帧数，避免把包数当帧数。升级前备份数据库及视频目录。

运行 `npm run build` 和 `npm test`。测试用本地模拟网关与真实 MP4，检查三镜只重做中镜、选段复用、历史回选、并发重投、失败恢复、旧库升级及版本隔离。
