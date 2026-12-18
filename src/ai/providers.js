/* One calling convention over three provider REST APIs, hand-rolled with
 * node's global fetch — no SDK, same as the mail drivers. Every adapter
 * returns { content, promptTokens, completionTokens }; the caller records
 * usage and never sees how the provider spelled its headers.
 */

import { AiError } from './crypto.js';

const TIMEOUT_MS = 30_000;

async function post(url, headers, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      /* The provider's message, never our key: keys are in headers, not bodies. */
      const short = detail.slice(0, 200) || res.statusText;
      const status = res.status;
      throw new AiError(
        status === 401
          ? 'The provider rejected this API key. Check the key in Settings.'
          : status === 429
            ? 'The provider is rate-limiting this key. Try again shortly.'
            : `The provider answered ${status}: ${short}`,
        'ai_provider_failed'
      );
    }
    return res.json();
  } catch (err) {
    if (err instanceof AiError) throw err;
    if (err.name === 'AbortError') {
      throw new AiError('The provider did not answer within 30 seconds.', 'ai_timeout');
    }
    throw new AiError(`Could not reach the provider: ${err.message}`, 'ai_unreachable');
  } finally {
    clearTimeout(timer);
  }
}

function stripFences(text) {
  const trimmed = String(text ?? '').trim();
  if (trimmed.startsWith('```')) {
    return trimmed.replace(/^```[a-z]*\s*/i, '').replace(/```\s*$/, '').trim();
  }
  return trimmed;
}

export const adapters = {
  openai: {
    async call({ apiKey, model, system, user }) {
      const data = await post(
        'https://api.openai.com/v1/chat/completions',
        { Authorization: `Bearer ${apiKey}` },
        {
          model,
          messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
          response_format: { type: 'json_object' },
        }
      );
      return {
        content: stripFences(data.choices?.[0]?.message?.content),
        promptTokens: data.usage?.prompt_tokens ?? 0,
        completionTokens: data.usage?.completion_tokens ?? 0,
      };
    },
  },

  anthropic: {
    async call({ apiKey, model, system, user }) {
      const data = await post(
        'https://api.anthropic.com/v1/messages',
        { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
        { model, max_tokens: 2048, system, messages: [{ role: 'user', content: user }] }
      );
      return {
        content: stripFences(data.content?.map?.((c) => c.text ?? '').join('')),
        promptTokens: data.usage?.input_tokens ?? 0,
        completionTokens: data.usage?.output_tokens ?? 0,
      };
    },
  },

  gemini: {
    async call({ apiKey, model, system, user }) {
      const data = await post(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
        { 'x-goog-api-key': apiKey },
        {
          systemInstruction: { parts: [{ text: system }] },
          contents: [{ role: 'user', parts: [{ text: user }] }],
          generationConfig: { responseMimeType: 'application/json' },
        }
      );
      const parts = data.candidates?.[0]?.content?.parts ?? [];
      return {
        content: stripFences(parts.map((p) => p.text ?? '').join('')),
        promptTokens: data.usageMetadata?.promptTokenCount ?? 0,
        completionTokens: data.usageMetadata?.candidatesTokenCount ?? 0,
      };
    },
  },
};
