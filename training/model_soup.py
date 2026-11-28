#!/usr/bin/env python3
"""
Uniform Model Soup across distilled student seeds initialized from the same teacher.

Because every student seed in a sweep starts from the exact same PRIMARY_TEACHER
checkpoint, their distilled weights stay in the same linear basin. Uniformly
averaging their PyTorch state_dicts before vocab-trim / ONNX export produces a
single student of identical size (43.25 MB q4) and 0 ms extra latency with lower
variance and stronger precision/recall balance (Wortsman et al., ICML 2022).

Usage:
    python3 training/model_soup.py <out_dir> <student_dir_1> <student_dir_2> [...]
"""
import json
import shutil
import subprocess
import sys
from pathlib import Path

import torch
from transformers import AutoModelForTokenClassification, AutoTokenizer


def main() -> None:
    if len(sys.argv) < 4:
        sys.exit("usage: model_soup.py <out_dir> <student_dir_1> <student_dir_2> [...]")

    out_dir = Path(sys.argv[1])
    src_dirs = [Path(p) for p in sys.argv[2:]]

    base_att_bytes = None
    for d in src_dirs:
        att = d / "privacy-attestation.json"
        if not att.is_file():
            sys.exit(f"{d} has no privacy-attestation.json; refusing to soup unattested weights")
        subprocess.run(["node", "verify_attestation.mjs", str(att)], check=True)
        raw = att.read_bytes()
        if base_att_bytes is None:
            base_att_bytes = raw
        elif raw != base_att_bytes:
            sys.exit(f"{d} attestation differs from {src_dirs[0]}; refusing to soup across data lineages")

    print(f"== Building uniform Model Soup from {len(src_dirs)} students -> {out_dir} ==", flush=True)
    base_model = AutoModelForTokenClassification.from_pretrained(src_dirs[0])
    base_cfg = json.loads((src_dirs[0] / "config.json").read_text(encoding="utf-8"))
    avg_state = {k: v.detach().to(torch.float64).clone() for k, v in base_model.state_dict().items()}

    for d in src_dirs[1:]:
        cfg = json.loads((d / "config.json").read_text(encoding="utf-8"))
        for key in ("num_hidden_layers", "hidden_size", "vocab_size", "num_labels"):
            if cfg.get(key) != base_cfg.get(key):
                sys.exit(f"{d} config.{key}={cfg.get(key)} != {base_cfg.get(key)}")
        m = AutoModelForTokenClassification.from_pretrained(d)
        sd = m.state_dict()
        for k in avg_state:
            if avg_state[k].is_floating_point():
                avg_state[k] += sd[k].detach().to(torch.float64)
            else:
                if not torch.equal(avg_state[k].to(sd[k].dtype), sd[k]):
                    sys.exit(f"Non-floating buffer {k} differs in {d}")

    n = float(len(src_dirs))
    final_state = {}
    orig_state = base_model.state_dict()
    for k, v in avg_state.items():
        if orig_state[k].is_floating_point():
            final_state[k] = (v / n).to(orig_state[k].dtype)
        else:
            final_state[k] = orig_state[k]

    base_model.load_state_dict(final_state)
    if out_dir.exists():
        shutil.rmtree(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    base_model.save_pretrained(out_dir)
    AutoTokenizer.from_pretrained(src_dirs[0]).save_pretrained(out_dir)
    shutil.copy2(src_dirs[0] / "privacy-attestation.json", out_dir / "privacy-attestation.json")
    print(f"== Saved Model Soup to {out_dir}/ ({len(src_dirs)} seeds averaged) ==", flush=True)


if __name__ == "__main__":
    main()
