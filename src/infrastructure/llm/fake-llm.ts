import { ChatMessage, LlmProvider, LlmReply, ToolCall } from '../../domain/agent';
import { formatMinor } from '../../domain/money';
import { Scorecard } from '../../domain/scoring';

let counter = 0;
const call = (name: string, args: unknown): ToolCall => ({
  id: `call_${++counter}`,
  name,
  arguments: JSON.stringify(args),
});

const toolResult = (messages: ChatMessage[], name: string): unknown => {
  const m = messages.find((x) => x.role === 'tool' && x.name === name);
  return m?.content ? JSON.parse(m.content) : undefined;
};

export function rationaleFrom(card: Scorecard): string {
  const [best, second] = card.ranked;
  if (!best) return '';
  const parts = [
    `${best.supplierName} ranks first with ${best.score.toFixed(1)}/100: total ${formatMinor(best.totalMinor)}, lead time ${best.leadTimeDays} days, payment terms ${best.paymentTermsDays} days, reliability ${(best.components.reliability * 100).toFixed(0)}%${best.hasHistory ? '' : ' (no delivery history yet, neutral value used)'}.`,
  ];
  if (second) {
    const delta = ((second.totalMinor - best.totalMinor) / best.totalMinor) * 100;
    parts.push(
      `Runner-up ${second.supplierName} scores ${second.score.toFixed(1)} at ${formatMinor(second.totalMinor)} (${delta >= 0 ? '+' : ''}${delta.toFixed(1)}% vs the winner).`,
    );
  }
  if (card.disqualified.length > 0) {
    parts.push(
      `Disqualified: ${card.disqualified.map((d) => `${d.supplierName} (${d.reasons.join('; ')})`).join(', ')}.`,
    );
  }
  return parts.join(' ');
}

/**
 * Deterministic stand-in for an LLM, used in tests and in the no-key demo. It drives the SAME tool-calling loop
 * as a real model: it reads tool results from the conversation and decides the next call from them.
 */
export class FakeLlmProvider implements LlmProvider {
  readonly name = 'fake-deterministic';

  async chat(messages: ChatMessage[]): Promise<LlmReply> {
    const rfq = toolResult(messages, 'get_rfq');
    const quotes = toolResult(messages, 'list_quotes') as { supplierId: string }[] | undefined;
    const history = toolResult(messages, 'get_supplier_history');
    const card = toolResult(messages, 'compute_scorecard') as Scorecard | undefined;
    const proposed = toolResult(messages, 'propose_po_draft') as
      { number: number; totalMinor: number } | undefined;

    if (!rfq || !quotes)
      return { content: null, toolCalls: [call('get_rfq', {}), call('list_quotes', {})] };
    if (!history) {
      return {
        content: null,
        toolCalls: [call('get_supplier_history', { supplierIds: quotes.map((q) => q.supplierId) })],
      };
    }
    if (!card) return { content: null, toolCalls: [call('compute_scorecard', {})] };
    const best = card.ranked[0];
    if (!best) {
      return {
        content: `No quote is eligible (${card.disqualified.length} disqualified). Nothing was proposed: invite more suppliers or extend the RFQ.`,
        toolCalls: [],
      };
    }
    if (!proposed) {
      return {
        content: null,
        toolCalls: [
          call('propose_po_draft', { supplierId: best.supplierId, rationale: rationaleFrom(card) }),
        ],
      };
    }
    return {
      content: `Drafted PO #${proposed.number} for ${best.supplierName} (${formatMinor(proposed.totalMinor)}). It is only a draft: submit it for approval to continue.`,
      toolCalls: [],
    };
  }
}
