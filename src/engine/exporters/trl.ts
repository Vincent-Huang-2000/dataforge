/**
 * DataForge V2 — TRL 1.20 exporter.
 *
 * Emits column-typed JSONL per the TRL 1.20 dataset taxonomy plus a `train.py`
 * driving the matching trainer (SFTTrainer / DPOTrainer / KTOTrainer /
 * GRPOTrainer; SFTTrainer over raw text for pretrain) with a peft LoRA config
 * and `load_dataset("json", …)`.
 *
 * Runtime-environment agnostic: no DOM, no React.
 */

import type { DatasetType, Example } from '@/engine/types';
import {
  buildTextRows,
  renderMessages,
  renderToolDefinitions,
  type RenderContext,
  type SplitFileMap,
} from './jsonl';
import { LORA_TARGET_MODULES } from './axolotl';

/** Placeholder used when no target model was selected. */
const MODEL_PLACEHOLDER = 'REPLACE_WITH_BASE_MODEL';

/**
 * Install command for the generated `train.py`, shared by the script header
 * and the bundle README. The script passes the warmup ratio as a fractional
 * `warmup_steps`, because transformers 5.15 removed `warmup_ratio`. TRL 1.20
 * still allows transformers 4.x, where `warmup_steps` is a plain step count, so
 * the floor has to be spelled out here.
 */
export const TRL_INSTALL_COMMAND =
  'pip install "trl==1.20.0" "transformers>=5.2" peft datasets accelerate';

/**
 * `tools` column for preference and KTO rows: a JSON string, which TRL decodes
 * itself. `load_dataset("json")` may reject or null-pad a nested column when
 * the tool schemas differ between rows; a string is left alone.
 */
function toolsColumn(ex: Example): { tools?: string } {
  const tools = renderToolDefinitions(ex.tools);
  return tools === undefined ? {} : { tools: JSON.stringify(tools) };
}

/**
 * Dataset rows per the TRL 1.20 taxonomy:
 * - sft        → { messages, tools? }                        (conversational)
 * - preference → { prompt: msgs, chosen: msgs, rejected: msgs, tools? }
 * - kto        → { prompt: msgs, completion: msgs, label, tools? } (unpaired)
 * - rl         → { prompt: msgs, answer }                    (GRPO / RLVR)
 * - pretrain   → { text }                                    (language modeling)
 *
 * RL rows carry no tools: GRPOTrainer takes callables, not schemas from the data.
 */
export function buildTrlRows(examples: Example[], ctx: RenderContext): Record<string, unknown>[] {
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
        prompt: renderMessages(ex.messages, ctx, { context: 'prompt' }),
        chosen: renderMessages(ex.chosen ?? [], ctx),
        rejected: renderMessages(ex.rejected ?? [], ctx),
        ...toolsColumn(ex),
      }));
    case 'kto':
      return examples.map((ex) => ({
        prompt: renderMessages(ex.messages, ctx, { context: 'prompt' }),
        completion: renderMessages(ex.completion ?? [], ctx),
        label: ex.label ?? true,
        ...toolsColumn(ex),
      }));
    case 'rl':
      return examples.map((ex) => ({
        prompt: renderMessages(ex.messages, ctx, { context: 'prompt' }),
        answer: ex.answer ?? '',
      }));
    case 'pretrain':
      return buildTextRows(examples);
  }
}

/** Python list literal of the LoRA target modules. */
function pyTargetModules(): string {
  return `[${LORA_TARGET_MODULES.map((m) => `"${m}"`).join(', ')}]`;
}

/** Python dict literal for `load_dataset("json", data_files=…)`. */
function pyDataFiles(dataFiles: SplitFileMap): string {
  const entries = [`"train": "${dataFiles.train ?? 'data/train.jsonl'}"`];
  if (dataFiles.validation !== undefined) entries.push(`"validation": "${dataFiles.validation}"`);
  return `{${entries.join(', ')}}`;
}

/** `datasets` type of each column written by `buildTrlRows`, per dataset type. */
const COLUMN_TYPES: Record<DatasetType, Record<string, string>> = {
  sft: { messages: 'List(Json())', tools: 'List(Json())' },
  preference: {
    prompt: 'List(Json())',
    chosen: 'List(Json())',
    rejected: 'List(Json())',
    tools: 'Value("string")',
  },
  kto: {
    prompt: 'List(Json())',
    completion: 'List(Json())',
    label: 'Value("bool")',
    tools: 'Value("string")',
  },
  rl: { prompt: 'List(Json())', answer: 'Value("string")' },
  pretrain: { text: 'Value("string")' },
};

/**
 * Python that declares the dataset columns, plus the `datasets` import line it
 * needs. Without it, `load_dataset("json")` infers the columns from the first
 * 10 MB of the first split and fails when a field such as `tools` or
 * `tool_calls` first appears later in the file or only in another split.
 *
 * @param overrides Column types that differ from the TRL rows (Unsloth SFT).
 */
export function pyDatasetFeatures(
  type: DatasetType,
  overrides: Record<string, string> = {},
): { importLine: string; declaration: string } {
  const columns = Object.entries({ ...COLUMN_TYPES[type], ...overrides });
  const names = ['Json', 'List', 'Value'].filter((name) =>
    columns.some(([, columnType]) => columnType.includes(`${name}(`)),
  );
  return {
    importLine: `from datasets import ${['Features', ...names, 'load_dataset'].join(', ')}`,
    declaration: `# Declared up front: otherwise loading fails when a field first appears late in
# the file or only in the validation split.
FEATURES = Features(
    {
${columns.map(([name, columnType]) => `        "${name}": ${columnType},`).join('\n')}
    }
)`,
  };
}

/** Per-dataset-type trainer wiring. */
function trainerParts(type: DatasetType): {
  trainerImport: string;
  configClass: string;
  trainerClass: string;
  extraConfigArgs: string[];
  extraTrainerArgs: string[];
  preamble: string;
} {
  switch (type) {
    case 'sft':
      return {
        trainerImport: 'from trl import SFTConfig, SFTTrainer',
        configClass: 'SFTConfig',
        trainerClass: 'SFTTrainer',
        extraConfigArgs: ['max_length=MAX_LENGTH', 'packing=True'],
        extraTrainerArgs: [],
        preamble: '',
      };
    case 'preference':
      return {
        trainerImport: 'from trl import DPOConfig, DPOTrainer',
        configClass: 'DPOConfig',
        trainerClass: 'DPOTrainer',
        extraConfigArgs: ['max_length=MAX_LENGTH', 'beta=0.1'],
        extraTrainerArgs: [],
        preamble: '',
      };
    case 'kto':
      return {
        trainerImport: 'from trl import KTOConfig, KTOTrainer',
        configClass: 'KTOConfig',
        trainerClass: 'KTOTrainer',
        extraConfigArgs: ['max_length=MAX_LENGTH', 'beta=0.1'],
        extraTrainerArgs: [],
        preamble: '',
      };
    case 'rl':
      return {
        trainerImport: 'from trl import GRPOConfig, GRPOTrainer',
        configClass: 'GRPOConfig',
        trainerClass: 'GRPOTrainer',
        extraConfigArgs: ['max_completion_length=MAX_LENGTH'],
        extraTrainerArgs: ['reward_funcs=[reward_exact_answer]'],
        preamble: `

def reward_exact_answer(completions, answer, **kwargs):
    """Verifiable reward: 1.0 when the completion contains the expected answer.

    Replace with your own reward (math verification, code tests, ...).
    """
    rewards = []
    for completion, expected in zip(completions, answer):
        text = completion[-1]["content"] if isinstance(completion, list) else str(completion)
        rewards.append(1.0 if expected and expected in text else 0.0)
    return rewards

`,
      };
    case 'pretrain':
      // Language-modeling dataset: SFTTrainer trains on the raw `text` column.
      return {
        trainerImport: 'from trl import SFTConfig, SFTTrainer',
        configClass: 'SFTConfig',
        trainerClass: 'SFTTrainer',
        extraConfigArgs: ['dataset_text_field="text"', 'max_length=MAX_LENGTH', 'packing=True'],
        extraTrainerArgs: [],
        preamble: '',
      };
  }
}

/**
 * Build `train.py` for TRL 1.20: loads the exported JSONL with
 * `load_dataset("json")`, attaches a LoRA adapter via peft, and runs the
 * trainer matching the exported dataset type. Activation checkpointing is left
 * out of the config because every TRL config class already turns it on.
 */
export function buildTrlScript(ctx: RenderContext, dataFiles: SplitFileMap): string {
  const { options, model } = ctx;
  const parts = trainerParts(options.datasetType);
  const features = pyDatasetFeatures(options.datasetType);
  const modelId = model?.hfId ?? MODEL_PLACEHOLDER;
  const maxLength = model?.recommendedSeqLen ?? 4096;
  const hasValidation = dataFiles.validation !== undefined;

  const configArgs = [
    'output_dir="./outputs"',
    'num_train_epochs=3',
    'per_device_train_batch_size=2',
    'gradient_accumulation_steps=4',
    'learning_rate=2e-4',
    'lr_scheduler_type="cosine"',
    'warmup_steps=0.1',
    'bf16=True',
    'logging_steps=10',
    ...parts.extraConfigArgs,
  ];

  const trainerArgs = [
    'model=MODEL_ID',
    'args=config',
    'train_dataset=dataset["train"]',
    ...(hasValidation ? ['eval_dataset=dataset["validation"]'] : []),
    'peft_config=peft_config',
    ...parts.extraTrainerArgs,
  ];

  return `"""Fine-tune ${modelId} with TRL 1.20 — generated by DataForge Studio.

Install:
    ${TRL_INSTALL_COMMAND}

Run:
    python train.py
"""

${features.importLine}
from peft import LoraConfig
${parts.trainerImport}

MODEL_ID = "${modelId}"
MAX_LENGTH = ${maxLength}

${features.declaration}
dataset = load_dataset("json", data_files=${pyDataFiles(dataFiles)}, features=FEATURES)
${parts.preamble}
peft_config = LoraConfig(
    r=32,
    lora_alpha=64,
    lora_dropout=0.05,
    target_modules=${pyTargetModules()},
    task_type="CAUSAL_LM",
)

config = ${parts.configClass}(
${configArgs.map((a) => `    ${a},`).join('\n')}
)

trainer = ${parts.trainerClass}(
${trainerArgs.map((a) => `    ${a},`).join('\n')}
)
trainer.train()
trainer.save_model("./outputs/final")
`;
}
