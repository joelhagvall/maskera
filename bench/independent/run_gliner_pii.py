#!/usr/bin/env python3
"""
Benchmark GLiNER-PII open-weights models on the leak-free Swedish independent
corpora (ai4privacy-sv, multiconer-sv, sic2-sv; 11,057 texts) plus apples-to-apples
single-thread CPU latency on the shared 400-text seed42 sample.

Models:
  - gliner-multi-pii:  urchade/gliner_multi_pii-v1 (multilingual DeBERTa-v3-base)
  - gliner-nvidia-pii: nvidia/gliner-PII (DeBERTa-v3-large trained on Nemotron-PII)

Outputs:
  tmp/indep/preds/<system>/<corpus>.jsonl
  tmp/indep/preds/<system>/meta.json

Run:
  bench/.venv-gliner/bin/python bench/independent/run_gliner_pii.py
"""

from __future__ import annotations

import argparse
import hashlib
import importlib.metadata
import json
import os
import platform
import statistics
import time
from pathlib import Path
from typing import Any

import torch
from gliner import GLiNER

LATENCY_SEED = "seed42"
LATENCY_PER_CORPUS = 100
LATENCY_CORPORA = ("ai4privacy-sv", "multiconer-sv", "sic2-sv", "suc3-test-cased")
DEFAULT_CORPORA = ("sic2-sv", "multiconer-sv", "ai4privacy-sv")

MODELS: dict[str, dict[str, Any]] = {
    "gliner-multi-pii": {
        "repo": "urchade/gliner_multi_pii-v1",
        "labels": [
            "person",
            "organization",
            "location",
            "full address",
            "postal code",
            "email",
            "phone number",
            "Social Security Number",
            "credit card number",
        ],
        "threshold": 0.5,
        "batch_size": 16,
    },
    "gliner-nvidia-pii": {
        "repo": "nvidia/gliner-PII",
        "labels": [
            "person",
            "organization",
            "location",
            "street_address",
            "postcode",
            "email",
            "phone_number",
            "ssn",
            "credit_debit_card",
        ],
        "threshold": 0.5,
        "batch_size": 16,
    },
}


def hf_model_disk_bytes(repo_id: str) -> int | None:
    cache_dir = Path.home() / ".cache" / "huggingface" / "hub" / f"models--{repo_id.replace('/', '--')}"
    snapshots = cache_dir / "snapshots"
    if not snapshots.exists():
        return None
    dirs = sorted(snapshots.iterdir(), key=lambda p: p.stat().st_mtime, reverse=True)
    if not dirs:
        return None
    total = 0
    for f in dirs[0].rglob("*"):
        if f.is_file():
            try:
                total += f.resolve().stat().st_size
            except OSError:
                pass
    return total or None


def build_latency_sample(corpora_dir: Path) -> list[str]:
    texts: list[str] = []
    for name in LATENCY_CORPORA:
        path = corpora_dir / f"{name}.jsonl"
        if not path.exists():
            continue
        rows = [json.loads(line) for line in open(path, encoding="utf-8") if line.strip()]
        rows.sort(key=lambda r: hashlib.sha256(f"{LATENCY_SEED}:{name}:{r['id']}".encode()).hexdigest())
        texts.extend(r["text"] for r in rows[:LATENCY_PER_CORPUS])
    return texts


def measure_cpu_latency(model: GLiNER, labels: list[str], threshold: float, texts: list[str]) -> dict[str, Any]:
    prev_threads = torch.get_num_threads()
    torch.set_num_threads(1)
    model_cpu = model.to("cpu")
    model_cpu.eval()
    try:
        for t in texts[:10]:
            model_cpu.predict_entities(t, labels, threshold=threshold)
        times_ms: list[float] = []
        for t in texts:
            t0 = time.perf_counter()
            model_cpu.predict_entities(t, labels, threshold=threshold)
            times_ms.append((time.perf_counter() - t0) * 1000.0)
        times_sorted = sorted(times_ms)
        return {
            "sampleSize": len(times_ms),
            "meanMs": round(statistics.mean(times_ms), 1),
            "p50Ms": round(statistics.median(times_ms), 1),
            "p95Ms": round(times_sorted[int(len(times_sorted) * 0.95)], 1),
            "threads": 1,
        }
    finally:
        torch.set_num_threads(prev_threads)


def predict_batch(model: GLiNER, texts: list[str], labels: list[str], threshold: float) -> list[list[dict[str, Any]]]:
    if hasattr(model, "batch_predict_entities"):
        raw_batch = model.batch_predict_entities(texts, labels, threshold=threshold)
    else:
        raw_batch = [model.predict_entities(t, labels, threshold=threshold) for t in texts]
    out: list[list[dict[str, Any]]] = []
    for ents in raw_batch:
        out.append([{"start": int(e["start"]), "end": int(e["end"]), "label": str(e["label"])} for e in ents])
    return out


def run_model(system_id: str, cfg: dict[str, Any], corpora_dir: Path, out_root: Path, corpora: list[str], skip_latency: bool) -> None:
    out_dir = out_root / system_id
    out_dir.mkdir(parents=True, exist_ok=True)
    print(f"\n=== Loading {system_id} ({cfg['repo']}) ===", flush=True)
    model = GLiNER.from_pretrained(cfg["repo"])
    device = "mps" if torch.backends.mps.is_available() else "cpu"
    model = model.to(device)
    model.eval()
    labels = cfg["labels"]
    threshold = cfg["threshold"]
    batch_size = cfg["batch_size"]

    for corpus in corpora:
        out_path = out_dir / f"{corpus}.jsonl"
        if out_path.exists():
            print(f"  [{system_id}] {corpus}: cached, skipping", flush=True)
            continue
        rows = [json.loads(line) for line in open(corpora_dir / f"{corpus}.jsonl", encoding="utf-8") if line.strip()]
        t0 = time.perf_counter()
        with open(out_path, "w", encoding="utf-8") as f:
            for i in range(0, len(rows), batch_size):
                chunk = rows[i : i + batch_size]
                batch_preds = predict_batch(model, [r["text"] for r in chunk], labels, threshold)
                for row, preds in zip(chunk, batch_preds):
                    f.write(json.dumps({"id": row["id"], "preds": preds}, ensure_ascii=False) + "\n")
                done = min(i + batch_size, len(rows))
                if done % 1000 < batch_size or done == len(rows):
                    elapsed = time.perf_counter() - t0
                    rate = done / elapsed if elapsed > 0 else 0
                    print(f"  [{system_id}] {corpus}: {done}/{len(rows)} ({elapsed:.1f}s, {rate:.1f} texts/s on {device})", flush=True)

    latency = None
    if not skip_latency:
        lat_texts = build_latency_sample(corpora_dir)
        # Use 100-text subset if > 400 takes too long, or full 400 (note: DeBERTa-large CPU is ~200-400ms/text -> 400 texts ~ 2 min)
        print(f"  [{system_id}] Measuring single-thread CPU latency on {len(lat_texts)} texts...", flush=True)
        latency = measure_cpu_latency(model, labels, threshold, lat_texts)
        print(f"  [{system_id}] CPU latency: {latency}", flush=True)

    disk_bytes = hf_model_disk_bytes(cfg["repo"])
    meta = {
        "system": system_id,
        "repo": cfg["repo"],
        "labels": labels,
        "threshold": threshold,
        "inferenceDevice": device,
        "modelDiskBytes": disk_bytes,
        "modelDiskMb": round(disk_bytes / 1e6, 1) if disk_bytes else None,
        "cpuLatency": latency,
        "versions": {
            "gliner": importlib.metadata.version("gliner"),
            "torch": torch.__version__,
            "transformers": importlib.metadata.version("transformers"),
        },
        "hardware": platform.platform(),
        "measuredAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    with open(out_dir / "meta.json", "w", encoding="utf-8") as f:
        json.dump(meta, f, indent=2)
        f.write("\n")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--corpora-dir", default="tmp/indep/corpora")
    parser.add_argument("--out-dir", default="tmp/indep/preds")
    parser.add_argument("--models", default=",".join(MODELS))
    parser.add_argument("--corpora", default=",".join(DEFAULT_CORPORA))
    parser.add_argument("--skip-latency", action="store_true")
    args = parser.parse_args()

    corpora_dir = Path(args.corpora_dir)
    out_root = Path(args.out_dir)
    corpora = [c.strip() for c in args.corpora.split(",") if c.strip()]
    for system_id in [m.strip() for m in args.models.split(",") if m.strip()]:
        run_model(system_id, MODELS[system_id], corpora_dir, out_root, corpora, args.skip_latency)


if __name__ == "__main__":
    main()
