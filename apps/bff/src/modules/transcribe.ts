import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppContext } from "../app.js";
import type { BffModule } from "./types.js";

/**
 * transcribe module (spec `+wit/specs/einring/transcribe/`):
 * transcript CRUD + cloud-STT proxy + per-user STT settings.
 *
 * Cloud STT contract (FR-006): the desktop client POSTs the audio body to
 * `/api/transcribe/stt` (any content type — usually `audio/wav` or an
 * OpenAI-style `multipart/form-data`); the BFF forwards the bytes unchanged to
 * the configured upstream with `Authorization: Bearer <key>` and returns the
 * upstream JSON verbatim. Endpoint/key resolution: per-user credential
 * (`service_credentials` service "transcribe", D41) wins over the deployment
 * env `MODULE_TRANSCRIBE_STT_URL`/`MODULE_TRANSCRIBE_STT_KEY`.
 */

const SERVICE = "transcribe";
const SETTINGS_MODULE = "transcribe";
/** 60 min of 16 kHz/16-bit mono WAV ≈ 115 MB — cap below that for sanity. */
const STT_BODY_LIMIT = 256 * 1024 * 1024;
const STT_UPSTREAM_TIMEOUT_MS = 10 * 60 * 1000;

const configSchema = z.object({
  STT_URL: z.url().optional(),
  STT_KEY: z.string().min(1).optional(),
});
type TranscribeConfig = z.infer<typeof configSchema>;

const segmentSchema = z.object({
  speaker: z.string().max(100).nullish(),
  startMs: z.number().nonnegative(),
  endMs: z.number().nonnegative(),
  text: z.string().min(1).max(20_000),
});

const createTranscriptSchema = z.object({
  title: z.string().min(1).max(300).optional(),
  language: z.string().max(20).nullish(),
  durationMs: z.number().int().nonnegative().optional(),
  backend: z.enum(["local", "cloud"]),
  segments: z.array(segmentSchema).max(20_000),
});

const patchTranscriptSchema = z.object({
  title: z.string().min(1).max(300),
});

const renameSpeakerSchema = z.object({
  from: z.string().min(1).max(100),
  /** New label; null/"" clears the speaker on matching segments. */
  to: z.string().max(100).nullish(),
});

const backendSchema = z.enum(["auto", "local", "cloud"]);

const putSettingsSchema = z
  .object({
    backend: backendSchema.optional(),
    /** Per-user cloud-STT API key — sealed into service_credentials, never echoed. */
    apiKey: z.string().min(1).max(500).optional(),
    /** Per-user endpoint override; null/"" clears the override (env default applies). */
    endpoint: z.string().max(500).nullish(),
    clearCredential: z.boolean().optional(),
  })
  .refine(
    (v) =>
      v.backend !== undefined ||
      v.apiKey !== undefined ||
      v.endpoint !== undefined ||
      v.clearCredential !== undefined,
    {
      message: "expected at least one settings field",
    },
  );

interface TranscribeSettings {
  backend?: string;
}

function readSettings(ctx: AppContext, sub: string): TranscribeSettings {
  const raw = ctx.store.getModuleSettings(sub, SETTINGS_MODULE);
  if (!raw) return {};
  try {
    return JSON.parse(raw) as TranscribeSettings;
  } catch {
    return {};
  }
}

function writeSettings(ctx: AppContext, sub: string, settings: TranscribeSettings): void {
  ctx.store.saveModuleSettings(sub, SETTINGS_MODULE, JSON.stringify(settings));
}

/** Own credential wins; returns null when the user has none. */
function ownCredential(ctx: AppContext, sub: string) {
  const cred = ctx.store.getServiceCredential(sub, SERVICE);
  if (!cred) return null;
  return { endpoint: cred.url ?? "", apiKey: ctx.secrets.open(cred.secretSealed) };
}

function settingsResponse(ctx: AppContext, config: TranscribeConfig, sub: string) {
  const own = ownCredential(ctx, sub);
  const settings = readSettings(ctx, sub);
  return {
    backend: settings.backend ?? "auto",
    cloud: {
      configured: Boolean(config.STT_URL || own),
      hasOwnCredential: own !== null,
      endpoint: own?.endpoint || config.STT_URL || null,
      deploymentKeyConfigured: Boolean(config.STT_KEY),
    },
  };
}

function cloudConfig(
  ctx: AppContext,
  config: TranscribeConfig,
  sub: string,
): { url: string; apiKey: string } | null {
  const own = ownCredential(ctx, sub);
  const url = own?.endpoint || config.STT_URL;
  const apiKey = own?.apiKey || config.STT_KEY;
  return url && apiKey ? { url: url.replace(/\/+$/, ""), apiKey } : null;
}

/** Content types the desktop may POST audio as — parsed as raw buffers for passthrough. */
const AUDIO_TYPES = [
  "audio/wav",
  "audio/x-wav",
  "audio/wave",
  "audio/mpeg",
  "audio/mp3",
  "audio/flac",
  "audio/ogg",
  "audio/mp4",
  "audio/webm",
  "application/octet-stream",
  "multipart/form-data",
];

export const transcribeModule: BffModule<TranscribeConfig> = {
  id: "transcribe",
  version: "0.1.0",
  configSchema,

  register(api: FastifyInstance, ctx: AppContext, config: TranscribeConfig) {
    api.addContentTypeParser(AUDIO_TYPES, { parseAs: "buffer" }, (_req, body, done) =>
      done(null, body),
    );

    // --- transcripts ---

    api.get("/transcripts", async (req) => ({
      transcripts: ctx.store.listTranscribeTranscripts(req.user.sub),
    }));

    api.post("/transcripts", async (req, reply) => {
      const parsed = createTranscriptSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "invalid transcript payload" });
      }
      const d = parsed.data;
      const transcript = ctx.store.createTranscribeTranscript(req.user.sub, {
        title: d.title ?? new Date().toISOString().slice(0, 19).replace("T", " "),
        language: d.language ?? null,
        durationMs: d.durationMs ?? null,
        backend: d.backend,
      });
      if (d.segments.length > 0) {
        ctx.store.addTranscribeSegments(
          transcript.id,
          d.segments.map((s) => ({
            speaker: s.speaker ?? null,
            startMs: s.startMs,
            endMs: s.endMs,
            text: s.text,
          })),
        );
      }
      return reply.code(201).send({
        transcript: ctx.store.getTranscribeTranscript(req.user.sub, transcript.id),
        segments: ctx.store.listTranscribeSegments(transcript.id),
      });
    });

    api.get("/transcripts/:id", async (req, reply) => {
      const id = Number((req.params as { id: string }).id);
      const transcript = Number.isInteger(id)
        ? ctx.store.getTranscribeTranscript(req.user.sub, id)
        : undefined;
      if (!transcript) return reply.code(404).send({ error: "not found" });
      return {
        transcript,
        segments: ctx.store.listTranscribeSegments(transcript.id),
      };
    });

    api.patch("/transcripts/:id", async (req, reply) => {
      const id = Number((req.params as { id: string }).id);
      const parsed = patchTranscriptSchema.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: "expected {title}" });
      const transcript = ctx.store.updateTranscribeTranscript(req.user.sub, id, parsed.data);
      if (!transcript) return reply.code(404).send({ error: "not found" });
      return { transcript };
    });

    api.patch("/transcripts/:id/speakers", async (req, reply) => {
      const id = Number((req.params as { id: string }).id);
      const parsed = renameSpeakerSchema.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: "expected {from, to}" });
      const to = parsed.data.to?.trim() ? parsed.data.to.trim() : null;
      if (
        !Number.isInteger(id) ||
        !ctx.store.renameTranscribeSpeaker(req.user.sub, id, parsed.data.from, to)
      ) {
        return reply.code(404).send({ error: "not found" });
      }
      return {
        segments: ctx.store.listTranscribeSegments(id),
      };
    });

    api.delete("/transcripts/:id", async (req, reply) => {
      const id = Number((req.params as { id: string }).id);
      if (!ctx.store.deleteTranscribeTranscript(req.user.sub, id)) {
        return reply.code(404).send({ error: "not found" });
      }
      return { deleted: true };
    });

    // --- cloud STT proxy (FR-006/FR-012) ---

    api.post("/stt", { bodyLimit: STT_BODY_LIMIT }, async (req, reply) => {
      const body = req.body;
      if (!Buffer.isBuffer(body) || body.length === 0) {
        return reply.code(400).send({ error: "expected the audio bytes as the request body" });
      }
      const upstream = cloudConfig(ctx, config, req.user.sub);
      if (!upstream) {
        return reply.code(424).send({ error: "cloud STT is not configured" });
      }
      const contentType = req.headers["content-type"] ?? "application/octet-stream";
      let res: Response;
      try {
        res = await (ctx.fetchImpl ?? fetch)(upstream.url, {
          method: "POST",
          headers: {
            "content-type": contentType,
            authorization: `Bearer ${upstream.apiKey}`,
          },
          body,
          signal: AbortSignal.timeout(STT_UPSTREAM_TIMEOUT_MS),
        } as RequestInit);
      } catch {
        return reply.code(502).send({ error: "stt_unreachable" });
      }
      const text = await res.text();
      if (!res.ok) {
        api.log.warn({ status: res.status }, "transcribe STT upstream error");
        return reply
          .code(502)
          .send({ error: "stt_upstream", upstreamStatus: res.status, detail: text.slice(0, 500) });
      }
      try {
        return reply.type("application/json").send(JSON.parse(text));
      } catch {
        return reply.type("application/json").send({ text });
      }
    });

    // --- settings (FR-006, US5) ---

    api.get("/settings", async (req) => settingsResponse(ctx, config, req.user.sub));

    api.put("/settings", async (req, reply) => {
      const parsed = putSettingsSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "invalid settings payload" });
      }
      const d = parsed.data;
      const sub = req.user.sub;

      if (d.backend !== undefined) {
        const settings = readSettings(ctx, sub);
        settings.backend = d.backend;
        writeSettings(ctx, sub, settings);
      }

      if (d.clearCredential) {
        ctx.store.deleteServiceCredential(sub, SERVICE);
      } else if (d.apiKey !== undefined || d.endpoint !== undefined) {
        const existing = ownCredential(ctx, sub);
        const endpoint = d.endpoint !== undefined ? (d.endpoint ?? "") : (existing?.endpoint ?? "");
        const apiKey = d.apiKey ?? existing?.apiKey;
        if (!apiKey) {
          return reply.code(400).send({ error: "apiKey required to set an endpoint" });
        }
        if (endpoint && !/^https?:\/\//.test(endpoint)) {
          return reply.code(400).send({ error: "endpoint must be an http(s) URL" });
        }
        ctx.store.saveServiceCredential({
          sub,
          service: SERVICE,
          url: endpoint || null,
          secretSealed: ctx.secrets.seal(apiKey),
        });
      }

      return settingsResponse(ctx, config, sub);
    });
  },
};
