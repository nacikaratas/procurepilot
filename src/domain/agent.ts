// Ports and value types for the sourcing agent. The agent can READ everything it needs and WRITE exactly one thing:
// a purchase-order DRAFT for the RFQ it was started for. It has no tool to approve, issue, send or pay.
import { Minor } from './money';
import { RfqLineRef, Scorecard, SupplierHistory } from './scoring';

export interface ToolCall {
  id: string;
  name: string;
  arguments: string; // raw JSON string, exactly as a model API returns it
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  name?: string;
}

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>; // JSON Schema
}

export interface LlmReply {
  content: string | null;
  toolCalls: ToolCall[];
}

/** Provider-independent chat interface (OpenAI-compatible tool calling; Gemini, Groq and Ollama all speak it). */
export interface LlmProvider {
  readonly name: string;
  chat(messages: ChatMessage[], tools: ToolSpec[]): Promise<LlmReply>;
}

export interface RfqView {
  id: string;
  number: number;
  status: string;
  currency: string;
  dueDate: string;
  department: string;
  justification: string;
  lines: RfqLineRef[];
}

export interface QuoteView {
  supplierId: string;
  supplierName: string;
  supplierActive: boolean;
  leadTimeDays: number;
  paymentTermsDays: number;
  validUntil: string;
  notes: string; // supplier-controlled free text: UNTRUSTED
  prices: Record<string, Minor>;
}

export interface DraftResult {
  poId: string;
  number: number;
  totalMinor: Minor;
  supplierId: string;
}

/** What the agent's tools may touch. Scoped to ONE rfq: there is no rfq id parameter for a model to tamper with. */
export interface AgentDataPort {
  getRfq(): Promise<RfqView>;
  listQuotes(): Promise<QuoteView[]>;
  supplierHistory(supplierIds?: string[]): Promise<SupplierHistory[]>;
  scorecard(): Promise<Scorecard>;
  proposeDraft(supplierId: string, rationale: string): Promise<DraftResult>;
}

export interface AgentStep {
  n: number;
  kind: 'assistant' | 'tool';
  tool?: string;
  args?: unknown;
  status?: 'ok' | 'refused' | 'error';
  result?: unknown;
  text?: string;
  ms?: number;
}

export interface AgentRecommendation {
  supplierId: string | null;
  supplierName: string | null;
  draftPoId: string | null;
  draftPoNumber: number | null;
  totalMinor: Minor | null;
  rationale: string;
  summary: string;
  scorecard: Scorecard | null;
}
