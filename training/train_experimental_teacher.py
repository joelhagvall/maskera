"""
Experimental cross-architecture teacher trainer + word-aligned logit cacher.

Trains an arbitrary Hugging Face encoder (e.g. AI-Sweden-Models/roberta-large-1160k,
355M params, MIT license) on Maskera's 100% synthetic audited training data, then
caches per-word float16 logits over data/train.jsonl so distill.py can blend them
word-for-word with KB-BERT teachers into the standard 43 MB 8L KB-BERT student.

NOTE: Models distilled with non-CC0 teachers are strictly research experiments
unless explicitly approved for release. Production CC0 releases use train.py.

Usage:
    MASKERA_EXP_BASE_MODEL=AI-Sweden-Models/roberta-large-1160k \
      python train_experimental_teacher.py model-exp-roberta data/exp-roberta-logits.pt
"""

import hashlib
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import numpy as np
import torch
from datasets import load_dataset
from seqeval.metrics import classification_report, f1_score, precision_score, recall_score
from transformers import (
    AutoModelForTokenClassification,
    AutoTokenizer,
    DataCollatorForTokenClassification,
    EarlyStoppingCallback,
    Trainer,
    TrainingArguments,
    set_seed,
)

BASE_MODEL = os.environ.get("MASKERA_EXP_BASE_MODEL", "AI-Sweden-Models/roberta-large-1160k")
OUT_DIR = sys.argv[1] if len(sys.argv) > 1 else "model-exp-teacher"
OUT_LOGITS = sys.argv[2] if len(sys.argv) > 2 else "data/exp-teacher-logits.pt"
MAX_LEN = int(os.environ.get("MASKERA_MAX_LEN", "256"))
SEED = int(os.environ.get("MASKERA_SEED", "1337"))
set_seed(SEED)

# Fail-closed synthetic-only data check (identical to train.py).
subprocess.run(["node", "audit_data.mjs"], check=True)
subprocess.run(["node", "privacy_attestation.mjs", "data/privacy-attestation.json"], check=True)
with Path("data/privacy-attestation.json").open(encoding="utf-8") as handle:
    attestation = json.load(handle)
train_sha256 = attestation["train"]["sha256"]

LABELS = ["O", "B-PER", "I-PER", "B-LOC", "I-LOC", "B-ORG", "I-ORG", "B-ADR", "I-ADR"]
label2id = {l: i for i, l in enumerate(LABELS)}
id2label = {i: l for i, l in enumerate(LABELS)}

CLASS_WEIGHTS_RAW = os.environ.get("MASKERA_CLASS_WEIGHTS", "").strip()
CLASS_WEIGHTS = None
if CLASS_WEIGHTS_RAW:
    vals = [float(x.strip()) for x in CLASS_WEIGHTS_RAW.split(",") if x.strip()]
    if len(vals) != len(LABELS) or any(not np.isfinite(v) or v <= 0 for v in vals):
        sys.exit(f"MASKERA_CLASS_WEIGHTS must have {len(LABELS)} positive floats")
    CLASS_WEIGHTS = torch.tensor(vals, dtype=torch.float32)

device = (
    "cuda"
    if torch.cuda.is_available()
    else "mps"
    if torch.backends.mps.is_available()
    else "cpu"
)


def _native_bf16():
    return (
        device == "cuda"
        and torch.cuda.is_bf16_supported()
        and torch.cuda.get_device_capability()[0] >= 8
    )


USE_BF16 = _native_bf16()
if device == "cuda":
    torch.backends.cuda.matmul.allow_tf32 = True
    torch.backends.cudnn.allow_tf32 = True

print(f"== experimental teacher: {BASE_MODEL} | device={device} | bf16={USE_BF16} | seed={SEED} ==")

# BPE tokenizers (RoBERTa, GPT-2, DeBERTa) require add_prefix_space=True for is_split_into_words.
try:
    tokenizer = AutoTokenizer.from_pretrained(BASE_MODEL, add_prefix_space=True)
except TypeError:
    tokenizer = AutoTokenizer.from_pretrained(BASE_MODEL)

raw = load_dataset(
    "json",
    data_files={"train": "data/train.jsonl", "validation": "data/val.jsonl"},
)


def align(batch):
    tok = tokenizer(
        batch["tokens"],
        truncation=True,
        max_length=MAX_LEN,
        is_split_into_words=True,
    )
    all_labels = []
    for i, tags in enumerate(batch["tags"]):
        word_ids = tok.word_ids(batch_index=i)
        prev = None
        labels = []
        for wid in word_ids:
            if wid is None:
                labels.append(-100)
            elif wid != prev:
                labels.append(label2id[tags[wid]])
            else:
                labels.append(-100)
            prev = wid
        all_labels.append(labels)
    tok["labels"] = all_labels
    return tok


tokenized = raw.map(align, batched=True, remove_columns=raw["train"].column_names)

model = AutoModelForTokenClassification.from_pretrained(
    BASE_MODEL,
    num_labels=len(LABELS),
    id2label=id2label,
    label2id=label2id,
)

collator = DataCollatorForTokenClassification(tokenizer)


def compute_metrics(eval_pred):
    logits, labels = eval_pred
    preds = np.argmax(logits, axis=2)
    tl, tp = [], []
    for pred, lab in zip(preds, labels):
        a, b = [], []
        for p, l in zip(pred, lab):
            if l != -100:
                a.append(id2label[l])
                b.append(id2label[p])
        tl.append(a)
        tp.append(b)
    return {
        "precision": precision_score(tl, tp),
        "recall": recall_score(tl, tp),
        "f1": f1_score(tl, tp),
    }


args = TrainingArguments(
    output_dir=OUT_DIR,
    eval_strategy="epoch",
    save_strategy="epoch",
    learning_rate=float(os.environ.get("MASKERA_EXP_TRAIN_LR", "1.5e-5")),
    per_device_train_batch_size=int(os.environ.get("MASKERA_EXP_TRAIN_BATCH", "32")),
    gradient_accumulation_steps=int(os.environ.get("MASKERA_EXP_GRAD_ACCUM", "1")),
    per_device_eval_batch_size=64,
    num_train_epochs=float(os.environ.get("MASKERA_EXP_TRAIN_EPOCHS", "2")),
    weight_decay=0.01,
    warmup_ratio=0.08,
    lr_scheduler_type="cosine",
    logging_steps=100,
    save_total_limit=1,
    load_best_model_at_end=True,
    metric_for_best_model="f1",
    report_to="none",
    seed=SEED,
    bf16=USE_BF16,
    fp16=(device == "cuda" and not USE_BF16),
    dataloader_num_workers=int(os.environ.get("MASKERA_NUM_WORKERS", "4")),
)


class WeightedTokenTrainer(Trainer):
    def compute_loss(self, model, inputs, return_outputs=False, **kwargs):
        if CLASS_WEIGHTS is None:
            return super().compute_loss(model, inputs, return_outputs=return_outputs, **kwargs)
        labels = inputs.get("labels")
        outputs = model(**inputs)
        logits = outputs.logits
        weight = CLASS_WEIGHTS.to(logits.device, dtype=torch.float32)
        loss = torch.nn.functional.cross_entropy(
            logits.reshape(-1, len(LABELS)).float(),
            labels.reshape(-1),
            weight=weight,
            ignore_index=-100,
        )
        return (loss, outputs) if return_outputs else loss


trainer = WeightedTokenTrainer(
    model=model,
    args=args,
    train_dataset=tokenized["train"],
    eval_dataset=tokenized["validation"],
    data_collator=collator,
    compute_metrics=compute_metrics,
    callbacks=[EarlyStoppingCallback(early_stopping_patience=1)],
)

print("== training experimental teacher ==")
trainer.train()
metrics = trainer.evaluate()
print("== experimental teacher val metrics ==", json.dumps({k: round(v, 4) for k, v in metrics.items() if isinstance(v, float)}))

trainer.save_model(OUT_DIR)
tokenizer.save_pretrained(OUT_DIR)
for ckpt in Path(OUT_DIR).glob("checkpoint-*"):
    shutil.rmtree(ckpt, ignore_errors=True)

# Cache word-aligned float16 logits over data/train.jsonl in exact row order.
print(f"== caching word-aligned logits to {OUT_LOGITS} ==")
model = trainer.model.to(device).eval()
if USE_BF16:
    model = model.to(dtype=torch.bfloat16)

train_rows = [json.loads(line)["tokens"] for line in Path("data/train.jsonl").open(encoding="utf-8") if line.strip()]
num_rows = len(train_rows)
offsets = np.zeros(num_rows + 1, dtype=np.int64)
for idx, words in enumerate(train_rows):
    offsets[idx + 1] = offsets[idx] + len(words)
total_words = int(offsets[-1])
logits_buf = torch.zeros((total_words, len(LABELS)), dtype=torch.float16)
valid_buf = torch.zeros((total_words,), dtype=torch.bool)

infer_batch = int(os.environ.get("MASKERA_EXP_CACHE_BATCH", "128"))
with torch.no_grad():
    for start in range(0, num_rows, infer_batch):
        end = min(num_rows, start + infer_batch)
        batch_words = train_rows[start:end]
        enc = tokenizer(
            batch_words,
            truncation=True,
            max_length=MAX_LEN,
            padding=True,
            is_split_into_words=True,
            return_tensors="pt",
        )
        out = model(
            input_ids=enc["input_ids"].to(device),
            attention_mask=enc["attention_mask"].to(device),
        ).logits.detach().to("cpu", dtype=torch.float16)
        for bi in range(end - start):
            row_idx = start + bi
            row_off = int(offsets[row_idx])
            n_words = len(batch_words[bi])
            word_ids = enc.word_ids(batch_index=bi)
            prev = None
            for ti, wid in enumerate(word_ids):
                if wid is None or wid == prev:
                    continue
                if wid < n_words:
                    logits_buf[row_off + wid] = out[bi, ti]
                    valid_buf[row_off + wid] = True
                prev = wid
        if (start // infer_batch) % 100 == 0:
            print(f"   cached {end}/{num_rows} rows ({100.0 * end / num_rows:.1f}%)")

valid_pct = 100.0 * float(valid_buf.float().mean())
Path(OUT_LOGITS).parent.mkdir(parents=True, exist_ok=True)
torch.save(
    {
        "base_model": BASE_MODEL,
        "train_sha256": train_sha256,
        "num_rows": num_rows,
        "offsets": torch.from_numpy(offsets),
        "logits": logits_buf,
        "valid": valid_buf,
    },
    OUT_LOGITS,
)
size_mb = Path(OUT_LOGITS).stat().st_size / 1e6
print(f"== saved {OUT_LOGITS} ({size_mb:.1f} MB, {total_words} words, {valid_pct:.2f}% covered) ==")
