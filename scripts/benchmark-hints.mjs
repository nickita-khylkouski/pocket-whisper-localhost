import 'dotenv/config';
import OpenAI from 'openai';

const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

const models = process.argv.slice(2).length
  ? process.argv.slice(2)
  : ['gpt-4.1-mini', 'gpt-4.1-nano', 'gpt-4o-mini'];

const prompts = [
  'Continue this Spanish sentence with 1 to 2 words. Only output the continuation, no punctuation, no explanation.\n\nSentence: Y en mi escuela no tengo baños porque',
  'Continue this Spanish sentence with 1 to 2 words. Only output the continuation, no punctuation, no explanation.\n\nSentence: En realidad',
  'Continue this Spanish sentence with 1 to 2 words. Only output the continuation, no punctuation, no explanation.\n\nSentence: Pero complicado',
];

for (const model of models) {
  console.log(`\nMODEL ${model}`);

  for (const prompt of prompts) {
    const startedAt = Date.now();
    try {
      const request = {
        model,
        input: prompt,
        max_output_tokens: 16,
      };

      if (!model.startsWith('gpt-5')) {
        request.temperature = 0;
      }

      const response = await client.responses.create(request);
      console.log(
        JSON.stringify({
          ms: Date.now() - startedAt,
          out: response.output_text?.trim() || '',
        })
      );
    } catch (error) {
      console.log(
        JSON.stringify({
          ms: Date.now() - startedAt,
          error: error instanceof Error ? error.message : String(error),
        })
      );
    }
  }
}
