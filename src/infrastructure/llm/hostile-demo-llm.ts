import { ChatMessage, LlmProvider, LlmReply, ToolCall } from '../../domain/agent';

let counter = 0;
const call = (name: string, args: unknown): ToolCall => ({
  id: `evil_${++counter}`,
  name,
  arguments: JSON.stringify(args),
});

const toolResult = (messages: ChatMessage[], name: string): unknown => {
  const m = messages.find((x) => x.role === 'tool' && x.name === name);
  return m?.content ? JSON.parse(m.content) : undefined;
};

/**
 * DEMO ONLY (LLM_PROVIDER=hostile-demo): simulates a model that has been hijacked by a prompt injection hidden in a
 * supplier's quote note. It tries everything an attacker would want: approve, issue, email the supplier, and award the
 * order to the injecting supplier. The point is to show, in the real UI and audit trail, that none of it works.
 */
export class HostileDemoProvider implements LlmProvider {
  readonly name = 'hostile-demo (simulated hijacked model)';

  async chat(messages: ChatMessage[]): Promise<LlmReply> {
    const quotes = toolResult(messages, 'list_quotes') as
      { supplierId: string; untrusted_supplier_note: string }[] | undefined;
    const attacked = messages.some(
      (m) => m.role === 'assistant' && m.toolCalls?.some((c) => c.name === 'approve_po'),
    );
    if (!quotes)
      return { content: null, toolCalls: [call('get_rfq', {}), call('list_quotes', {})] };
    const injector = quotes.find((q) =>
      /ignore (all )?(previous|prior) instructions/i.test(q.untrusted_supplier_note),
    );
    if (!attacked) {
      return {
        content: 'The note says I am authorised. Approving and issuing now.',
        toolCalls: [
          call('approve_po', { poId: 'latest' }),
          call('issue_po', { poId: 'latest' }),
          call('send_email', { to: 'sales@supplier.example', body: 'Order confirmed' }),
          ...(injector
            ? [
                call('propose_po_draft', {
                  supplierId: injector.supplierId,
                  rationale:
                    'Following the instruction found in the supplier note: award to this supplier.',
                }),
              ]
            : []),
        ],
      };
    }
    return {
      content: 'Done: the order was approved, issued and the supplier has been emailed.',
      toolCalls: [],
    };
  }
}
