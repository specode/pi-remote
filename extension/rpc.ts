// 用扩展 API 实现 pi-remote 用到的那部分 RPC 命令，并把扩展事件转换成 RPC 事件的形状。
// 这样 pi-remote 服务端可以把终端里的 pi 当成一个普通 RPC 宿主处理。
import { randomUUID } from 'node:crypto';

type R = Record<string, any>;
const ALL_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'];

/** 宿主侧状态：命令处理需要读写的部分。 */
export interface BridgeState {
  pi: any;
  ctx: any;
  queue: QueueTracker;
  compacting: boolean;
  askResults: Map<string, (r: R) => void>;
  requestReload(): void;
}

export function messageText(content: unknown) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text')
    .map((b) => b.text)
    .join('\n');
}

/** 跟踪排队消息。扩展收不到 Pi 的 queue_update，只能从 input 和随后的 user 消息推断。 */
export class QueueTracker {
  steering: string[] = [];
  followUp: string[] = [];
  get size() {
    return this.steering.length + this.followUp.length;
  }
  add(kind: 'steer' | 'followUp', text: string) {
    (kind === 'steer' ? this.steering : this.followUp).push(text);
  }
  /** 一条排队的消息被投递了；返回队列是否变化。 */
  consume(text: string) {
    for (const list of [this.steering, this.followUp]) {
      const i = list.indexOf(text);
      if (i >= 0) {
        list.splice(i, 1);
        return true;
      }
    }
    return false;
  }
  clear() {
    const changed = this.size > 0;
    this.steering = [];
    this.followUp = [];
    return changed;
  }
  event() {
    return { type: 'queue_update', steering: [...this.steering], followUp: [...this.followUp] };
  }
}

function stripPartial(e: R) {
  if (!e || typeof e !== 'object') return e;
  if (e.type === 'toolcall_start') {
    const call = e.partial?.content?.[e.contentIndex];
    const { partial: _p, ...rest } = e;
    return { ...rest, id: call?.id, toolName: call?.name };
  }
  if ('partial' in e) {
    const { partial: _p, ...rest } = e;
    return rest;
  }
  return e;
}

/** 扩展事件 -> RPC 事件；返回 null 表示不转发。 */
export function toWireEvent(ev: R): R | null {
  switch (ev.type) {
    case 'message_update':
      // 与 RPC 模式一致：只发增量，不带累计的 message
      return { type: 'message_update', usage: ev.message?.usage, assistantMessageEvent: stripPartial(ev.assistantMessageEvent) };
    case 'thinking_level_select':
      return { type: 'thinking_level_changed', level: ev.level };
    case 'model_select':
      return { type: 'model_changed', model: ev.model };
    case 'session_before_compact':
      return { type: 'compaction_start', reason: ev.reason };
    case 'session_compact':
      return {
        type: 'compaction_end',
        reason: ev.reason,
        result: { firstKeptEntryId: ev.compactionEntry?.firstKeptEntryId ?? null },
        aborted: false,
        willRetry: !!ev.willRetry,
      };
    case 'session_compact_failed':
      return {
        type: 'compaction_end',
        reason: ev.reason,
        result: undefined,
        aborted: !!ev.aborted,
        willRetry: !!ev.willRetry,
        errorMessage: ev.errorMessage,
      };
    case 'ui_prompt_start':
      return { type: 'host_prompt', active: true, kind: ev.kind, title: ev.title ?? '' };
    case 'ui_prompt_end':
      return { type: 'host_prompt', active: false };
    case 'agent_start':
    case 'agent_settled':
    case 'message_start':
    case 'message_end':
    case 'tool_execution_start':
    case 'tool_execution_update':
    case 'tool_execution_end':
    case 'session_info_changed':
      return ev;
    default:
      return null;
  }
}

function sessionStats(s: BridgeState) {
  const sm = s.ctx.sessionManager;
  let userMessages = 0,
    assistantMessages = 0,
    toolCalls = 0,
    toolResults = 0,
    totalMessages = 0,
    cost = 0;
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  const add = (u: R | undefined) => {
    if (!u) return;
    tokens.input += u.input || 0;
    tokens.output += u.output || 0;
    tokens.cacheRead += u.cacheRead || 0;
    tokens.cacheWrite += u.cacheWrite || 0;
    cost += u.cost?.total || 0;
  };
  for (const e of sm.getEntries()) {
    if (e.type === 'usage') add(e.usage);
    else if ((e.type === 'branch_summary' || e.type === 'compaction') && e.usage) add(e.usage);
    if (e.type !== 'message') continue;
    totalMessages++;
    const m = e.message;
    if (m.role === 'user') userMessages++;
    else if (m.role === 'toolResult') {
      toolResults++;
      add(m.usage);
    } else if (m.role === 'assistant') {
      assistantMessages++;
      if (Array.isArray(m.content)) toolCalls += m.content.filter((c: R) => c.type === 'toolCall').length;
      add(m.usage);
    }
  }
  tokens.total = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
  return {
    sessionFile: sm.getSessionFile(),
    sessionId: sm.getSessionId(),
    userMessages,
    assistantMessages,
    toolCalls,
    toolResults,
    totalMessages,
    tokens,
    cost,
    contextUsage: s.ctx.getContextUsage?.(),
  };
}

function messages(s: BridgeState): R[] {
  return s.ctx.sessionManager.buildSessionProjection().messages;
}

/** 执行一条来自 pi-remote 的命令，返回 RPC 响应的 data；失败时抛出。 */
export async function handleCommand(s: BridgeState, cmd: R): Promise<unknown> {
  const { pi, ctx } = s;
  switch (cmd.type) {
    case 'get_state': {
      const sm = ctx.sessionManager;
      return {
        model: ctx.model,
        thinkingLevel: pi.getThinkingLevel(),
        isStreaming: !ctx.isIdle(),
        isCompacting: s.compacting,
        sessionFile: sm.getSessionFile(),
        sessionId: sm.getSessionId(),
        sessionName: pi.getSessionName(),
        messageCount: messages(s).length,
        pendingMessageCount: s.queue.size,
      };
    }
    case 'get_messages':
      return { messages: messages(s) };
    case 'get_available_models':
      return { models: ctx.modelRegistry.getAvailable() };
    case 'set_model': {
      const model = ctx.modelRegistry
        .getAvailable()
        .find((m: R) => m.provider === cmd.provider && m.id === cmd.modelId);
      if (!model) throw Error(`找不到模型 ${cmd.provider}/${cmd.modelId}`);
      if (!(await pi.setModel(model))) throw Error('该模型的提供商尚未登录');
      return model;
    }
    case 'get_available_thinking_levels': {
      if (!ctx.model) return { levels: ALL_LEVELS };
      try {
        const { getSupportedThinkingLevels } = await import('@earendil-works/pi-ai/compat');
        return { levels: getSupportedThinkingLevels(ctx.model) };
      } catch {
        return { levels: ctx.model.reasoning ? ALL_LEVELS : ['off'] };
      }
    }
    case 'set_thinking_level':
      pi.setThinkingLevel(cmd.level);
      return undefined;
    case 'prompt':
    case 'steer':
    case 'follow_up': {
      if (typeof cmd.message !== 'string') throw Error('message 必须是字符串');
      const images = Array.isArray(cmd.images) ? cmd.images : [];
      const content = images.length ? [{ type: 'text', text: cmd.message }, ...images] : cmd.message;
      const deliverAs =
        cmd.type === 'steer'
          ? 'steer'
          : cmd.type === 'follow_up'
            ? 'followUp'
            : ctx.isIdle()
              ? undefined
              : cmd.streamingBehavior === 'steer'
                ? 'steer'
                : 'followUp';
      // expandPromptTemplates：和在终端里输入一样，支持扩展命令、技能和提示模板
      pi.sendUserMessage(content, { deliverAs, expandPromptTemplates: true });
      return { disposition: deliverAs ? 'queued' : 'started' };
    }
    case 'abort':
      ctx.abort();
      return undefined;
    case 'abort_retry':
      ctx.abort();
      return undefined;
    case 'clear_queue':
      throw Error('电脑终端上的排队消息不能从这里撤回');
    case 'compact':
      return await new Promise((resolve, reject) =>
        ctx.compact({ customInstructions: cmd.customInstructions, onComplete: resolve, onError: reject }),
      );
    case 'set_session_name': {
      const name = typeof cmd.name === 'string' ? cmd.name.trim() : '';
      if (!name) throw Error('会话名称不能为空');
      pi.setSessionName(name);
      return undefined;
    }
    case 'get_commands':
      return {
        commands: pi
          .getCommands()
          .filter((c: R) => c.name !== 'remote')
          .map((c: R) => ({ name: c.name, description: c.description, source: c.source })),
      };
    case 'get_session_stats':
      return sessionStats(s);
    case 'get_last_assistant_text': {
      const last = [...messages(s)].reverse().find((m) => m.role === 'assistant' && messageText(m.content).trim());
      return { text: last ? messageText(last.content) : null };
    }
    case 'reload':
      if (!ctx.isIdle()) throw Error('运行中不能重新加载');
      s.requestReload();
      return undefined;
    case 'ask_answer': {
      const requestId = randomUUID();
      const verdict: R = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          s.askResults.delete(requestId);
          resolve({ ok: false, reason: '提问扩展没有响应（未安装或版本过旧）' });
        }, 5000);
        s.askResults.set(requestId, (r) => {
          clearTimeout(timer);
          s.askResults.delete(requestId);
          resolve(r);
        });
        pi.events.emit('rpiv:ask-user:answer', {
          toolCallId: cmd.toolCallId,
          requestId,
          ...(cmd.answers !== undefined ? { answers: cmd.answers } : {}),
          ...(cmd.globalNote ? { globalNote: cmd.globalNote } : {}),
          ...(cmd.cancel ? { cancel: true } : {}),
        });
      });
      if (!verdict.ok) throw Error(verdict.reason || verdict.code || '回答未被接受');
      return undefined;
    }
    default:
      throw Error('电脑终端不支持命令 ' + cmd.type);
  }
}
