/**
 * LOAD TESTS ONLY. Preloaded into the API process so the text-embedding
 * worker runs for real without an OpenAI account:
 *
 *   OPENAI_API_KEY=stub AI_EMBEDDINGS_ENABLED=true \
 *     node --import ./scripts/load/openai-embeddings-stub.mjs --import tsx src/index.ts
 *
 * Only POST https://api.openai.com/v1/embeddings is intercepted. It answers
 * after STUB_OPENAI_LATENCY_MS (default 300, about a real round trip) with a
 * deterministic hashed bag-of-words vector, so similar descriptions get
 * similar vectors. Every other request goes to the real fetch. The vectors
 * are NOT semantic embeddings: scores from a stubbed run measure throughput,
 * never duplicate quality.
 */
const realFetch = globalThis.fetch;
const EMBEDDINGS_URL = 'https://api.openai.com/v1/embeddings';
const DIMENSIONS = 1536;
const latencyMs = Number(process.env.STUB_OPENAI_LATENCY_MS ?? 300);

function hashedBagOfWords(text) {
  const vector = new Array(DIMENSIONS).fill(0);
  for (const word of text.toLowerCase().match(/[a-z]{3,}/g) ?? []) {
    let hash = 2166136261; // FNV-1a
    for (const char of word) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
    vector[(hash >>> 0) % DIMENSIONS] += 1;
  }
  const norm = Math.hypot(...vector);
  if (norm === 0) vector[0] = 1;
  return norm === 0 ? vector : vector.map((value) => value / norm);
}

globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (url !== EMBEDDINGS_URL) return realFetch(input, init);
  await new Promise((resolve) => setTimeout(resolve, latencyMs));
  const body = JSON.parse(String(init?.body ?? '{}'));
  const inputs = Array.isArray(body.input) ? body.input : [body.input ?? ''];
  return Response.json({
    object: 'list',
    model: `${body.model ?? 'stub'}-load-test-stub`,
    data: inputs.map((text, index) => ({ object: 'embedding', index, embedding: hashedBagOfWords(String(text)) })),
    usage: { prompt_tokens: 0, total_tokens: 0 },
  });
};

console.warn(`[openai-embeddings-stub] LOAD TEST: ${EMBEDDINGS_URL} answered locally after ${latencyMs} ms`);
