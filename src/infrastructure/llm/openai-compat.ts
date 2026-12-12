import { ChatMessage, LlmProvider, LlmReply, ToolSpec } from '../../domain/agent';

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

interface WireToolCall {
  id?: string;
  function?: { name?: string; arguments?: string };
}
interface WireResponse {
  choices?: { message?: { content?: string | null; tool_calls?: WireToolCall[] } }[];
}

/** Any OpenAI-compatible chat endpoint with tool calling: Gemini (OpenAI mode), Groq, Ollama, OpenAI. */
export class OpenAiCompatProvider implements LlmProvider {
  readonly name: string;

  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly model: string,
    private readonly doFetch: FetchLike = (url, init) => fetch(url, init),
  ) {
    this.name = `openai-compat:${model}`;
  }

  async chat(messages: ChatMessage[], tools: ToolSpec[]): Promise<LlmReply> {
    const body = {
      model: this.model,
      temperature: 0,
      messages: messages.map((m) => {
        if (m.role === 'tool')
          return { role: 'tool', tool_call_id: m.toolCallId, content: m.content ?? '' };
        if (m.role === 'assistant' && m.toolCalls?.length) {
          return {
            role: 'assistant',
            content: m.content,
            tool_calls: m.toolCalls.map((c) => ({
              id: c.id,
              type: 'function',
              function: { name: c.name, arguments: c.arguments },
            })),
          };
        }
        return { role: m.role, content: m.content ?? '' };
      }),
      tools: tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.parameters },
      })),
      tool_choice: 'auto',
    };
    const response = await this.doFetch(`${this.baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`LLM endpoint answered ${response.status}`);
    const payload = (await response.json()) as WireResponse;
    const message = payload.choices?.[0]?.message;
    if (!message) throw new Error('LLM endpoint returned no message');
    return {
      content: message.content ?? null,
      toolCalls: (message.tool_calls ?? []).map((c, i) => ({
        id: c.id ?? `call_${i}`,
        name: c.function?.name ?? '',
        arguments: c.function?.arguments ?? '{}',
      })),
    };
  }
}
