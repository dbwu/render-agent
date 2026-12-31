import { candidate, type Infer } from '../../agent/planning.js';
import { optimize } from '../strategy/prompt.js';
import { Problem, type Submission } from '../task/input.js';

export interface Issue {
  code: string;
  reason: string;
  next_action: string;
  shot_id?: string;
}
type Part = {
  id: string;
  source: string;
  seconds?: number;
  refinement?: string;
  checks?: string[];
};
const seconds = (s: string) =>
  [...s.matchAll(/(\d+(?:\.\d+)?)\s*(?:秒|s\b)/gi)].map((m) => Number(m[1]));
const totalPattern =
  /(?:^\s*|总时长|全片|共计|共)\s*(\d+(?:\.\d+)?)\s*(?:秒|s\b)[，,；;、 ]*/i;
const cleanContext = (s: string) => s.replace(totalPattern, '').trim();
const marker =
  /第[一二三四五六七八九十百\d]+(?:个)?镜(?:头)?|镜头\s*[一二三四五六七八九十\d]+|最后一镜(?:头)?/g;

function split(source: string) {
  const starts = [...source.matchAll(marker)].map((m) => m.index);
  if (starts.length && !source.slice(starts.at(-1)).includes('最后一镜')) {
    const end = source.lastIndexOf('最后');
    if (
      end > starts.at(-1)! &&
      /[，。；,;\n]/.test(source[end - 1]!) &&
      !/^最后\s*[\d一二三四五六七八九十]/.test(source.slice(end)) &&
      seconds(source.slice(end)).length === 1 &&
      !source.slice(starts.at(-1)!, end).includes('一镜到底')
    )
      starts.push(end);
  }
  const context = starts.length ? source.slice(0, starts[0]) : '';
  const parts = (starts.length ? starts : [0]).map((start, i) => ({
    id: 'S' + (i + 1),
    source: source.slice(start, starts[i + 1]),
  }));
  return { context, parts };
}

export async function plan(
  input: Submission,
  infer?: Infer,
  profile = 'TEXT@1',
) {
  const full = input.full_prompt ?? '';
  const issues: Issue[] = [];
  const issue = (code: string, reason: string, shot_id?: string) =>
    issues.push({
      code,
      reason,
      shot_id,
      next_action: '确认要求后提交完整修订版',
    });
  const { fps, size_px } = input.output ?? {};
  let context = '',
    parts: Part[],
    method: 'direct' | 'rules' | 'pi';
  if (input.shots) {
    method = 'direct';
    parts = input.shots.map((s) => ({
      id: s.id!,
      source: s.prompt,
      seconds: s.duration_seconds,
    }));
    const marked = split(full);
    context = marked.context || (!full.match(marker) ? full : '');
    if (full.match(marker) || (/一镜到底/.test(context) && parts.length > 1)) {
      if (
        marked.parts.length !== parts.length ||
        (/一镜到底/.test(context) && parts.length > 1)
      )
        issue('CONFLICTING_REQUIREMENTS', '整片文字与逐镜边界不一致');
      else if (
        marked.parts.some((s, i) => !s.source.includes(parts[i]!.source))
      )
        issue('CONFLICTING_REQUIREMENTS', '请确认整片分镜与逐镜原文一致');
    }
  } else if (infer && (infer.optimizeMarked || !full.match(marker))) {
    method = 'pi';
    if (full.length > 32000) throw new Problem(400, 'PI_INPUT_TOO_LONG');
    const raw = await infer(full);
    try {
      const draft = candidate.parse(
        JSON.parse(
          raw
            .trim()
            .replace(/^```(?:json)?\s*/i, '')
            .replace(/\s*```$/, ''),
        ),
      );
      context = draft.context;
      if (context + draft.shots.map((s) => s.source).join('') !== full)
        throw Error();
      if (full.match(marker)) {
        const marked = split(full);
        if (
          context !== marked.context ||
          draft.shots.length !== marked.parts.length ||
          draft.shots.some((s, i) => s.source !== marked.parts[i]!.source)
        )
          throw Error();
      }
      parts = draft.shots.map((s, i) => {
        if (
          s.duration_seconds !== null &&
          !seconds(s.source).includes(s.duration_seconds)
        )
          throw Error();
        return {
          id: 'S' + (i + 1),
          source: s.source,
          seconds: s.duration_seconds ?? undefined,
          refinement: s.refinement,
          checks: s.checks,
        };
      });
      for (const question of draft.questions)
        issue('CONFIRM_REQUIREMENTS', question);
    } catch {
      throw new Problem(502, 'INVALID_PI_OUTPUT');
    }
  } else {
    method = 'rules';
    ({ context, parts } = split(full));
    if (parts.length === 1 && !full.match(marker) && seconds(full).length > 1)
      issue('CONFIRM_REQUIREMENTS', '需要明确镜头切点或配置 Pi 解析自由文本');
  }
  if (method !== 'direct' && parts.length > 1 && /一镜到底/.test(context))
    issue('CONFLICTING_REQUIREMENTS', '全片要求一镜到底，需确认镜头边界');
  if (parts.length > 100 || context.length * parts.length > 1000000)
    throw new Problem(400, 'PLAN_TOO_LARGE');
  if (!fps || !size_px) issue('MISSING_OUTPUT', '请确认帧率与输出尺寸');
  if (
    /参考图|首尾帧|(?:按照|根据|参考|还原)图\s*\d|上传的视频/.test(
      [full, ...parts.map((p) => p.source)].join('\n'),
    )
  )
    issue('UNSUPPORTED_INPUT', '纯文字规划不支持外部参考素材');
  const common = cleanContext(context);
  let cursor: number | null = 0;
  let total = 0;
  const drafts = parts.map((p) => {
    const times = seconds(p.source);
    const header = p.source.match(
      /^(?:第[一二三四五六七八九十百\d]+(?:个)?镜(?:头)?|镜头\s*[一二三四五六七八九十\d]+|最后一镜(?:头)?)?[：:、 ]*(?:时长|共)?\s*(\d+(?:\.\d+)?)\s*(?:秒|s\b)/i,
    );
    const declared = header
      ? Number(header[1])
      : times.length === 1 &&
          !/(?:前|最后|首|随后|第)\s*\d+(?:\.\d+)?\s*秒/.test(p.source)
        ? times[0]
        : undefined;
    const duration =
      p.seconds ??
      declared ??
      (parts.length === 1 ? input.output?.duration_seconds : undefined);
    if (!duration) issue('MISSING_TIMING', '请确认镜头时长', p.id);
    if (p.seconds && declared && p.seconds !== declared)
      issue('TIMING_CONFLICT', '文字与所填镜头时长不一致', p.id);
    if (
      duration &&
      profile === 'mh3Cinema' &&
      (!Number.isInteger(duration) || duration < 4 || duration > 15)
    )
      issue(
        'UNSUPPORTED_OUTPUT',
        'H3 单段只支持 4–15 整秒，请确认生成与取段方案',
        p.id,
      );
    const windows =
      header || /\d+(?:\.\d+)?\s*秒一镜到底/.test(p.source)
        ? times.slice(1)
        : times;
    if (
      duration &&
      /依次|不重叠|随后/.test(p.source) &&
      windows.length > 1 &&
      windows.reduce((a, b) => a + b, 0) > duration + 1e-7
    )
      issue('TIMING_CONFLICT', '顺序动作超出镜头时长', p.id);
    const frames = duration && fps ? duration * fps : 0;
    const count = Math.round(frames);
    const valid =
      count > 0 &&
      Math.abs(count - frames) < 1e-7 &&
      Number.isSafeInteger(count + (cursor ?? 0));
    if (duration && fps && !valid)
      issue('TIMING_CONFLICT', '时长无法换算为有效整帧', p.id);
    const range = cursor !== null && valid ? [cursor, cursor + count] : null;
    cursor = range ? range[1]! : null;
    total += duration ?? 0;
    const body = p.source
      .replace(
        /^(?:第[一二三四五六七八九十百\d]+(?:个)?镜(?:头)?|镜头\s*[一二三四五六七八九十\d]+|最后一镜(?:头)?)[：:、 ]*/,
        '',
      )
      .trim();
    if (
      !body.replace(/\d+(?:\.\d+)?\s*(?:秒|s\b)/gi, '').match(/[\p{L}\p{N}]/u)
    )
      issue('MISSING_PROMPT', '镜头内容为空', p.id);
    const prompt = optimize(
      method === 'direct' ? p.source : body,
      common,
      p.refinement,
    );
    if (prompt.length > 64000) throw new Problem(400, 'PROMPT_TOO_LONG');
    return {
      id: p.id,
      source_prompt: p.source,
      prompt,
      duration_seconds: duration,
      range,
      review: { checks: p.checks ?? [] },
    };
  });
  const target = input.output?.duration_seconds;
  const explicitTotal = context.match(totalPattern);
  if (
    drafts.every((s) => s.duration_seconds) &&
    [target, explicitTotal ? Number(explicitTotal[1]) : undefined].some(
      (t) => t !== undefined && Math.abs(t - total) > 1e-7,
    )
  )
    issue('TIMING_CONFLICT', '镜头时长之和与整片要求不一致');
  return {
    plan_ref: input.task_id + '@' + input.revision,
    project_id: input.project_id,
    task_id: input.task_id,
    revision: input.revision,
    method,
    model_profile: profile,
    full_prompt: full || drafts.map((s) => s.prompt).join('\n'),
    output: { fps, size_px, frames: cursor },
    issues,
    shots: drafts.map((s) =>
      issues.length
        ? { ...s, action: 'hold' as const }
        : {
            ...s,
            action: 'generate' as const,
            request: {
              model_profile: profile,
              purpose: 'production_candidate',
              prompt: s.prompt,
              duration_seconds: s.duration_seconds,
              fps,
              size_px,
            },
          },
    ),
  };
}
export type RenderPlan = Awaited<ReturnType<typeof plan>>;
