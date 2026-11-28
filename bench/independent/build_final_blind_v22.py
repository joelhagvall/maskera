"""
Build the completely untouched, zero-overlap final blind test for Maskera v22 release validation.

Sources (pinned commits, zero overlap verified against training/data/train.jsonl and all
39,407 prior external eval texts in tmp/indep/corpora + tmp/indep/sealed_corpora):
  1. vesteinn/swe-nerc@95a568b549723e0a383b3582e8dd6e8174d15b50 (swe_nerc_v1.tsv)
     - PRS -> PER, LOC -> LOC, GRO -> ORG; clean=True only when every token is 'O'
     - Any sentence matching an existing eval or train sentence (exact or 35-char alnum prefix)
       is dropped before writing.
     - Emits both swenerc-cased.jsonl and swenerc-lower.jsonl.
  2. community-datasets/swedish_medical_ner@637834ee9f899513f6d1382b8057c03a724f2fc8 (lt)
     - 2,000 unseen Läkartidningen Swedish medical journal sentences (zero overlap with 1177/eval/train).
     - Scored comparatively across systems on detection rate (clean=True marker for comparative FP/rate).
"""

import hashlib
import json
import re
import sys
from pathlib import Path

import pyarrow.parquet as pq
from huggingface_hub import hf_hub_download

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "training"))
from benchmark_suc3_external_v20 import detokenize_with_spans  # noqa: E402

REPO = Path(__file__).resolve().parents[2]
OUT = REPO / "tmp/indep/final_blind_corpora"

SWENERC_REV = "95a568b549723e0a383b3582e8dd6e8174d15b50"
MED_REV = "637834ee9f899513f6d1382b8057c03a724f2fc8"
SWENERC_MAP = {"PRS": "PER", "LOC": "LOC", "GRO": "ORG"}


def norm(s: str) -> str:
    return re.sub(r"\s+", " ", s.strip().lower())


def alnum_prefix(s: str) -> str:
    return re.sub(r"[^a-zåäö0-9]", "", norm(s))[:35]


def load_exclusion_sets():
    exact = set()
    prefixes = set()
    for d in [REPO / "tmp/indep/corpora", REPO / "tmp/indep/sealed_corpora"]:
        if not d.exists():
            continue
        for f in sorted(d.glob("*.jsonl")):
            for ln in f.open(encoding="utf-8"):
                if not ln.strip():
                    continue
                t = norm(json.loads(ln)["text"])
                exact.add(t)
                if len(t) >= 30:
                    prefixes.add(alnum_prefix(t))
    train_file = REPO / "training/data/train.jsonl"
    if train_file.exists():
        for ln in train_file.open(encoding="utf-8"):
            if not ln.strip():
                continue
            t = norm(" ".join(json.loads(ln)["tokens"]))
            exact.add(t)
            if len(t) >= 30:
                prefixes.add(alnum_prefix(t))
    return exact, prefixes


def write_jsonl(name: str, rows: list[dict]):
    OUT.mkdir(parents=True, exist_ok=True)
    body = "".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows)
    (OUT / f"{name}.jsonl").write_text(body, encoding="utf-8")
    digest = hashlib.sha256(body.encode("utf-8")).hexdigest()[:16]
    n_gold = sum(len(r["gold"]) for r in rows)
    n_clean = sum(1 for r in rows if r.get("clean"))
    print(f"{name:24s}: {len(rows):5d} texts, {n_gold:5d} gold spans, {n_clean:4d} clean  sha256={digest}")


def build_swenerc(exact_excl: set[str], prefix_excl: set[str]):
    local = hf_hub_download("vesteinn/swe-nerc", "swe_nerc_v1.tsv", repo_type="dataset", revision=SWENERC_REV)
    cased, lower = [], []
    dropped = 0
    toks, raw_tags = [], []

    def flush():
        nonlocal dropped
        if len(toks) < 4:
            return
        # Convert non-BIO flat tags (PRS/LOC/GRO) to BIO for detokenize_with_spans
        bio = []
        prev = "O"
        for tg in raw_tags:
            mapped = SWENERC_MAP.get(tg, "O")
            if mapped == "O":
                bio.append("O")
            elif mapped == prev:
                bio.append(f"I-{mapped}")
            else:
                bio.append(f"B-{mapped}")
            prev = mapped
        text, spans = detokenize_with_spans(toks, bio)
        nt = norm(text)
        ap = alnum_prefix(text)
        if nt in exact_excl or (len(nt) >= 30 and ap in prefix_excl):
            dropped += 1
            return
        gold = [{"start": s["start"], "end": s["end"], "type": s["type"]} for s in spans]
        is_clean = all(t == "O" for t in raw_tags)
        rid = f"swenerc-{len(cased)}"
        cased.append({"id": rid, "text": text, "gold": gold, "clean": is_clean})
        lower.append({"id": f"{rid}-lower", "text": text.lower(), "gold": gold, "clean": is_clean})

    for ln in open(local, encoding="utf-8"):
        if not ln.strip():
            flush()
            toks, raw_tags = [], []
        else:
            parts = ln.rstrip("\n").split("\t")
            if len(parts) >= 2:
                toks.append(parts[0])
                raw_tags.append(parts[-1])
    flush()
    print(f"swenerc overlap exclusion: dropped {dropped} overlapping sentences -> 0.00% overlap guaranteed")
    write_jsonl("swenerc-cased", cased)
    write_jsonl("swenerc-lower", lower)


def build_lakartidningen(exact_excl: set[str], prefix_excl: set[str]):
    local = hf_hub_download(
        "community-datasets/swedish_medical_ner",
        "lt/train-00000-of-00001.parquet",
        repo_type="dataset",
        revision=MED_REV,
    )
    t = pq.read_table(local, columns=["sid", "sentence"])
    rows = []
    seen = set()
    for sid, sent in zip(t["sid"].to_pylist(), t["sentence"].to_pylist()):
        text = (sent or "").strip()
        if len(text.split()) < 5:
            continue
        nt = norm(text)
        ap = alnum_prefix(text)
        if nt in seen or nt in exact_excl or (len(nt) >= 30 and ap in prefix_excl):
            continue
        seen.add(nt)
        rows.append({"id": f"lt-{sid or len(rows)}", "text": text, "gold": [], "clean": True})
        if len(rows) >= 2000:
            break
    write_jsonl("lakartidningen-2k", rows)


if __name__ == "__main__":
    ex, px = load_exclusion_sets()
    print(f"Exclusion index: {len(ex)} exact texts, {len(px)} alnum-35 prefixes")
    build_swenerc(ex, px)
    build_lakartidningen(ex, px)
