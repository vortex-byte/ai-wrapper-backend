import type { Clock, IdGenerator } from '@/clock/index.ts';
import type { Config } from '@/config/index.ts';
import { getLogger } from '@/observability/logger.ts';
import type { ProviderRegistry } from '@/providers/ports/provider-registry.ts';
import type { NormalizedChatRequest } from '@/providers/domain/capabilities.ts';
import type {
  GenerationRecord,
  GenerationRepository,
} from '@/generations/ports/generation-repository.ts';
import type { ConversationRepository } from '@/conversations/ports/conversation-repository.ts';
import type { Finalizer } from '@/generations/application/finalizer.ts';
import { Checkpointer } from '@/generations/application/checkpointer.ts';
import { AppError } from '@/errors.ts';
import { GenerationRun, type GenerationRunHooks } from './generation-run.ts';
import type { Subscriber } from './subscriber.ts';
import type { ArtifactSink } from '@/artifactsink/artifact-sink.ts';
import { ARTIFACT_FETCH_TIMEOUT_MS } from '@/artifactsink/artifact-sink.ts';
import type { PartType } from '@/conversations/domain/conversation.ts';

export interface EnqueueInput {
  readonly generation: GenerationRecord;
  readonly userMessageId: string;
  readonly assistantMessageId: string;
  readonly chatRequest: NormalizedChatRequest;
  readonly contextInfo: {
    readonly truncated: boolean;
    readonly droppedMessageCount?: number | undefined;
    readonly compactedMessageCount?: number | undefined;
    readonly reason?: 'context_window' | 'quota' | undefined;
  };
  readonly resume?:
    | {
        readonly textPartId: string;
        readonly text: string;
        readonly nextPosition: number;
        readonly seq: number;
        readonly position: number;
      }
    | undefined;
  readonly timeoutMs?: number | undefined;
  readonly hooks?: GenerationRunHooks | undefined;
}

export interface SubscribeResult {
  readonly found: boolean;
  readonly canReplay: boolean;
  readonly subscriber?: Subscriber | undefined;
}

export interface GenerationManagerDeps {
  readonly providerRegistry: ProviderRegistry;
  readonly clock: Clock;
  readonly idGen: IdGenerator;
  readonly config: Config;
  readonly finalizer?: Finalizer | undefined;
  readonly generationRepo?: GenerationRepository | undefined;
  readonly conversationRepo?: ConversationRepository | undefined;
  /** Hydrates provider-generated binaries (cloud containers). Absent ⇒ file parts fail. */
  readonly artifactSink?: ArtifactSink | undefined;
}

export class GenerationManager {
  private readonly runs = new Map<string, GenerationRun>();
  private readonly providerActiveRuns = new Map<string, number>();
  private readonly providerRegistry: ProviderRegistry;
  private readonly clock: Clock;
  private readonly idGen: IdGenerator;
  private readonly config: Config;
  private readonly finalizer?: Finalizer | undefined;
  private readonly generationRepo?: GenerationRepository | undefined;
  private readonly conversationRepo?: ConversationRepository | undefined;
  private readonly artifactSink?: ArtifactSink | undefined;
  isDraining = false;

  constructor(deps: GenerationManagerDeps) {
    this.providerRegistry = deps.providerRegistry;
    this.clock = deps.clock;
    this.idGen = deps.idGen;
    this.config = deps.config;
    this.finalizer = deps.finalizer;
    this.generationRepo = deps.generationRepo;
    this.conversationRepo = deps.conversationRepo;
    this.artifactSink = deps.artifactSink;
  }

  get activeCount(): number {
    return this.runs.size;
  }

  getRun(generationId: string): GenerationRun | undefined {
    return this.runs.get(generationId);
  }

  enqueue(input: EnqueueInput): GenerationRun {
    if (this.isDraining) {
      throw new AppError('service_busy', 'Server is shutting down', {
        details: { retryAfterSeconds: 5 },
      });
    }

    if (this.runs.size >= this.config.MAX_ACTIVE_GENERATIONS) {
      throw new AppError('service_busy', 'Max active generations reached', {
        details: { retryAfterSeconds: 5 },
      });
    }

    const providerId = input.chatRequest.provider.providerId;
    const providerMaxConcurrency =
      typeof input.chatRequest.provider.config['maxConcurrency'] === 'number'
        ? (input.chatRequest.provider.config['maxConcurrency'] as number)
        : undefined;

    if (providerMaxConcurrency !== undefined && providerMaxConcurrency > 0) {
      const currentActive = this.providerActiveRuns.get(providerId) ?? 0;
      if (currentActive >= providerMaxConcurrency) {
        throw new AppError('service_busy', 'Provider concurrency limit reached', {
          details: { retryAfterSeconds: 5, provider: input.chatRequest.provider.key },
        });
      }
    }

    const adapter = this.providerRegistry.get(input.chatRequest.provider.adapter);
    if (adapter === null) {
      throw new AppError(
        'internal_error',
        `No adapter registered for '${input.chatRequest.provider.adapter}'`,
      );
    }

    const checkpointer =
      this.generationRepo !== undefined
        ? new Checkpointer({
            generationId: input.generation.id,
            generationRepo: this.generationRepo,
            clock: this.clock,
            intervalMs: this.config.CHECKPOINT_INTERVAL_MS,
            maxBufferBytes: this.config.CHECKPOINT_MAX_BUFFER_BYTES,
            minFlushBytes: this.config.CHECKPOINT_MIN_BYTES,
          })
        : undefined;

    let messageFinalized = false;
    // Explicit annotation: the hooks reference `run`, which would be circular for inference.
    const run: GenerationRun = new GenerationRun({
      generation: input.generation,
      userMessageId: input.userMessageId,
      assistantMessageId: input.assistantMessageId,
      chatRequest: input.chatRequest,
      adapter,
      contextInfo: input.contextInfo,
      ...(input.resume !== undefined ? { resume: input.resume } : {}),
      clock: this.clock,
      idGen: this.idGen,
      config: {
        detachTimeoutSeconds: this.config.GENERATION_DETACH_TIMEOUT_SECONDS,
        ...(input.timeoutMs !== undefined ? { generationTimeoutMs: input.timeoutMs } : {}),
      },
      hooks: {
        onStart: async (genId) => {
          if (this.generationRepo !== undefined) {
            await this.generationRepo.markGenerating(genId, this.clock.now());
          }
          if (input.hooks?.onStart !== undefined) {
            await input.hooks.onStart(genId);
          }
        },
        onPartStarted: async (part) => {
          if (this.conversationRepo !== undefined) {
            const partType: PartType =
              part.type === 'text' ? 'text' : part.type === 'image' ? 'image' : 'generated_file';
            const data: Record<string, unknown> = {};
            if (part.name !== undefined) data['name'] = part.name;
            if (part.mimeType !== undefined) data['mimeType'] = part.mimeType;
            await this.conversationRepo.insertParts([
              {
                id: part.partId,
                messageId: input.assistantMessageId,
                position: part.position,
                type: partType,
                // `generated_file`/`image` parts stay `streaming` until the ArtifactSink links
                // the stored bytes — the DB CHECK forbids `complete` without a `file_id`.
                status: 'streaming',
                textContent: part.type === 'text' ? '' : null,
                data,
                fileId: null,
                createdAt: this.clock.now(),
                updatedAt: this.clock.now(),
              },
            ]);
          }
          if (input.hooks?.onPartStarted !== undefined) {
            await input.hooks.onPartStarted(part);
          }
        },
        onCompaction: async (compaction) => {
          if (this.conversationRepo !== undefined) {
            await this.conversationRepo.insertParts([
              {
                id: compaction.partId,
                messageId: input.assistantMessageId,
                position: compaction.position,
                type: 'compaction',
                // Replayed verbatim on later turns, so it is terminal the moment it arrives.
                status: 'complete',
                textContent: null,
                data: { provider: compaction.provider, payload: compaction.payload },
                fileId: null,
                createdAt: this.clock.now(),
                updatedAt: this.clock.now(),
              },
            ]);
          }
          if (input.hooks?.onCompaction !== undefined) {
            await input.hooks.onCompaction(compaction);
          }
        },
        onArtifact: async (artifact) => {
          if (this.artifactSink === undefined) return null;
          const fetchArtifactStream = adapter.fetchArtifactStream?.bind(adapter);
          if (fetchArtifactStream === undefined && artifact.bytes === undefined) return null;
          const provider = input.chatRequest.provider;
          return await this.artifactSink.hydrate(
            {
              partId: artifact.partId,
              userId: input.generation.userId,
              conversationId: input.generation.conversationId,
              messageId: input.assistantMessageId,
              providerFileId: artifact.providerFileId,
              filename: artifact.filename,
              ...(artifact.mimeType !== undefined ? { mimeType: artifact.mimeType } : {}),
              ...(artifact.sizeBytes !== undefined ? { sizeBytes: artifact.sizeBytes } : {}),
              ...(artifact.bytes !== undefined ? { bytes: artifact.bytes } : {}),
              ...(artifact.revisedPrompt !== undefined
                ? { revisedPrompt: artifact.revisedPrompt }
                : {}),
              providerKey: provider.key,
            },
            async (providerFileId) => {
              if (fetchArtifactStream === undefined) {
                throw new Error('adapter cannot download artifacts');
              }
              return await fetchArtifactStream(providerFileId, {
                provider,
                // A hung download must obey run cancel/timeout/shutdown; a fetch-only timeout
                // of 60 s x 3 attempts otherwise ignores the run's abort and starves the heartbeat.
                signal: AbortSignal.any([
                  run.abortSignal,
                  AbortSignal.timeout(ARTIFACT_FETCH_TIMEOUT_MS),
                ]),
              });
            },
          );
        },
        onTextChunk: (partId, chunk, lastEventSeq) => {
          checkpointer?.append(partId, chunk, lastEventSeq);
          input.hooks?.onTextChunk?.(partId, chunk, lastEventSeq);
        },
        onHeartbeat: async (genId) => {
          if (checkpointer !== undefined) {
            await checkpointer.flush();
          }
          // Text-free phases never flush, so prove liveness on its own; without this the
          // reaper finalizes healthy thinking/tool runs after 45 s and the answer is lost.
          if (this.generationRepo !== undefined) {
            await this.generationRepo.touchHeartbeat(genId, this.clock.now());
          }
          if (input.hooks?.onHeartbeat !== undefined) {
            await input.hooks.onHeartbeat(genId);
          }
        },
        onFailure: async (failure) => {
          if (this.conversationRepo === undefined) return;
          if (input.resume === undefined) {
            await this.conversationRepo.insertParts([
              {
                id: this.idGen.uuidv7(),
                messageId: input.assistantMessageId,
                position: failure.partPosition,
                type: 'text',
                status: 'failed',
                textContent: null,
                data: { error: { code: failure.code, message: failure.message } },
                fileId: null,
                createdAt: this.clock.now(),
                updatedAt: this.clock.now(),
              },
            ]);
          }
          if (messageFinalized) return;
          await this.conversationRepo.updateMessage(input.assistantMessageId, {
            status: 'failed',
            finishReason: 'error',
            completedAt: this.clock.now(),
          });
        },
        onFinalize: async (outcome) => {
          if (checkpointer !== undefined) {
            await checkpointer.dispose();
          }

          // A throwing finalizer (DB stress, pool exhaustion) must not leak this run into the
          // manager's map: a leaked entry grows activeCount forever and eventually wedges
          // admission and shutdown drain.
          try {
            if (this.finalizer !== undefined) {
              await this.finalizer.finalize({
                generationId: run.generationId,
                status: outcome.status,
                finishReason: outcome.finishReason,
                error: outcome.error,
                accumulatedText: outcome.accumulatedText,
                usage: outcome.usage,
                ...(outcome.continuation === true ? { continuation: true } : {}),
                ...(outcome.providerAccepted !== undefined
                  ? { providerAccepted: outcome.providerAccepted }
                  : {}),
                ...(outcome.cancelReason !== undefined ? { cancelReason: outcome.cancelReason } : {}),
                ...(outcome.fallbackPartId !== undefined
                  ? { fallbackPartId: outcome.fallbackPartId }
                  : {}),
              });
              messageFinalized = true;
            }
          } catch (err) {
            getLogger().error(
              { err, generationId: run.generationId },
              'finalization failed; the reaper remains the backstop',
            );
          } finally {
            this.runs.delete(run.generationId);
            if (providerMaxConcurrency !== undefined && providerMaxConcurrency > 0) {
              const current = this.providerActiveRuns.get(providerId) ?? 0;
              if (current <= 1) {
                this.providerActiveRuns.delete(providerId);
              } else {
                this.providerActiveRuns.set(providerId, current - 1);
              }
            }
          }

          const providerKey = input.chatRequest.provider.key;
          const modelKey = input.chatRequest.model.apiModelId;

          const durationSeconds = run.durationSeconds(this.clock.now());
          const ttftSeconds = run.timeToFirstTokenSeconds;
          const runFailed = outcome.status === 'failed';
          const runMeta = {
            generationId: run.generationId,
            provider: providerKey,
            model: modelKey,
            status: outcome.status,
            finishReason: outcome.finishReason,
            durationMs: durationSeconds === null ? null : Math.round(durationSeconds * 1000),
            ttftMs: ttftSeconds === null ? null : Math.round(ttftSeconds * 1000),
            errorCategory: outcome.error?.code ?? null,
            ...(outcome.error !== undefined
              ? { errorDetail: outcome.error.detail ?? null }
              : {}),
          };
          if (runFailed && outcome.error?.retryable !== false) {
            getLogger().error(runMeta, 'generation run finished');
          } else if (runFailed) {
            getLogger().warn(runMeta, 'generation run finished');
          } else {
            getLogger().info(runMeta, 'generation run finished');
          }

          if (input.hooks?.onFinalize !== undefined) {
            await input.hooks.onFinalize(outcome);
          }
        },
      },
    });

    if (providerMaxConcurrency !== undefined && providerMaxConcurrency > 0) {
      this.providerActiveRuns.set(providerId, (this.providerActiveRuns.get(providerId) ?? 0) + 1);
    }
    this.runs.set(run.generationId, run);

    getLogger().info(
      {
        generationId: run.generationId,
        provider: input.chatRequest.provider.key,
        model: input.chatRequest.model.apiModelId,
        activeGenerations: this.runs.size,
      },
      'generation run started',
    );

    void run.start();

    return run;
  }

  subscribe(generationId: string, lastEventSeq?: number): SubscribeResult {
    const run = this.runs.get(generationId);
    if (run === undefined) {
      return { found: false, canReplay: false };
    }

    const subId = this.idGen.uuidv7();
    const result = run.subscribe(subId, lastEventSeq);

    return {
      found: true,
      canReplay: result.canReplay,
      subscriber: result.subscriber,
    };
  }

  cancel(generationId: string, reason = 'user_cancel'): boolean {
    const run = this.runs.get(generationId);
    if (run === undefined) return false;
    run.abort(reason);
    return true;
  }

  /** Initiates graceful shutdown, draining active runs before aborting remaining executions. */
  async shutdown(drainTimeoutSeconds?: number): Promise<void> {
    this.isDraining = true;
    const timeout = (drainTimeoutSeconds ?? this.config.SHUTDOWN_DRAIN_SECONDS) * 1000;
    const deadline = this.clock.now().getTime() + timeout;

    while (this.runs.size > 0 && this.clock.now().getTime() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    if (this.runs.size > 0) {
      for (const run of this.runs.values()) {
        run.abort('shutdown');
      }

      const graceDeadline = this.clock.now().getTime() + 2000;
      while (this.runs.size > 0 && this.clock.now().getTime() < graceDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
  }
}
