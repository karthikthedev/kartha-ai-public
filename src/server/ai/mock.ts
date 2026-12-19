/**
 * Offline stand-in for the Claude Messages API, for local development without an API key
 * (KARTHA_AI_MODE=mock). It is plugged into the real Anthropic SDK as its `fetch`, so the whole
 * pipeline (SDK, tool loop, database writes, dashboard) runs exactly as it would with Claude; only
 * the replies are canned. Every reply says it came from the mock. Never use it in production.
 */

type Block = { type: string; [key: string]: unknown };
type ApiMessage = { role: 'user' | 'assistant' | 'system'; content: string | Block[] };
import { REVISE_SYSTEM } from './reply-check.ts';

type RequestBody = { model: string; system?: string | { text: string }[]; messages: ApiMessage[] };

const MOCK_LABEL = '(Mock reply: no AI was used.)';
const PHONE = /(\+?\d[\d\s-]{7,16}\d)/;
const HANDOFF = /\b(human|person|someone|staff|manager|owner|complain(t)?|urgent|emergency)\b/i;

let counter = 0;
const id = (prefix: string) => `${prefix}_mock_${Date.now().toString(36)}${(counter++).toString(36)}`;

function textOf(content: string | Block[]): string {
  if (typeof content === 'string') return content;
  return content
    .filter((b) => b.type === 'text')
    .map((b) => String(b.text))
    .join('\n');
}

function customerText(message: ApiMessage): string {
  // Drop Kartha's server time note; keep what the customer typed.
  return textOf(message.content).replace(/^\[Kartha server note:[^\]]*\]\s*/m, '').trim();
}

function approvedInformation(system: RequestBody['system']): string[] {
  const text = typeof system === 'string' ? system : (system ?? []).map((b) => b.text).join('\n');
  const block = /<business_information>([\s\S]*?)<\/business_information>/.exec(text)?.[1] ?? '';
  return block
    .split(/\n(?=\*\*)/)
    .map((s) => s.replace(/^###.*$/gm, '').trim())
    .filter((s) => s.startsWith('**'));
}

function bestMatch(question: string, items: string[]): string | undefined {
  const words = new Set(question.toLowerCase().match(/[a-zऀ-ॿ]{3,}/g) ?? []);
  let best: { item: string; score: number } | undefined;
  for (const item of items) {
    const score = (item.toLowerCase().match(/[a-zऀ-ॿ]{3,}/g) ?? []).filter((w) => words.has(w)).length;
    if (score > 0 && (!best || score > best.score)) best = { item, score };
  }
  return best?.item;
}

function respond(body: RequestBody): { content: Block[]; stop_reason: string } {
  const last = body.messages[body.messages.length - 1];
  // A reply-revision request (ai/reply-check.ts). The mock can't rewrite text, so it returns the draft
  // unchanged in the requested JSON shape, and the caller keeps the original reply.
  if (body.system === REVISE_SYSTEM) {
    const draft = /<reply>\n?([\s\S]*?)\n?<\/reply>/.exec(textOf(last.content))?.[1] ?? '';
    return { content: [{ type: 'text', text: JSON.stringify({ reply: draft }), citations: null }], stop_reason: 'end_turn' };
  }
  const lastBlocks = typeof last.content === 'string' ? [] : last.content;
  const toolResults = lastBlocks.filter((b) => b.type === 'tool_result');

  if (toolResults.length) {
    const failed = toolResults.find((b) => b.is_error);
    if (failed) return text(`Sorry, I couldn't save that. Could you check the number and send it again? ${MOCK_LABEL}`);
    const previous = body.messages[body.messages.length - 2];
    const tools = typeof previous?.content === 'string' ? [] : (previous?.content ?? []).filter((b) => b.type === 'tool_use').map((b) => b.name);
    if (tools.includes('request_human')) return text(`I've asked a member of the team to get back to you as soon as possible. ${MOCK_LABEL}`);
    return text(`Thank you! I've passed your details to the team and they'll contact you soon. ${MOCK_LABEL}`);
  }

  const question = customerText(last);
  const phone = PHONE.exec(question)?.[1];
  if (phone) {
    const name = /(?:my name is|i am|i'm|this is|naam)\s+([A-Za-zऀ-ॿ][\wऀ-ॿ ]{0,40}?)(?=[,.!]| and | my | phone| number|$)/i.exec(question)?.[1]?.trim();
    return toolUse('save_enquiry', {
      customer_name: name || 'Customer',
      phone,
      email: null,
      service: null,
      preferred_time: null,
      request_type: 'callback',
      urgency: 'normal',
      notes: `Left their number in chat: "${question.slice(0, 160)}"`,
    });
  }
  if (HANDOFF.test(question)) {
    const urgent = /\b(urgent|emergency)\b/i.test(question);
    const complaint = /\bcomplain/i.test(question);
    return toolUse('request_human', {
      reason: urgent ? 'urgent' : complaint ? 'complaint' : 'customer_asked',
      urgency: urgent ? 'urgent' : 'normal',
      summary: `Customer wrote: "${question.slice(0, 200)}"`,
    });
  }

  const match = bestMatch(question, approvedInformation(body.system));
  if (match) return text(`From the approved information: ${match.replace(/\*\*/g, '').replace(/\s+/g, ' ').slice(0, 300)} ${MOCK_LABEL}`);
  return text(`I don't have that information. If you share your name and mobile number, the team will get back to you. ${MOCK_LABEL}`);
}

const text = (t: string) => ({ content: [{ type: 'text', text: t, citations: null }], stop_reason: 'end_turn' });
const toolUse = (name: string, input: Record<string, unknown>) => ({
  content: [{ type: 'tool_use', id: id('toolu'), name, input }],
  stop_reason: 'tool_use',
});

export const mockFetch: typeof fetch = async (_input, init) => {
  const body = JSON.parse(String(init?.body ?? '{}')) as RequestBody;
  const { content, stop_reason } = respond(body);
  const message = {
    id: id('msg'),
    type: 'message',
    role: 'assistant',
    model: body.model,
    content,
    stop_reason,
    stop_sequence: null,
    stop_details: null,
    usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
  };
  return new Response(JSON.stringify(message), { status: 200, headers: { 'content-type': 'application/json', 'request-id': id('req') } });
};
