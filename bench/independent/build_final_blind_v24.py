"""
Build a brand-new, zero-overlap Tier-4b virgin blind holdout for Maskera v24 release validation.

STRICT VIRGIN BLIND PROTOCOL:
  - Excludes EVERY text from tmp/indep/corpora, tmp/indep/sealed_corpora,
    tmp/indep/final_blind_corpora (the v22/v23 blind set), and training/data/train.jsonl
    via exact lowercase normalization AND 35-char alphanumeric prefix matching.
  - Every source is downloaded at a pinned revision / commit SHA.
  - Output lands in tmp/indep/final_blind_v24_corpora/ (gitignored) with a SHA-256 manifest.
  - NEVER run during the experiment loop; evaluate ONLY once on the final frozen v24 candidate
    and baseline comparisons (v22g-s42, v23j-exp-roberta-soup, Presidio, swedish-pii).

Sources (100% untouched splits never used in v20-v23):
  1. UniversalNER/UNER_Swedish-Talbanken@dbb692085267da83a35d1e1d2c111671b3c7c46b
     (sv_talbanken-ud-dev.iob2 + sv_talbanken-ud-train.iob2; sealed only used test)
     -> uner-talbanken-virgin-cased.jsonl & uner-talbanken-virgin-lower.jsonl
  2. unimelb-nlp/wikiann@f0a3be6dc5564c0cc4150bb660144800a1f539d4
     (sv/validation-00000-of-00001.parquet; sealed only used test)
     -> wikiann-virgin-sv.jsonl
  3. community-datasets/swedish_medical_ner@637834ee9f899513f6d1382b8057c03a724f2fc8
     (lt unseen sentences after v22's 2k slice + wiki medical prose split)
     -> lakartidningen-v24-2k.jsonl & med-wiki-1500.jsonl
"""

import hashlib
import json
import re
import sys
import urllib.request
from pathlib import Path

import pyarrow.parquet as pq
from huggingface_hub import hf_hub_download

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "training"))
from benchmark_suc3_external_v20 import detokenize_with_spans  # noqa: E402

REPO = Path(__file__).resolve().parents[2]
OUT = REPO / "tmp/indep/final_blind_v24_corpora"

UNER_TALBANKEN_SHA = "dbb692085267da83a35d1e1d2c111671b3c7c46b"
WIKIANN_REV = "f0a3be6dc5564c0cc4150bb660144800a1f539d4"
MED_REV = "637834ee9f899513f6d1382b8057c03a724f2fc8"
WIKIANN_NAMES = ["O", "B-PER", "I-PER", "B-ORG", "I-ORG", "B-LOC", "I-LOC"]


def norm(s: str) -> str:
    return re.sub(r"\s+", " ", s.strip().lower())


def alnum_prefix(s: str) -> str:
    return re.sub(r"[^a-zåäö0-9]", "", norm(s))[:35]


def load_exclusion_sets():
    exact = set()
    prefixes = set()
    for d in [
        REPO / "tmp/indep/corpora",
        REPO / "tmp/indep/sealed_corpora",
        REPO / "tmp/indep/final_blind_corpora",
    ]:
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


def write_jsonl(name: str, rows: list[dict], manifest: dict):
    OUT.mkdir(parents=True, exist_ok=True)
    body = "".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows)
    (OUT / f"{name}.jsonl").write_text(body, encoding="utf-8")
    digest = hashlib.sha256(body.encode("utf-8")).hexdigest()
    n_gold = sum(len(r["gold"]) for r in rows)
    n_clean = sum(1 for r in rows if r.get("clean"))
    manifest[name] = {
        "texts": len(rows),
        "goldSpans": n_gold,
        "clean": n_clean,
        "sha256": digest,
    }
    print(f"{name:32s}: {len(rows):5d} texts, {n_gold:5d} gold spans, {n_clean:4d} clean  sha256={digest[:16]}")


def build_uner_virgin(exact_excl: set[str], prefix_excl: set[str], manifest: dict):
    cased, lower = [], []
    seen = set()
    dropped = 0
    for split in ("dev", "train"):
        url = (
            f"https://raw.githubusercontent.com/UniversalNER/UNER_Swedish-Talbanken/"
            f"{UNER_TALBANKEN_SHA}/sv_talbanken-ud-{split}.iob2"
        )
        req = urllib.request.Request(url, headers={"User-Agent": "maskera-v24-virgin-blind"})
        raw = urllib.request.urlopen(req, timeout=30).read().decode("utf-8")
        sent_id = None
        tokens, tags = [], []

        def flush():
            nonlocal dropped
            if len(tokens) < 4:
                return
            norm_tags = [t if t.split("-")[-1] in ("PER", "LOC", "ORG") else "O" for t in tags]
            text, spans = detokenize_with_spans(tokens, norm_tags)
            nt = norm(text)
            ap = alnum_prefix(text)
            if nt in seen or nt in exact_excl or (len(nt) >= 30 and ap in prefix_excl):
                dropped += 1
                return
            seen.add(nt)
            gold = [{"start": s["start"], "end": s["end"], "type": s["type"]} for s in spans]
            is_clean = all(t == "O" for t in tags)
            rid = sent_id or f"uner-v24-{split}-{len(cased)}"
            cased.append({"id": rid, "text": text, "gold": gold, "clean": is_clean})
            lower.append({"id": f"{rid}-lower", "text": text.lower(), "gold": gold, "clean": is_clean})

        for line in raw.splitlines():
            if line.startswith("# sent_id = "):
                sent_id = line.split("=", 1)[1].strip()
            elif not line.strip():
                flush()
                sent_id, tokens, tags = None, [], []
            elif line.startswith("#"):
                continue
            else:
                parts = line.split("\t")
                if len(parts) >= 3 and "-" not in parts[0] and "." not in parts[0]:
                    tokens.append(parts[1])
                    tags.append(parts[2])
        flush()

    print(f"uner-talbanken-virgin overlap exclusion: dropped {dropped} overlapping rows")
    write_jsonl("uner-talbanken-virgin-cased", cased, manifest)
    write_jsonl("uner-talbanken-virgin-lower", lower, manifest)


def build_wikiann_virgin(exact_excl: set[str], prefix_excl: set[str], manifest: dict):
    local = hf_hub_download(
        "unimelb-nlp/wikiann",
        "sv/validation-00000-of-00001.parquet",
        repo_type="dataset",
        revision=WIKIANN_REV,
    )
    t = pq.read_table(local)
    rows = []
    seen = set()
    dropped = 0
    for idx, (toks, tag_ids) in enumerate(zip(t["tokens"].to_pylist(), t["ner_tags"].to_pylist())):
        if len(toks) < 3:
            continue
        tags = [WIKIANN_NAMES[i] for i in tag_ids]
        text, spans = detokenize_with_spans(toks, tags)
        nt = norm(text)
        ap = alnum_prefix(text)
        if nt in seen or nt in exact_excl or (len(nt) >= 30 and ap in prefix_excl):
            dropped += 1
            continue
        seen.add(nt)
        gold = [{"start": s["start"], "end": s["end"], "type": s["type"]} for s in spans]
        rows.append({"id": f"wikiann-v24-{idx}", "text": text, "gold": gold, "clean": len(gold) == 0})
    print(f"wikiann-virgin overlap exclusion: dropped {dropped} overlapping rows")
    write_jsonl("wikiann-virgin-sv", rows, manifest)


def build_medical_virgin(exact_excl: set[str], prefix_excl: set[str], manifest: dict):
    for split_name, out_name, limit in [
        ("lt", "lakartidningen-v24-2k", 2000),
        ("wiki", "med-wiki-1500", 1500),
    ]:
        local = hf_hub_download(
            "community-datasets/swedish_medical_ner",
            f"{split_name}/train-00000-of-00001.parquet",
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
            exact_excl.add(nt)
            if len(nt) >= 30:
                prefix_excl.add(ap)
            rows.append({"id": f"{split_name}-v24-{sid or len(rows)}", "text": text, "gold": [], "clean": True})
            if len(rows) >= limit:
                break
        write_jsonl(out_name, rows, manifest)


if __name__ == "__main__":
    ex, px = load_exclusion_sets()
    print(f"Exclusion index: {len(ex)} exact texts, {len(px)} alnum-35 prefixes (primary + sealed + final_blind_v22 + train)")
    manifest = {}
    build_uner_virgin(ex, px, manifest)
    build_wikiann_virgin(ex, px, manifest)
    build_medical_virgin(ex, px, manifest)
    (OUT / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    total = sum(v["texts"] for v in manifest.values())
    print(f"\nLocked virgin Tier-4b v24 blind set: {total} texts across {len(manifest)} corpora -> {OUT}")
