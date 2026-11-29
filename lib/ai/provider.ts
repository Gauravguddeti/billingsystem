import Groq from 'groq-sdk';
import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from 'groq-sdk/resources/chat/completions';

/**
 * Modular AI provider interface so Groq can be swapped cleanly in the future
 * without rewriting chat orchestration or tool executors.
 */
export interface AiToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface AiCompletionResult {
  content: string;
  toolCalls: AiToolCall[];
}

export interface AiProvider {
  readonly name: string;
  readonly model: string;
  streamChatCompletion(params: {
    messages: ChatCompletionMessageParam[];
    tools?: ChatCompletionTool[];
    temperature?: number;
    maxTokens?: number;
    signal?: AbortSignal;
    onToken?: (delta: string) => void;
  }): Promise<AiCompletionResult>;
}

const DEFAULT_GROQ_MODEL = 'openai/gpt-oss-120b';
const FALLBACK_GROQ_MODELS = ['openai/gpt-oss-20b', 'qwen/qwen3.8-27b'];
const DEFAULT_TIMEOUT_MS = 35_000;

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class GroqAiProvider implements AiProvider {
  readonly name = 'groq';
  readonly model: string;
  private readonly client: Groq;

  constructor(apiKey?: string, model?: string) {
    const resolvedKey = apiKey || process.env.GROQ_API_KEY;
    if (!resolvedKey) {
      throw new Error('GROQ_API_KEY is not configured on the server');
    }
    this.model = model || process.env.GROQ_MODEL || DEFAULT_GROQ_MODEL;
    this.client = new Groq({
      apiKey: resolvedKey,
      timeout: DEFAULT_TIMEOUT_MS,
      maxRetries: 0,
    });
  }

  private async runModelStream({
    modelId,
    messages,
    tools,
    temperature,
    maxTokens,
    signal,
    onToken,
  }: {
    modelId: string;
    messages: ChatCompletionMessageParam[];
    tools?: ChatCompletionTool[];
    temperature: number;
    maxTokens: number;
    signal?: AbortSignal;
    onToken?: (delta: string) => void;
  }): Promise<AiCompletionResult> {
    const stream = await this.client.chat.completions.create(
      {
        model: modelId,
        messages,
        tools: tools && tools.length > 0 ? tools : undefined,
        tool_choice: tools && tools.length > 0 ? 'auto' : undefined,
        temperature,
        max_tokens: maxTokens,
        stream: true,
      },
      { signal }
    );

    let content = '';
    const toolMap = new Map<number, { id: string; name: string; arguments: string }>();

    for await (const chunk of stream) {
      const choice = chunk.choices?.[0];
      if (!choice) continue;

      const delta = choice.delta;
      if (delta?.content) {
        content += delta.content;
        onToken?.(delta.content);
      }

      if (Array.isArray(delta?.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = tc.index ?? 0;
          const existing = toolMap.get(idx) || { id: '', name: '', arguments: '' };
          if (tc.id) existing.id = tc.id;
          if (tc.function?.name) existing.name += tc.function.name;
          if (tc.function?.arguments) existing.arguments += tc.function.arguments;
          toolMap.set(idx, existing);
        }
      }
    }

    const toolCalls: AiToolCall[] = Array.from(toolMap.entries())
      .sort(([a], [b]) => a - b)
      .map(([, v], idx) => ({
        id: v.id || `call_${idx}_${Date.now()}`,
        name: v.name.trim(),
        arguments: v.arguments.trim() || '{}',
      }))
      .filter((tc) => tc.name.length > 0);

    return { content, toolCalls };
  }

  async streamChatCompletion({
    messages,
    tools,
    temperature = 0.2,
    maxTokens = 700,
    signal,
    onToken,
  }: {
    messages: ChatCompletionMessageParam[];
    tools?: ChatCompletionTool[];
    temperature?: number;
    maxTokens?: number;
    signal?: AbortSignal;
    onToken?: (delta: string) => void;
  }): Promise<AiCompletionResult> {
    const candidates = [
      this.model,
      ...FALLBACK_GROQ_MODELS.filter((m) => m !== this.model),
    ];

    let lastErr: unknown = null;
    let minRetryAfterSec = 60;

    // Pass 1: try each model once without waiting
    for (const candidateModel of candidates) {
      const safeMaxTokens = candidateModel.includes('qwen') ? Math.min(maxTokens, 512) : maxTokens;
      try {
        return await this.runModelStream({
          modelId: candidateModel,
          messages,
          tools,
          temperature,
          maxTokens: safeMaxTokens,
          signal,
          onToken,
        });
      } catch (err) {
        lastErr = err;
        if (signal?.aborted) throw err;

        const errObj = err as {
          status?: number;
          headers?: Headers;
          error?: { code?: string; status_code?: number; failed_generation?: string };
        };
        const status = Number(errObj?.status || errObj?.error?.status_code || 0);
        const errCode = errObj?.error?.code;

        // Recover valid JSON tool calls when a model fails strict schema checking on optional nulls
        if (errCode === 'tool_use_failed' && errObj.error?.failed_generation && tools?.length) {
          try {
            const parsed = JSON.parse(errObj.error.failed_generation) as {
              name?: string;
              arguments?: unknown;
            };
            if (
              parsed?.name &&
              tools.some((t) => t.type === 'function' && t.function?.name === parsed.name)
            ) {
              const serializedArgs =
                typeof parsed.arguments === 'string'
                  ? parsed.arguments
                  : JSON.stringify(parsed.arguments ?? {});
              return {
                content: '',
                toolCalls: [
                  {
                    id: `rec_${Date.now()}`,
                    name: parsed.name,
                    arguments: serializedArgs,
                  },
                ],
              };
            }
          } catch {
            // Fall through to model fallback retry
          }
        }

        const retryHeader = errObj?.headers?.get?.('retry-after');
        const retrySec = retryHeader ? Number(retryHeader) : NaN;
        if (status === 429 && Number.isFinite(retrySec) && retrySec > 0) {
          minRetryAfterSec = Math.min(minRetryAfterSec, retrySec);
        }

        const isRetriable =
          status === 404 || status === 429 || status === 503 || errCode === 'tool_use_failed';
        if (!isRetriable) throw err;
      }
    }

    // Pass 2: if all models hit temporary TPM rate limit, honor short retry-after backoff once
    if (minRetryAfterSec <= 20) {
      await sleepWithSignal((minRetryAfterSec + 0.8) * 1000, signal);
      for (const candidateModel of candidates) {
        const safeMaxTokens = candidateModel.includes('qwen') ? Math.min(maxTokens, 512) : maxTokens;
        try {
          return await this.runModelStream({
            modelId: candidateModel,
            messages,
            tools,
            temperature,
            maxTokens: safeMaxTokens,
            signal,
            onToken,
          });
        } catch (err) {
          lastErr = err;
          const status = Number((err as { status?: number })?.status || 0);
          if (status !== 404 && status !== 429 && status !== 503) throw err;
        }
      }
    }

    throw lastErr;
  }
}

export function createAiProvider(): AiProvider {
  return new GroqAiProvider();
}
