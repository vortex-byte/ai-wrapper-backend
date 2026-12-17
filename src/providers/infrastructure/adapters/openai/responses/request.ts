import type { NormalizedChatRequest } from '@/providers/domain/capabilities.ts';
import { imageToolSupported } from '@/providers/domain/capabilities.ts';
import { wrapUntrustedDocument } from '@/providers/domain/untrusted.ts';
import {
  CURATED_SKILL_IDS,
  IMAGE_GENERATION_OPTION_KEYS,
  IMAGE_GENERATION_OPTION_VALUES,
  MAX_CONTAINER_FILE_IDS,
  MAX_OUTPUT_COMPRESSION,
  MAX_PARTIAL_IMAGES,
  MIN_OUTPUT_COMPRESSION,
  OPENAI_OUTPUT_DIR,
  resolveReasoningEffort,
} from '../config.ts';
import { getLogger } from '@/observability/logger.ts';
import { isFirstPartyProvider, resolveDialect } from '@/providers/domain/dialect.ts';
import { createHash } from 'node:crypto';
import { supportsSamplingParams } from '../chat/request.ts';

function chatOnlyOverride(req: NormalizedChatRequest): boolean {
  return req.provider.config['useChatCompletions'] === true;
}

export function containerEnabled(req: NormalizedChatRequest): boolean {
  const container = req.container;
  if (container === undefined) return false;
  if (chatOnlyOverride(req)) return false;
  const dialect = resolveDialect(req.provider);
  if (!dialect.responses || !dialect.containers) return false;
  return container.codeExecution || (container.skills?.length ?? 0) > 0;
}

/**
 * The skills toolchain is served by the `shell` tool, which only some models accept (`gpt-4o`
 * rejects it). Models must opt in with `config.skillsShell`; everything else uses the
 * `code_interpreter` sandbox, which also generates documents.
 */
export function supportsSkillsShell(req: NormalizedChatRequest): boolean {
  if (req.model.config['skillsShell'] === true) return true;
  if (req.model.config['skillsShell'] === false) return false;
  return req.provider.config['skillsShell'] === true;
}

export function imageGenerationEnabled(req: NormalizedChatRequest): boolean {
  if (!imageToolSupported(req.model.capabilities)) return false;
  if (!req.responseModalities.includes('image')) return false;
  if (chatOnlyOverride(req)) return false;
  if (!resolveDialect(req.provider).responses) return false;
  return req.model.config['imageGeneration'] !== false;
}

export function responsesEnabled(req: NormalizedChatRequest): boolean {
  const dialect = resolveDialect(req.provider);
  if (!dialect.responses) return false;
  if (containerEnabled(req) || imageGenerationEnabled(req)) return true;
  if (!dialect.serverCompaction) return false;
  return (
    req.model.capabilities.compaction !== undefined ||
    req.messages.some((message) => message.parts.some((part) => part.type === 'compaction'))
  );
}

export function compactionConfig(req: NormalizedChatRequest): readonly unknown[] | undefined {
  const capability = req.model.capabilities.compaction;
  if (capability === undefined) return undefined;
  if (!resolveDialect(req.provider).serverCompaction) return undefined;
  const window = req.model.capabilities.contextWindow;
  const threshold = Math.min(
    window - 1,
    capability.triggerTokens ?? Math.max(1000, Math.floor(window * 0.8)),
  );
  return [{ type: 'compaction', compact_threshold: threshold }];
}

function outputDirAddendum(hasShell: boolean): string {
  const toolName = hasShell ? 'shell' : 'code_interpreter';
  return (
    `\n\nYou have access to the ${toolName} tool for execution. ` +
    `Choose whether to use this tool based on the user's request. ` +
    `Always save or copy every generated file (PDF, DOCX, XLSX, PPTX, images) ` +
    `directly under ${OPENAI_OUTPUT_DIR} so it can be downloaded by the user.`
  );
}

async function buildResponsesInput(req: NormalizedChatRequest): Promise<unknown[]> {
  const items: unknown[] = [];
  const lastUserIndex = req.messages.reduce(
    (acc, message, index) => (message.role === 'user' ? index : acc),
    -1,
  );

  for (const [index, message] of req.messages.entries()) {
    for (const part of message.parts) {
      if (part.type === 'compaction') items.push(part.payload);
    }

    const text = message.parts
      .filter((part) => part.type === 'text')
      .map((part) => (part as { text: string }).text)
      .join('');

    if (message.role === 'assistant') {
      if (text.length > 0) items.push({ role: 'assistant', content: text });
      continue;
    }

    const content: unknown[] = [];
    for (const part of message.parts) {
      if (part.type === 'image') {
        const base64 = Buffer.from(await part.file.read()).toString('base64');
        content.push({
          type: 'input_image',
          image_url: `data:${part.file.mimeType};base64,${base64}`,
          detail: 'auto',
        });
        continue;
      }
      if (part.type === 'document') {
        if (part.preferNative && resolveDialect(req.provider).documentInput.pdf === 'native') {
          const base64 = Buffer.from(await part.file.read()).toString('base64');
          content.push({
            type: 'input_file',
            filename: part.file.name,
            file_data: `data:${part.file.mimeType};base64,${base64}`,
          });
          continue;
        }
        if (part.extractedText !== undefined && part.extractedText.length > 0) {
          content.push({
            type: 'input_text',
            text: wrapUntrustedDocument(part.file.name, part.extractedText),
          });
          continue;
        }
      }
      if (part.type === 'text' && part.text.length > 0) {
        content.push({ type: 'input_text', text: part.text });
      }
    }

    if (index === lastUserIndex) {
      for (const file of req.inputFiles ?? []) {
        content.push({
          type: 'input_file',
          file_id: file.providerFileId,
          filename: file.filename,
        });
      }
    }

    items.push({
      role: 'user',
      content: content.length > 0 ? content : [{ type: 'input_text', text: ' ' }],
    });
  }

  if (items.length === 0) {
    items.push({ role: 'user', content: [{ type: 'input_text', text: ' ' }] });
  }
  return items;
}

function resolveSkills(req: NormalizedChatRequest): Array<Record<string, unknown>> {
  const configured = req.model.config['openaiSkills'];
  if (Array.isArray(configured)) {
    return dedupeSkills(
      configured.flatMap((entry) => {
        if (typeof entry === 'string' && entry.length > 0) {
          return [{ type: 'skill_reference', skill_id: entry, version: 'latest' }];
        }
        if (typeof entry === 'object' && entry !== null) {
          const id = (entry as { id?: unknown }).id;
          const version = (entry as { version?: unknown }).version;
          if (typeof id === 'string' && id.length > 0) {
            return [
              {
                type: 'skill_reference',
                skill_id: id,
                version: typeof version === 'string' && version.length > 0 ? version : 'latest',
              },
            ];
          }
        }
        return [];
      }),
    );
  }

  const skills: Array<Record<string, unknown>> = [];
  for (const skillId of req.container?.skills ?? []) {
    const curated = CURATED_SKILL_IDS[skillId];
    if (curated !== undefined) {
      skills.push({ type: 'skill_reference', skill_id: curated, version: 'latest' });
    }
  }
  return dedupeSkills(skills);
}

function dedupeSkills(skills: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const seen = new Set<string>();
  return skills.filter((skill) => {
    const id = skill['skill_id'];
    if (typeof id !== 'string') return false;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

function clampPartialImages(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value)) return null;
  return Math.min(MAX_PARTIAL_IMAGES, Math.max(0, value));
}

function clampOutputCompression(value: unknown, format: unknown): number | null {
  if (format !== 'jpeg' && format !== 'webp') return null;
  if (typeof value !== 'number' || !Number.isInteger(value)) return null;
  return Math.min(MAX_OUTPUT_COMPRESSION, Math.max(MIN_OUTPUT_COMPRESSION, value));
}

function warnDroppedImageOption(req: NormalizedChatRequest, key: string, value: unknown): void {
  getLogger().warn(
    {
      component: 'provider.openai',
      providerId: req.provider.providerId,
      modelId: req.model.modelId,
      option: key,
      value,
    },
    'dropped an image generation option the provider would reject',
  );
}

export function resolvedImageGenerationOptions(req: NormalizedChatRequest): Record<string, unknown> {
  const modelConfigured = req.model.config['imageGenerationOptions'];
  if (typeof modelConfigured === 'object' && modelConfigured !== null && !Array.isArray(modelConfigured)) {
    return modelConfigured as Record<string, unknown>;
  }
  const providerConfigured = req.provider.config['imageGenerationOptions'];
  if (typeof providerConfigured === 'object' && providerConfigured !== null && !Array.isArray(providerConfigured)) {
    return providerConfigured as Record<string, unknown>;
  }
  return {};
}

export function resolvedImageModel(req: NormalizedChatRequest): string | undefined {
  const turnModel = req.toolOptions?.imageGeneration?.model;
  if (turnModel !== undefined && turnModel.trim().length > 0) {
    return turnModel.trim();
  }
  const capability = req.model.capabilities.imageGeneration;
  if (capability?.model !== undefined && capability.model.trim().length > 0) {
    return capability.model.trim();
  }
  const providerModel = req.provider.config['imageModel'];
  if (typeof providerModel === 'string' && providerModel.trim().length > 0) {
    return providerModel.trim();
  }
  return undefined;
}

function imageGenerationTool(req: NormalizedChatRequest): Record<string, unknown> {
  const tool: Record<string, unknown> = { type: 'image_generation' };
  const targetModel = resolvedImageModel(req);
  if (targetModel !== undefined) {
    tool['model'] = targetModel;
  }

  const options = resolvedImageGenerationOptions(req);

  for (const key of IMAGE_GENERATION_OPTION_KEYS) {
    const value = options[key];
    if (typeof value !== 'string') continue;
    if (!IMAGE_GENERATION_OPTION_VALUES[key](value)) {
      warnDroppedImageOption(req, key, value);
      continue;
    }
    tool[key] = value;
  }

  const partialImages = options['partial_images'];
  if (partialImages !== undefined) {
    const resolved = clampPartialImages(partialImages);
    if (resolved === null) warnDroppedImageOption(req, 'partial_images', partialImages);
    else tool['partial_images'] = resolved;
  }

  const compression = options['output_compression'];
  if (compression !== undefined) {
    const resolved = clampOutputCompression(compression, tool['output_format']);
    if (resolved === null) warnDroppedImageOption(req, 'output_compression', compression);
    else tool['output_compression'] = resolved;
  }

  return tool;
}

function buildResponsesTools(req: NormalizedChatRequest): unknown[] {
  const tools: unknown[] = [];
  if (imageGenerationEnabled(req)) tools.push(imageGenerationTool(req));

  const container = req.container;
  if (container === undefined) return tools;

  const configuredFileIds = (req.inputFiles ?? []).map((file) => file.providerFileId);
  if (configuredFileIds.length > MAX_CONTAINER_FILE_IDS) {
    getLogger().warn(
      {
        component: 'provider.openai',
        providerId: req.provider.providerId,
        modelId: req.model.modelId,
        dropped: configuredFileIds.length - MAX_CONTAINER_FILE_IDS,
      },
      'dropped input files beyond the container limit',
    );
  }
  const fileIds = configuredFileIds.slice(0, MAX_CONTAINER_FILE_IDS);
  const skills = resolveSkills(req);
  const wantsShell = skills.length > 0 && supportsSkillsShell(req);

  if (wantsShell) {
    const environment =
      container.containerId !== undefined
        ? { type: 'container_reference', container_id: container.containerId }
        : {
            type: 'container_auto',
            ...(fileIds.length > 0 ? { file_ids: fileIds } : {}),
            skills,
          };
    tools.push({ type: 'shell', environment });
    return tools;
  }

  const ciContainer =
    container.containerId !== undefined
      ? container.containerId
      : { type: 'auto', ...(fileIds.length > 0 ? { file_ids: fileIds } : {}) };
  tools.push({ type: 'code_interpreter', container: ciContainer });
  return tools;
}

export async function buildResponsesRequest(
  req: NormalizedChatRequest,
): Promise<Record<string, unknown>> {
  const reasoningEffort = resolveReasoningEffort(req);
  const sampling = supportsSamplingParams(req.model, reasoningEffort);
  const tools = buildResponsesTools(req);

  const base = req.system !== undefined && req.system.trim().length > 0 ? req.system : '';
  const hasShell = tools.some((t) => (t as { type?: string }).type === 'shell');
  const instructions =
    `${base}${req.container !== undefined ? outputDirAddendum(hasShell) : ''}`.trimStart();
  const contextManagement = compactionConfig(req);
  const cacheKey =
    isFirstPartyProvider(req.provider) && instructions.length > 0
      ? createHash('sha256')
          .update(`${req.model.apiModelId}\n${instructions}`)
          .digest('hex')
          .slice(0, 32)
      : undefined;

  return {
    model: req.model.apiModelId,
    instructions,
    input: await buildResponsesInput(req),
    max_output_tokens: req.maxOutputTokens,
    stream: true,
    ...(cacheKey !== undefined ? { prompt_cache_key: cacheKey } : {}),
    store: req.model.config['storeResponses'] === true,
    truncation: contextManagement !== undefined ? 'auto' : 'disabled',
    safety_identifier: req.metadata.userIdHash,
    ...(sampling && typeof req.temperature === 'number' ? { temperature: req.temperature } : {}),
    ...(sampling && typeof req.topP === 'number' ? { top_p: req.topP } : {}),
    ...(typeof reasoningEffort === 'string' && reasoningEffort.length > 0
      ? { reasoning: { effort: reasoningEffort } }
      : {}),
    ...(tools.length > 0 ? { tools } : {}),
    ...(tools.some((tool) => (tool as { type?: string }).type === 'code_interpreter')
      ? { include: ['code_interpreter_call.outputs'] }
      : {}),
    ...(contextManagement !== undefined ? { context_management: contextManagement } : {}),
  };
}
