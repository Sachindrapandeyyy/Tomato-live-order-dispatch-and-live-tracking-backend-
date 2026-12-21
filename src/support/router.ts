import type { Config } from '../config.js';

const tools = {
  track_order: 'Get current status, position and ETA.',
  explain_delay: 'Check what is holding up an order and whether there is evidence of a delay.',
};
export type ToolName = keyof typeof tools;

// Offline two-class multinomial model. Equal class priors, Laplace smoothing.
// Unknown words carry no weight. Ambiguous requests get a tracking update.
const examples = {
  track_order: [
    'where is my order',
    'track my food',
    'when will it arrive',
    'show my order status',
    'what is my eta',
    'how far away is the rider',
    'location of my delivery',
    'has it arrived',
  ],
  explain_delay: [
    'why is my order late',
    'what caused the delay',
    'why is it taking so long',
    'food delayed again',
    'still waiting for my delivery',
    'why is my rider stuck',
    'order overdue and slow',
    'explain the hold up',
  ],
};
const words = (text: string) => text.toLowerCase().match(/[a-z]+/g) ?? [];
const track = words(examples.track_order.join(' '));
const delay = words(examples.explain_delay.join(' '));
const weights = new Map<string, number>();
const vocabulary = new Set([...track, ...delay]);
for (const word of vocabulary) {
  const p = (sample: string[]) =>
    (1 + sample.filter((w) => w === word).length) / (sample.length + vocabulary.size);
  weights.set(word, Math.log(p(delay) / p(track)));
}
export function localTool(question: string): ToolName {
  return words(question).reduce((sum, word) => sum + (weights.get(word) ?? 0), 0) > 0
    ? 'explain_delay'
    : 'track_order';
}

export async function selectTool(question: string, config: Config): Promise<ToolName> {
  if (!config.modelKey) return localTool(question);
  // The model can select a read operation. Identity and order ID come only from the API.
  const response = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    signal: AbortSignal.timeout(3000),
    headers: { authorization: `Bearer ${config.modelKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: config.model,
      input: question,
      store: false,
      tool_choice: 'required',
      parallel_tool_calls: false,
      tools: Object.entries(tools).map(([name, description]) => ({
        type: 'function',
        name,
        description,
        strict: true,
        parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
      })),
    }),
  });
  if (!response.ok) throw new Error('Support model unavailable');
  const data = (await response.json()) as { output: { type: string; name?: string }[] };
  const name = data.output.find((x) => x.type === 'function_call')?.name;
  if (name === 'track_order' || name === 'explain_delay') return name;
  throw new Error('No recognized tool call');
}
