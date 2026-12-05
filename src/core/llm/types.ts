/**
 * Normalized chat/stream types shared by every provider adapter.
 * Adapters translate these to and from each provider's wire format.
 */

/**
 * BYOK providers are grouped by the endpoint they expose:
 *   chat_completions → POST <base>/chat/completions (OpenAI-compatible: OpenAI,
 *                      OpenRouter, Groq, LM Studio, Ollama, vLLM, gateways…)
 *   responses        → POST <base>/responses (OpenAI Responses API)
 *   anthropic        → POST <base>/v1/messages (Anthropic Messages API)
 */
export type ProviderId = 'chat_completions' | 'responses' | 'anthropic'

/**
 * Hard ceiling for one streamed LLM request. Normal turns finish in seconds;
 * past this the provider (or the network) is hung, and the turn must fail
 * instead of spinning forever.
 */
export const LLM_TIMEOUT_MS = 300_000

/**
 * Longest silence tolerated on an open request — no response headers, or no
 * body bytes once streaming. Providers send keep-alives or tokens well within
 * this even while a reasoning model thinks; a connection quiet this long is
 * dead, and waiting out the whole hard cap only bills and blocks the turn.
 */
export const LLM_IDLE_TIMEOUT_MS = 90_000

/**
 * Longest silence tolerated BETWEEN ANSWER PAYLOADS — data: events actually
 * delivered to the consumer. The idle window above counts bytes, so a provider
 * that keeps the line warm with keep-alive comments while its answer died
 * resets it forever and the turn waits out the whole hard cap on a frozen
 * screen (seen in the field: 146 chunks, then 66 s of pings, then silence).
 * Keep-alives prove the socket is open, not that the provider is answering —
 * nothing new after this window means the answer stopped, and the stream is
 * aborted as a stall.
 *
 * Why 60 s and not 90: it must stay strictly under the byte window, or a
 * keep-alive-only stream would trip the byte timer first with the wrong
 * message — 60 leaves the byte window a clear margin while the payload window
 * owns the keep-alive case, and 300 s is far past patient. 60 s is also wide
 * enough for a healthy stream's longest real gap: thinking, tool arguments
 * and usage chunks all flow as payloads and reset it. A provider whose shape
 * can legitimately run payload-silent for minutes while reasoning has the
 * window disabled per request (see canStreamPayloadSilent), and callers can
 * override it where the stream is opened (ChatRequest.payloadIdleTimeoutMs,
 * OpenStreamOptions/SseOptions.payloadIdleMs).
 */
export const LLM_PAYLOAD_IDLE_TIMEOUT_MS = 60_000

export interface LLMConfig {
  provider: ProviderId
  /** BYOK key — never logged, never sent anywhere but the provider itself. */
  apiKey?: string
  /** Overrides the provider default base URL (e.g. OpenRouter, Ollama). */
  baseUrl?: string
  model: string
  temperature?: number
  /**
   * Reasoning/thinking depth, provider-agnostic. Adapters map it to their own
   * knob (reasoning_effort, extended-thinking budget, …) on models that
   * advertise one and stay silent where the backend has none — most screen
   * generation is mechanical transcription, so the default leaves it unset
   * and the engine escalates only its corrective round.
   */
  reasoning?: 'none' | 'low' | 'medium' | 'high'
  /**
   * Visible output budget per response (Anthropic's required max_tokens; the
   * thinking budget is added on top). Unset uses the adapter default, always
   * clamped to what the model can emit.
   */
  maxOutputTokens?: number
}

/**
 * Whether a BYOK key must still be entered for this config.
 *
 * A same-origin base URL (leading `/`) goes through the dev proxy, which may
 * inject the key itself — otherwise parse the URL and match loopback hosts by
 * *hostname*, never by substring (an unanchored `localhost` test also matched
 * `https://localhost.evil.com` and `https://evil.com/?x=localhost`).
 */
export function needsApiKey(config: Pick<LLMConfig, 'apiKey' | 'baseUrl'>): boolean {
  if (config.apiKey) return false
  const raw = config.baseUrl ?? ''
  if (raw.startsWith('/')) return false // dev proxy injects the key
  try {
    const h = new URL(raw).hostname
    return h !== 'localhost' && h !== '127.0.0.1' && h !== '[::1]'
  } catch {
    return true // not parseable as absolute URL and not a proxy path
  }
}

export interface ToolCall {
  id: string
  name: string
  /** Accumulated JSON argument text (may be partial while streaming). */
  args: string
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  /** assistant: emitted tool calls. */
  toolCalls?: ToolCall[]
  /** tool: which call this result answers, and its original tool name. */
  toolCallId?: string
  toolName?: string
  /**
   * assistant: provider-specific content blocks that must be replayed
   * verbatim (Anthropic thinking / redacted_thinking with their signatures).
   * Opaque to everything but the adapter that produced them — never edit,
   * trim or reorder; other adapters ignore them.
   */
  providerBlocks?: unknown[]
}

export interface ToolDef {
  name: string
  description: string
  /** JSON Schema for arguments. */
  parameters: Record<string, unknown>
}

export type StreamDelta =
  | { type: 'text'; text: string }
  | { type: 'tool_call_start'; id: string; name: string }
  | { type: 'tool_call_args'; id: string; argsDelta: string }
  | { type: 'tool_call_end'; id: string }
  /**
   * The response ended. `truncated` is true when the provider stopped on its
   * output-token limit (Anthropic stop_reason max_tokens, OpenAI
   * finish_reason length, Responses incomplete/max_output_tokens) — any tool
   * call still open at that point is cut off, not finished.
   */
  | { type: 'done'; truncated?: boolean }
  | { type: 'error'; message: string }
  /**
   * Token accounting for ONE HTTP response — each adapter call is its own
   * response, and the values are that response's totals so far (cumulative
   * within it, never across calls). `prompt` includes cached input tokens;
   * `cached` is the part of `prompt` served from the provider's prompt cache.
   */
  | { type: 'usage'; usage: TokenUsage }
  /**
   * Opaque blocks the assistant message must carry for a faithful replay
   * (see ChatMessage.providerBlocks) — the full list for this response,
   * emitted once before `done`.
   */
  | { type: 'provider_blocks'; blocks: unknown[] }

export interface TokenUsage {
  prompt?: number
  completion?: number
  total?: number
  cached?: number
}

export interface ChatRequest {
  /**
   * The FIRST system message is the stable, cacheable prefix (rules, registry,
   * app description — identical across turns of one session); any later
   * system messages are volatile context sent after it, outside the cache
   * breakpoint.
   */
  messages: ChatMessage[]
  tools?: ToolDef[]
  temperature?: number
  /** Caller cancellation (superseded turn, cancelled background build). */
  signal?: AbortSignal
  /** Stable per-domino prompt-cache routing key (sent where the provider takes one). */
  cacheKey?: string
  /**
   * Shorten the silence window for THIS request (background builds use a
   * tighter one than a user turn, see PREGEN_IDLE_TIMEOUT_MS). Unset: the
   * adapter's default (LLM_IDLE_TIMEOUT_MS).
   */
  idleTimeoutMs?: number
  /**
   * Override the answer-payload window for THIS request (see
   * LLM_PAYLOAD_IDLE_TIMEOUT_MS). Adapters ignore it where the model's shape
   * can legitimately run payload-silent (canStreamPayloadSilent): there the
   * window is off regardless, because no caller timeout makes a silent
   * reasoning stream honest.
   */
  payloadIdleTimeoutMs?: number
}

export interface LLMAdapter {
  /** Streams normalized deltas; throws on transport/provider errors. */
  chat(req: ChatRequest): AsyncIterable<StreamDelta>
}

export const PROVIDER_META: Record<
  ProviderId,
  {
    /** i18n key: core has no UI language, the renderer translates the label. */
    labelKey: string
    endpoint: string
    defaultBaseUrl: string
    defaultModel: string
    keyHint: string
    noteKey: string
  }
> = {
  chat_completions: {
    labelKey: 'set.providerChat',
    endpoint: '/chat/completions',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    keyHint: 'sk-...',
    noteKey: 'set.providerChatNote'
  },
  responses: {
    labelKey: 'set.providerResponses',
    endpoint: '/responses',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    keyHint: 'sk-...',
    noteKey: 'set.providerResponsesNote'
  },
  anthropic: {
    labelKey: 'set.providerAnthropic',
    endpoint: '/v1/messages',
    defaultBaseUrl: 'https://api.anthropic.com',
    defaultModel: 'claude-sonnet-4-5',
    keyHint: 'sk-ant-...',
    noteKey: 'set.providerAnthropicNote'
  }
}
