import { HttpException, HttpStatus, Injectable, ServiceUnavailableException } from '@nestjs/common';

@Injectable()
export class GeminiAiService {
  private readonly AI_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes

  /** Work order AI insights cache */
  private workOrderAiCache: { text: string; timestamp: number } | null = null;
  private workOrderAiBuildPromise: Promise<string> | null = null;

  private getGeminiConfig() {
    const apiKey = process.env['GEMINI_API_KEY']?.trim();
    if (!apiKey) {
      throw new ServiceUnavailableException(
        'Gemini API key is required for AI analytics. Set GEMINI_API_KEY in .env.',
      );
    }

    const apiBaseUrl = (
      process.env['GEMINI_API_URL']?.trim() ||
      'https://generativelanguage.googleapis.com/v1beta'
    ).replace(/\/+$/, '');

    const model = (process.env['GEMINI_MODEL']?.trim() || 'gemini-3.5-flash-lite').replace(
      /^models\//,
      '',
    );

    return { apiKey, apiBaseUrl, model };
  }

  async generateGeminiText(prompt: string, maxTokens = 350): Promise<string> {
    const { apiKey, apiBaseUrl, model } = this.getGeminiConfig();
    return this.generateGeminiTextForModel(
      prompt,
      apiKey,
      apiBaseUrl,
      model,
      maxTokens,
    );
  }

  private async generateGeminiTextForModel(
    prompt: string,
    apiKey: string,
    apiBaseUrl: string,
    model: string,
    maxTokens = 350,
  ): Promise<string> {
    const body = JSON.stringify({
      contents: [
        {
          role: 'user',
          parts: [{ text: prompt }],
        },
      ],
      generationConfig: {
        temperature: 0.2,
        topP: 0.95,
        topK: 40,
        maxOutputTokens: maxTokens,
      },
    });

    const endpoint = `${apiBaseUrl}/models/${encodeURIComponent(model)}:generateContent`;
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'x-goog-api-key': apiKey,
        'Content-Type': 'application/json',
      },
      body,
      signal: AbortSignal.timeout(120_000),
    });
    const responseText = await response.text();
    let payload: any = null;
    try {
      payload = JSON.parse(responseText);
    } catch {
      if (!response.ok) {
        throw new ServiceUnavailableException(
          `Gemini API returned HTTP ${response.status} for model ${model}.`,
        );
      }
    }
    if (!response.ok) {
      const errorMessage = payload?.error?.message ?? response.statusText;
      if (response.status === HttpStatus.TOO_MANY_REQUESTS) {
        throw new HttpException(
          `Gemini quota exceeded: ${errorMessage}`,
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      throw new ServiceUnavailableException(
        `Gemini API returned HTTP ${response.status} for model ${model}: ${errorMessage}`,
      );
    }
    if (!payload) {
      throw new ServiceUnavailableException(
        `Gemini API returned non-JSON response (${response.status}).`,
      );
    }

    const output = this.extractGeminiTextOutput(payload)?.trim();
    if (!output) {
      throw new ServiceUnavailableException(
        'Gemini API returned no output.',
      );
    }

    return output;
  }

  private extractGeminiTextOutput(payload: any): string | null {
    const candidate = payload?.candidates?.[0];
    if (!candidate) return null;

    if (typeof candidate.output === 'string' && candidate.output.trim()) {
      return candidate.output;
    }

    const content = candidate.content;
    if (!content) return null;

    if (typeof content === 'string' && content.trim()) {
      return content;
    }

    if (typeof content.text === 'string' && content.text.trim()) {
      return content.text;
    }

    if (typeof content.text?.text === 'string' && content.text.text.trim()) {
      return content.text.text;
    }

    if (Array.isArray(content.parts)) {
      return content.parts
        .map((part: any) => part?.text ?? (typeof part === 'string' ? part : ''))
        .filter((part: string) => typeof part === 'string' && part.length > 0)
        .join(' ')
        .trim() || null;
    }

    return null;
  }

  async getWorkOrderAiInsights(builder: () => Promise<string>): Promise<string> {
    const isFresh =
      this.workOrderAiCache &&
      Date.now() - this.workOrderAiCache.timestamp < this.AI_CACHE_TTL_MS;

    if (isFresh) return this.workOrderAiCache!.text;

    if (this.workOrderAiCache) {
      if (!this.workOrderAiBuildPromise) {
        this.workOrderAiBuildPromise = builder().then((text) => {
          this.workOrderAiCache = { text, timestamp: Date.now() };
          return text;
        }).finally(() => {
          this.workOrderAiBuildPromise = null;
        });
      }
      return this.workOrderAiCache.text;
    }

    if (!this.workOrderAiBuildPromise) {
      this.workOrderAiBuildPromise = builder().then((text) => {
        this.workOrderAiCache = { text, timestamp: Date.now() };
        return text;
      }).finally(() => {
        this.workOrderAiBuildPromise = null;
      });
    }
    return this.workOrderAiBuildPromise;
  }
}
