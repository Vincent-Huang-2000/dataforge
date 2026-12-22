/**
 * DataForge V2 — Axolotl 0.22 exporter.
 *
 * Emits a chat_template JSONL dataset plus an `axolotl.yaml` with 2026 QLoRA
 * defaults. Preference data uses `rl: dpo` with a user-defined dataset type
 * over flattened-text {prompt, chosen, rejected} columns; KTO uses `rl: kto`
 * over {prompt, completion, label}; RL/GRPO emits {prompt, answer} with a
 * config stub the user completes with reward functions. Pretrain emits
 * raw {text} rows read by a `type: completion` dataset with sample packing.
 *
 * Runtime-environment agnostic: no DOM, no React.
 */

import { stringify } from 'yaml';
import type { DatasetType, Example, ModelInfo } from '@/engine/types';
import {
  buildTextRows,
  flattenMessagesText,
  renderMessages,
  renderToolDefinitions,
  type RenderContext,
  type SplitFileMap,
} from './jsonl';

/** 2026 default LoRA projection targets (attention + MLP). */
export const LORA_TARGET_MODULES: string[] = [
  'q_proj',
  'k_proj',
  'v_proj',
  'o_proj',
  'gate_proj',
  'up_proj',
  'down_proj',
];

/** Placeholder used when no target model was selected. */
const BASE_MODEL_PLACEHOLDER = 'REPLACE_WITH_BASE_MODEL';

/**
 * Dataset rows for Axolotl per dataset type:
 * - sft        → { messages: canonical[], tools? } (chat_template consumption)
 * - preference → { prompt, chosen, rejected } flattened text
 * - kto        → { prompt, completion, label } flattened text
 * - rl         → { prompt, answer } flattened text
 * - pretrain   → { text } raw text (completion consumption)
 */
export function buildAxolotlRows(
  examples: Example[],
  ctx: RenderContext,
): Record<string, unknown>[] {
  switch (ctx.options.datasetType) {
    case 'sft':
      return examples.map((ex) => {
        const row: Record<string, unknown> = { messages: renderMessages(ex.messages, ctx) };
        const tools = renderToolDefinitions(ex.tools);
        if (tools !== undefined) row['tools'] = tools;
        return row;
      });
    case 'preference':
      return examples.map((ex) => ({
        prompt: flattenMessagesText(ex.messages, ctx, { context: 'prompt' }),
        chosen: flattenMessagesText(ex.chosen ?? [], ctx),
        rejected: flattenMessagesText(ex.rejected ?? [], ctx),
      }));
    case 'kto':
      return examples.map((ex) => ({
        prompt: flattenMessagesText(ex.messages, ctx, { context: 'prompt' }),
        completion: flattenMessagesText(ex.completion ?? [], ctx),
        label: ex.label ?? true,
      }));
    case 'rl':
      return examples.map((ex) => ({
        prompt: flattenMessagesText(ex.messages, ctx, { context: 'prompt' }),
        answer: ex.answer ?? '',
      }));
    case 'pretrain':
      return buildTextRows(examples);
  }
}

/**
 * Per-dataset-type dataset entries for the YAML `datasets:` list. Axolotl
 * selects its user-defined DPO / KTO strategy when `type` is a mapping of
 * field names, and rejects the strategy name given as a string.
 */
function datasetEntry(type: DatasetType, trainPath: string): Record<string, unknown> {
  switch (type) {
    case 'sft':
      return { path: trainPath, type: 'chat_template', field_messages: 'messages' };
    case 'preference':
      return {
        path: trainPath,
        split: 'train',
        type: { field_prompt: 'prompt', field_chosen: 'chosen', field_rejected: 'rejected' },
      };
    case 'kto':
      return {
        path: trainPath,
        split: 'train',
        type: { field_prompt: 'prompt', field_completion: 'completion', field_label: 'label' },
      };
    case 'rl':
      // No `type`: the rows already have the columns GRPO reads.
      return { path: trainPath, split: 'train' };
    case 'pretrain':
      return { path: trainPath, type: 'completion', field: 'text' };
  }
}

/** Gemma 4 runs flash attention only on its sliding-window layers. */
const GEMMA_4 = /^google\/gemma-4-/;

/**
 * Models whose classes refuse flash attention in transformers 5.27, the version
 * Axolotl 0.22 pins: multimodal Gemma 3, Llama 4, DeepSeek V3.2 / V4 and GLM-5.
 */
const NO_FLASH_ATTENTION =
  /^(google\/gemma-3-(4b|12b|27b)|meta-llama\/Llama-4|deepseek-ai\/DeepSeek-V(3\.2|4)|zai-org\/GLM-5)/;

/**
 * Attention settings for the target model. Models that refuse flash attention
 * get no setting, so transformers picks a backend they support.
 */
function attentionConfig(model: ModelInfo | undefined): Record<string, unknown> {
  const hfId = model?.hfId ?? '';
  if (NO_FLASH_ATTENTION.test(hfId)) return {};
  return {
    attn_implementation: 'flash_attention_2',
    ...(GEMMA_4.test(hfId) ? { gemma4_hybrid_attn_impl: true } : {}),
  };
}

/**
 * Build `axolotl.yaml`: base model from the registry entry, QLoRA defaults
 * (4-bit, r=32/alpha=64/dropout=0.05 over attention+MLP projections),
 * sequence_len from the model's recommended SFT length, sample packing for
 * SFT and pretrain when the model supports flash attention (without it, packed
 * samples can leak into each other), bf16 auto, cosine 2e-4 for 3 epochs. A
 * validation data file (when split files were emitted) is wired as
 * `test_datasets`.
 */
export function buildAxolotlConfig(ctx: RenderContext, dataFiles: SplitFileMap): string {
  const { options, model } = ctx;
  const type = options.datasetType;
  const trainPath = `./${dataFiles.train ?? 'data/train.jsonl'}`;
  const validationPath =
    dataFiles.validation !== undefined ? `./${dataFiles.validation}` : undefined;

  const attention = attentionConfig(model);
  const canPack = 'attn_implementation' in attention;

  const config: Record<string, unknown> = {
    base_model: model?.hfId ?? BASE_MODEL_PLACEHOLDER,
    model_type: 'AutoModelForCausalLM',
    tokenizer_type: 'AutoTokenizer',

    load_in_4bit: true,
    adapter: 'qlora',
    lora_r: 32,
    lora_alpha: 64,
    lora_dropout: 0.05,
    lora_target_modules: LORA_TARGET_MODULES,

    datasets: [datasetEntry(type, trainPath)],
    sequence_len: model?.recommendedSeqLen ?? 4096,

    micro_batch_size: 2,
    gradient_accumulation_steps: 4,
    num_epochs: 3,
    learning_rate: 2e-4,
    lr_scheduler: 'cosine',
    warmup_ratio: 0.1,
    bf16: 'auto',
    activation_checkpointing: true,
    ...attention,
    logging_steps: 10,
    output_dir: './outputs',
  };

  if (type === 'sft') {
    config['chat_template'] = 'tokenizer_default';
    config['sample_packing'] = canPack;
  } else if (type === 'pretrain') {
    config['sample_packing'] = canPack;
  } else if (type === 'preference') {
    config['rl'] = 'dpo';
  } else if (type === 'kto') {
    config['rl'] = 'kto';
    config['remove_unused_columns'] = false;
  } else {
    config['rl'] = 'grpo';
  }

  if (validationPath !== undefined && type === 'sft') {
    config['test_datasets'] = [
      { path: validationPath, split: 'train', type: 'chat_template', field_messages: 'messages' },
    ];
    config['val_set_size'] = 0;
  } else if (validationPath !== undefined && type === 'pretrain') {
    config['test_datasets'] = [{ path: validationPath, type: 'completion', field: 'text' }];
    config['val_set_size'] = 0;
  } else if (type === 'sft' || type === 'pretrain') {
    config['val_set_size'] = 0.05;
  }

  const header = [
    '# Axolotl 0.22 training config — generated by DataForge Studio',
    '# Run: axolotl train axolotl.yaml',
    ...(type === 'rl'
      ? [
          '# NOTE: GRPO requires reward functions — see the Axolotl RL docs and add',
          '# a `trl.reward_funcs` section before training.',
        ]
      : []),
    '',
  ].join('\n');
  return header + stringify(config);
}
