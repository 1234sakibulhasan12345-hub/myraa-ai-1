import fs from "fs";
import path from "path";
import {
  assertInsideDirectory,
  downloadToFileConfined,
  FetchLike,
  ProviderNotConfiguredError,
  validateHttpsPublicUrl,
} from "./errors";

export interface VoiceSynthesisRequest {
  text: string;
  language: "Bengali" | "English" | "Mixed BN-EN";
  voiceStyle?: string;
  workDir: string;
  outputPath: string;
  signal?: AbortSignal;
}

export interface VoiceAudioResult {
  outputPath: string;
  bytes: number;
  providerName: string;
}

export interface VoiceGenerationProvider {
  readonly name: string;
  isConfigured(): boolean;
  missingEnvVars(): string[];
  synthesizeSpeech(req: VoiceSynthesisRequest): Promise<VoiceAudioResult>;
}

export interface VoiceProviderOptions {
  provider?: "elevenlabs" | "openai_compat" | "http";
  apiKey?: string;
  endpoint?: string;
  voiceId?: string;
  model?: string;
  fetchImpl?: FetchLike;
}

/**
 * Production voice-generation provider adapter supporting:
 *  - `elevenlabs`: Real ElevenLabs multilingual v2 TTS API (`ELEVENLABS_API_KEY` or `VOICE_PROVIDER_API_KEY` + `ELEVENLABS_VOICE_ID`)
 *  - `openai_compat`: Any OpenAI-compatible `/v1/audio/speech` endpoint (`VOICE_PROVIDER_ENDPOINT` + `VOICE_PROVIDER_API_KEY`)
 *  - `http`: Generic HTTPS TTS API returning audio bytes or `{ audioUrl }`
 *
 * Never synthesizes fake silent audio pretending to be voiceover.
 */
export class ConfigurableVoiceProvider implements VoiceGenerationProvider {
  public readonly name: string;
  private readonly mode: "elevenlabs" | "openai_compat" | "http";
  private readonly apiKey: string;
  private readonly endpoint: string;
  private readonly voiceId: string;
  private readonly model: string;
  private readonly fetchImpl: FetchLike;

  constructor(opts: VoiceProviderOptions = {}) {
    const rawProvider = (opts.provider ?? process.env.VOICE_PROVIDER ?? "elevenlabs").trim().toLowerCase();
    this.mode =
      rawProvider === "openai_compat" || rawProvider === "http" ? rawProvider : "elevenlabs";

    const elevenKey = (process.env.ELEVENLABS_API_KEY ?? "").trim();
    const genericKey = (process.env.VOICE_PROVIDER_API_KEY ?? "").trim();
    this.apiKey = (opts.apiKey ?? (this.mode === "elevenlabs" ? elevenKey || genericKey : genericKey)).trim();
    this.endpoint = (opts.endpoint ?? process.env.VOICE_PROVIDER_ENDPOINT ?? "").trim();
    this.voiceId = (opts.voiceId ?? process.env.ELEVENLABS_VOICE_ID ?? process.env.VOICE_ID ?? "").trim();
    this.model = (
      opts.model ??
      process.env.VOICE_PROVIDER_MODEL ??
      (this.mode === "elevenlabs" ? "eleven_multilingual_v2" : "tts-1")
    ).trim();
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.name = `voice:${this.mode}:${this.model}`;
  }

  public missingEnvVars(): string[] {
    const missing: string[] = [];
    if (this.mode === "elevenlabs") {
      if (!this.apiKey) missing.push("VOICE_PROVIDER_API_KEY (or ELEVENLABS_API_KEY)");
      if (!this.voiceId) missing.push("ELEVENLABS_VOICE_ID");
    } else if (this.mode === "openai_compat") {
      if (!this.apiKey) missing.push("VOICE_PROVIDER_API_KEY");
      if (!this.endpoint) missing.push("VOICE_PROVIDER_ENDPOINT");
    } else {
      if (!this.apiKey) missing.push("VOICE_PROVIDER_API_KEY");
      if (!this.endpoint) missing.push("VOICE_PROVIDER_ENDPOINT");
    }
    return missing;
  }

  public isConfigured(): boolean {
    return this.missingEnvVars().length === 0;
  }

  public async synthesizeSpeech(req: VoiceSynthesisRequest): Promise<VoiceAudioResult> {
    const missing = this.missingEnvVars();
    if (missing.length > 0) {
      throw new ProviderNotConfiguredError(
        "voice",
        missing,
        "Configure an authorized multilingual TTS provider supporting Bengali and English narration."
      );
    }

    const text = req.text.trim();
    if (!text) {
      throw new Error("Voice synthesis requires non-empty narration text.");
    }
    const safeOut = assertInsideDirectory(req.workDir, req.outputPath);

    let res: Response;
    if (this.mode === "elevenlabs") {
      const targetUrl = validateHttpsPublicUrl(
        `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(this.voiceId)}`,
        "ElevenLabs TTS URL"
      );
      res = await this.fetchImpl(targetUrl.toString(), {
        method: "POST",
        headers: {
          "xi-api-key": this.apiKey,
          "Content-Type": "application/json",
          Accept: "audio/mpeg",
        },
        body: JSON.stringify({
          text: text.slice(0, 4900),
          model_id: this.model,
          voice_settings: {
            stability: 0.45,
            similarity_boost: 0.78,
          },
        }),
        signal: req.signal,
      });
    } else if (this.mode === "openai_compat") {
      const targetUrl = validateHttpsPublicUrl(this.endpoint, "VOICE_PROVIDER_ENDPOINT");
      res = await this.fetchImpl(targetUrl.toString(), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
          Accept: "audio/mpeg",
        },
        body: JSON.stringify({
          model: this.model,
          input: text.slice(0, 4096),
          voice: this.voiceId || "alloy",
          response_format: "mp3",
        }),
        signal: req.signal,
      });
    } else {
      const targetUrl = validateHttpsPublicUrl(this.endpoint, "VOICE_PROVIDER_ENDPOINT");
      res = await this.fetchImpl(targetUrl.toString(), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
          Accept: "audio/mpeg, application/json",
        },
        body: JSON.stringify({
          text: text.slice(0, 4900),
          language: req.language,
          voice_style: req.voiceStyle || "",
          model: this.model,
        }),
        signal: req.signal,
      });
    }

    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      throw new Error(`Voice provider HTTP ${res.status} (${this.mode}): ${errBody.slice(0, 300)}`);
    }

    const ct = (res.headers.get("content-type") || "").toLowerCase();
    if (ct.includes("application/json")) {
      const json = (await res.json()) as Record<string, unknown>;
      const audioUrl =
        typeof json.audioUrl === "string"
          ? json.audioUrl
          : typeof json.audio_url === "string"
            ? json.audio_url
            : typeof json.url === "string"
              ? json.url
              : "";
      if (!audioUrl) {
        throw new Error("Voice provider JSON response missing audioUrl.");
      }
      const dl = await downloadToFileConfined(audioUrl, req.workDir, safeOut, {
        fetchImpl: this.fetchImpl,
        minBytes: 1_024,
        allowedContentPrefixes: ["audio/"],
      });
      return { outputPath: dl.outputPath, bytes: dl.bytes, providerName: this.name };
    }

    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 1_024) {
      throw new Error(`Voice provider returned an invalid/too-small audio file (${buf.length} bytes).`);
    }
    fs.mkdirSync(path.dirname(safeOut), { recursive: true });
    fs.writeFileSync(safeOut, buf);
    return { outputPath: safeOut, bytes: buf.length, providerName: this.name };
  }
}

export function createVoiceProviderFromEnv(): VoiceGenerationProvider {
  return new ConfigurableVoiceProvider();
}
