/**
 * DataForge V2 — Unsloth 2026.12 exporter.
 *
 * Emits TRL-taxonomy JSONL (Unsloth wraps the TRL trainers) plus a notebook
 * style `train.py`: `FastLanguageModel.from_pretrained(..., load_in_4bit=True)`,
 * `get_peft_model` LoRA, chat-template application and the trainer matching
 * the dataset type (SFTTrainer, DPOTrainer for preference, KTOTrainer /
 * GRPOTrainer for KTO / RL, UnslothTrainer continued pretraining for
 * pretrain — embeddings + LM head trained too, EOS appended per document).
 *
 * Runtime-environment agnostic: no DOM, no React.
 */

import type { Example } from '@/engine/types';
import type { RenderContext, SplitFileMap } from './jsonl';
import { buildTrlRows, pyDatasetFeatures } from './trl';
import { LORA_TARGET_MODULES } from './axolotl';

/** Placeholder used when no target model was selected. */
const MODEL_PLACEHOLDER = 'REPLACE_WITH_BASE_MODEL';

/**
 * Install command for the generated `train.py`, shared by the script header
 * and the bundle README. The script passes the warmup ratio as a fractional
 * `warmup_steps`, which transformers reads as a ratio from 5.2; Unsloth
 * 2026.12 also accepts transformers 4.x, hence the explicit floor. It accepts
 * old TRL releases too, but KTOTrainer silently ignores the `tools` column
 * before TRL 1.8, and old `datasets` releases, which lack the `Json` column
 * type before 4.7.
 */
export const UNSLOTH_INSTALL_COMMAND =
  'pip install "unsloth==2026.12.*" "transformers>=5.2" "trl>=1.8" "datasets>=4.7"';

/**
 * Dataset rows for Unsloth — the TRL 1.20 column taxonomy (Unsloth's trainers
 * are TRL trainers under the hood), except that SFT `tools` are a JSON string
 * here too. `load_dataset("json")` can merge the parameter schemas of all rows
 * into one struct and fill the gaps with nulls, which the chat template would
 * then print into the prompt. A string column reaches `to_text` unchanged.
 */
export function buildUnslothRows(
  examples: Example[],
  ctx: RenderContext,
): Record<string, unknown>[] {
  return buildTrlRows(examples, ctx).map((row) =>
    Array.isArray(row['tools']) ? { ...row, tools: JSON.stringify(row['tools']) } : row,
  );
}

/** Python list literal of module names. */
function pyModuleList(modules: string[]): string {
  return `[${modules.map((m) => `"${m}"`).join(', ')}]`;
}

/**
 * Modules that continued pretraining trains as full weights next to the LoRA
 * projections, so the model can absorb new-domain vocabulary. Unsloth moves
 * them here with a warning when they are listed as LoRA targets, and TRL
 * rejects LoRA on `lm_head`.
 */
export const PRETRAIN_MODULES_TO_SAVE: string[] = ['embed_tokens', 'lm_head'];

/** Trainer-specific sections of the Unsloth script. */
function trainerSection(ctx: RenderContext): {
  /** Standard-library import lines, placed above the third-party ones. */
  stdlibImports?: string;
  imports: string;
  body: string;
  modulesToSave?: string[];
} {
  // Continued pretraining wants a gentler rate than instruction tuning.
  const learningRate = ctx.options.datasetType === 'pretrain' ? '5e-5' : '2e-4';
  const configArgs = [
    'per_device_train_batch_size=2',
    'gradient_accumulation_steps=4',
    'num_train_epochs=3',
    `learning_rate=${learningRate}`,
    'lr_scheduler_type="cosine"',
    'warmup_steps=0.1',
    'logging_steps=10',
    'optim="adamw_8bit"',
    'output_dir="./outputs"',
  ];
  const argLines = (extra: string[]): string =>
    [...extra, ...configArgs].map((a) => `        ${a},`).join('\n');

  switch (ctx.options.datasetType) {
    case 'sft':
      return {
        stdlibImports: 'import json',
        imports: 'from trl import SFTConfig, SFTTrainer',
        body: `
def to_text(example):
    # "tools" is a JSON string; it is null or absent when a row has no tools.
    tools = example.get("tools")
    text = tokenizer.apply_chat_template(
        example["messages"],
        tools=json.loads(tools) if tools else None,
        tokenize=False,
    )
    return {"text": text}


dataset = dataset.map(to_text)

trainer = SFTTrainer(
    model=model,
    processing_class=tokenizer,
    train_dataset=dataset,
    args=SFTConfig(
${argLines(['dataset_text_field="text"', 'max_length=MAX_SEQ_LENGTH'])}
    ),
)`,
      };
    case 'preference':
      return {
        imports: 'from trl import DPOConfig, DPOTrainer',
        body: `
trainer = DPOTrainer(
    model=model,
    processing_class=tokenizer,
    train_dataset=dataset,
    args=DPOConfig(
${argLines(['max_length=MAX_SEQ_LENGTH', 'beta=0.1'])}
    ),
)`,
      };
    case 'kto':
      return {
        imports: 'from trl import KTOConfig, KTOTrainer',
        body: `
trainer = KTOTrainer(
    model=model,
    processing_class=tokenizer,
    train_dataset=dataset,
    args=KTOConfig(
${argLines(['max_length=MAX_SEQ_LENGTH', 'beta=0.1'])}
    ),
)`,
      };
    case 'rl':
      return {
        imports: 'from trl import GRPOConfig, GRPOTrainer',
        body: `
def reward_exact_answer(completions, answer, **kwargs):
    """Verifiable reward: 1.0 when the completion contains the expected answer."""
    rewards = []
    for completion, expected in zip(completions, answer):
        text = completion[-1]["content"] if isinstance(completion, list) else str(completion)
        rewards.append(1.0 if expected and expected in text else 0.0)
    return rewards


trainer = GRPOTrainer(
    model=model,
    processing_class=tokenizer,
    reward_funcs=[reward_exact_answer],
    train_dataset=dataset,
    args=GRPOConfig(
${argLines(['max_completion_length=MAX_SEQ_LENGTH'])}
    ),
)`,
      };
    case 'pretrain':
      return {
        imports: 'from unsloth import UnslothTrainer, UnslothTrainingArguments',
        modulesToSave: PRETRAIN_MODULES_TO_SAVE,
        body: `
EOS_TOKEN = tokenizer.eos_token


def add_eos(batch):
    # Mark document boundaries so packed sequences do not run together.
    return {"text": [text + EOS_TOKEN for text in batch["text"]]}


dataset = dataset.map(add_eos, batched=True)

trainer = UnslothTrainer(
    model=model,
    processing_class=tokenizer,
    train_dataset=dataset,
    args=UnslothTrainingArguments(
${argLines([
  'dataset_text_field="text"',
  'max_length=MAX_SEQ_LENGTH',
  'packing=True',
  'embedding_learning_rate=5e-6',
])}
    ),
)`,
      };
  }
}

/**
 * Build the Unsloth `train.py`: 4-bit base load at the model's recommended
 * sequence length, LoRA adapters over attention+MLP projections, then the
 * dataset-type-matched TRL trainer.
 */
export function buildUnslothScript(ctx: RenderContext, dataFiles: SplitFileMap): string {
  const { model } = ctx;
  const modelId = model?.hfId ?? MODEL_PLACEHOLDER;
  const maxSeqLen = model?.recommendedSeqLen ?? 4096;
  const trainFile = dataFiles.train ?? 'data/train.jsonl';
  const section = trainerSection(ctx);
  // SFT tools are a JSON string here, unlike in the TRL rows.
  const features = pyDatasetFeatures(
    ctx.options.datasetType,
    ctx.options.datasetType === 'sft' ? { tools: 'Value("string")' } : {},
  );
  const stdlibImports = section.stdlibImports === undefined ? '' : `${section.stdlibImports}\n\n`;
  const modulesToSave =
    section.modulesToSave === undefined
      ? ''
      : `\n    modules_to_save=${pyModuleList(section.modulesToSave)},`;

  return `"""Fine-tune ${modelId} with Unsloth 2026.12 — generated by DataForge Studio.

Install:
    ${UNSLOTH_INSTALL_COMMAND}

Run:
    python train.py
"""

${stdlibImports}from unsloth import FastLanguageModel
${features.importLine}
${section.imports}

MAX_SEQ_LENGTH = ${maxSeqLen}

model, tokenizer = FastLanguageModel.from_pretrained(
    model_name="${modelId}",
    max_seq_length=MAX_SEQ_LENGTH,
    load_in_4bit=True,
)

model = FastLanguageModel.get_peft_model(
    model,
    r=32,
    lora_alpha=64,
    lora_dropout=0.05,
    target_modules=${pyModuleList(LORA_TARGET_MODULES)},${modulesToSave}
    bias="none",
    use_gradient_checkpointing="unsloth",
    random_state=42,
)

${features.declaration}
dataset = load_dataset("json", data_files="${trainFile}", split="train", features=FEATURES)
${section.body}
trainer.train()
model.save_pretrained("./outputs/final")
tokenizer.save_pretrained("./outputs/final")
`;
}
