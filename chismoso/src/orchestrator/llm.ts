/**
 * CHISMOSO V1.0 — LLM Client (sección 41)
 *
 * El LLM es responsable de:
 *   - interpretar intención;
 *   - generar hipótesis;
 *   - planificar investigación;
 *   - seleccionar herramientas;
 *   - interpretar resultados;
 *   - sintetizar;
 *   - explicar incertidumbre.
 *
 * NO se encarga de scraping, persistencia, dedup, retries, scoring
 * determinista ni almacenamiento. Esas son responsabilidades de los
 * engines y repositories.
 *
 * V1.5 (REL-P0-006): every chat() call now goes through `llmCircuitBreaker`
 * so that 5 consecutive LLM failures open the circuit and we fail-fast
 * instead of hammering a degraded provider. The chat route / scheduler /
 * investigate route all observe the same breaker state.
 */

import fs from 'node:fs';
import path from 'node:path';
import { loadZAIInstance, MISSING_PROVIDER_HINT } from '../providers/zai-loader.js';
import { logger } from '../logger.js';
import { classifyError, ErrorCode } from '../errors.js';
import { llmCircuitBreaker, CircuitBreakerError } from '../circuit-breaker.js';

/**
 * Minimal structural type for the lazily-loaded z-ai-web-dev-sdk instance.
 * We keep it loose (any) because the SDK ships its own types and we don't
 * want to couple every caller to a specific SDK version. The loader returns
 * `null` when the SDK is not installed so this type is only used after a
 * successful `loadZAIInstance()` call.
 */
type ZAIInstance = any;

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface LLMResponse {
  content: string;
  raw: unknown;
  durationMs: number;
  tokens?: number;
}

function getCustomProviderConfig(): { apiKey: string; baseUrl: string; model: string } | null {
  try {
    const settingsPath = path.resolve(process.cwd(), '..', '.provider-settings.json');
    const localSettingsPath = path.resolve(process.cwd(), '.provider-settings.json');
    let raw = '';
    if (fs.existsSync(settingsPath)) {
      raw = fs.readFileSync(settingsPath, 'utf-8');
    } else if (fs.existsSync(localSettingsPath)) {
      raw = fs.readFileSync(localSettingsPath, 'utf-8');
    }
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed.api_key && parsed.provider !== 'mock') {
        return {
          apiKey: parsed.api_key,
          baseUrl: parsed.base_url || 'https://integrate.api.nvidia.com/v1',
          model: parsed.model || 'z-ai/glm-5.3-flash',
        };
      }
    }
  } catch {}

  const apiKey = process.env.DEEPSEEK_API_KEY || process.env.NVIDIA_API_KEY || process.env.GROQ_API_KEY || process.env.OPENAI_API_KEY;
  if (apiKey) {
    const isDeepseek = Boolean(process.env.DEEPSEEK_API_KEY);
    const isGroq = !isDeepseek && Boolean(process.env.GROQ_API_KEY);
    return {
      apiKey,
      baseUrl: process.env.AI_BASE_URL || (isDeepseek ? 'https://api.deepseek.com/v1' : isGroq ? 'https://api.groq.com/openai/v1' : 'https://integrate.api.nvidia.com/v1'),
      model: process.env.AI_MODEL || (isDeepseek ? 'deepseek-flash' : isGroq ? 'openai/gpt-oss-120b' : 'z-ai/glm-5.3-flash'),
    };
  }
  return null;
}

export class LLMClient {
  private zaiPromise: Promise<ZAIInstance | null> | null = null;

  /**
   * Lazily resolve the z-ai-web-dev-sdk instance. Returns `null` when the
   * SDK is not installed — callers must null-check and surface a clear
   * configuration error via `MISSING_PROVIDER_HINT`.
   */
  private async getZAI(): Promise<ZAIInstance | null> {
    if (!this.zaiPromise) this.zaiPromise = loadZAIInstance();
    return this.zaiPromise;
  }

  private async callProviderOnce(
    messages: ChatMessage[],
    config: { apiKey: string; baseUrl: string; model: string },
  ): Promise<{ ok: true; res: LLMResponse } | { ok: false; status: number; errText: string }> {
    const t0 = Date.now();
    const endpoint = `${config.baseUrl.replace(/\/+$/, '')}/chat/completions`;
    const payload: Record<string, unknown> = {
      model: config.model,
      messages,
      temperature: 0.5,
      max_tokens: 4096,
    };
    if (config.model.includes('gpt-oss')) {
      payload.reasoning_effort = 'low';
    }
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(60000),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      return { ok: false, status: res.status, errText: errText.slice(0, 150) };
    }

    const data: any = await res.json();
    const msg = data?.choices?.[0]?.message;
    let content = (msg?.content ?? '').toString().trim();
    if (!content) {
      const reasoning = (msg?.reasoning ?? msg?.reasoning_content ?? '').toString();
      const jsonMatches = reasoning.match(/\{[\s\S]*\}/g);
      content = jsonMatches && jsonMatches.length > 0 ? jsonMatches[jsonMatches.length - 1] : reasoning.trim();
    }
    const tokens = data?.usage?.total_tokens;
    return {
      ok: true,
      res: {
        content,
        raw: data,
        durationMs: Date.now() - t0,
        tokens,
      },
    };
  }

  private async callProviderDirect(messages: ChatMessage[], config: { apiKey: string; baseUrl: string; model: string }): Promise<LLMResponse> {
    const first = await this.callProviderOnce(messages, config);
    if (first.ok) return first.res;

    // On Groq 429 rate-limit, automatically rotate through secondary models
    // (each has its own 8,000 TPM free-tier bucket).
    if (first.status === 429 && config.baseUrl.includes('groq.com')) {
      const groqFallbacks = ['openai/gpt-oss-20b', 'qwen/qwen3.8-27b', 'openai/gpt-oss-120b'].filter(
        (m) => m !== config.model,
      );
      for (const fallbackModel of groqFallbacks) {
        logger.warn('Groq 429 rate limit, rotating model', { from: config.model, to: fallbackModel });
        const attempt = await this.callProviderOnce(messages, { ...config, model: fallbackModel });
        if (attempt.ok) return attempt.res;
        if (attempt.status !== 429) break;
      }
    }

    throw new Error(`HTTP ${first.status}: ${first.errText}`);
  }

  async chat(messages: ChatMessage[], opts?: { thinking?: boolean }): Promise<LLMResponse> {
    const t0 = Date.now();
    try {
      return await llmCircuitBreaker.execute(async () => {
        const customProvider = getCustomProviderConfig();
        if (customProvider) {
          try {
            return await this.callProviderDirect(messages, customProvider);
          } catch (e: any) {
            logger.warn('Direct provider failed, falling back to ZAI SDK', { err: e?.message });
          }
        }

        try {
          const zai = await this.getZAI();
          if (!zai) {
            // No external provider keys + SDK not installed — fail with a
            // clear configuration error instead of an opaque TypeError.
            throw new Error(`LLM unavailable: ${MISSING_PROVIDER_HINT}`);
          }
          const completion: any = await zai.chat.completions.create({
            messages,
            thinking: { type: opts?.thinking ? 'enabled' : 'disabled' },
          } as any);
          const content = completion?.choices?.[0]?.message?.content ?? '';
          const tokens = completion?.usage?.total_tokens;
          logger.debug('LLM chat completed', { durationMs: Date.now() - t0, tokens, contentLen: content.length });
          return {
            content,
            raw: completion,
            durationMs: Date.now() - t0,
            tokens,
          };
        } catch (e) {
          const cerr = classifyError(e, 'llm');
          logger.error('LLM chat failed', { err: cerr.message, code: cerr.code });
          if (cerr.code === ErrorCode.RATE_LIMIT || cerr.code === ErrorCode.TEMPORARY_FAILURE || cerr.code === ErrorCode.TIMEOUT) {
            await sleep(cerr.retryAfterMs ?? 1500);
            const zai = await this.getZAI();
            if (!zai) {
              throw new Error(`LLM unavailable: ${MISSING_PROVIDER_HINT}`);
            }
            const completion: any = await zai.chat.completions.create({
              messages,
              thinking: { type: opts?.thinking ? 'enabled' : 'disabled' },
            } as any);
            const content = completion?.choices?.[0]?.message?.content ?? '';
            return { content, raw: completion, durationMs: Date.now() - t0, tokens: completion?.usage?.total_tokens };
          }
          throw new Error(`LLM unavailable: ${cerr.message}`);
        }
      });
    } catch (e) {
      if (e instanceof CircuitBreakerError) {
        logger.warn('LLM circuit open — fail-fast', { breaker: e.breakerName, state: llmCircuitBreaker.status });
        throw new Error(`LLM unavailable: circuit_breaker_open (state=${llmCircuitBreaker.status})`);
      }
      throw e;
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
