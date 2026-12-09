"""
Build a brand-new, zero-overlap Tier-4c virgin blind holdout for Maskera v25 release validation.

STRICT VIRGIN BLIND PROTOCOL:
  - Excludes EVERY text from tmp/indep/corpora (Primary), tmp/indep/sealed_corpora (Sealed),
    tmp/indep/final_blind_corpora (Tier-4a), tmp/indep/final_blind_v24_corpora (Tier-4b),
    and training/data/train.jsonl via exact lowercase normalization AND 35-char alphanumeric
    prefix matching.
  - Every source is downloaded at a pinned revision / commit SHA.
  - Output lands in tmp/indep/final_blind_v25_corpora/ (gitignored) with a SHA-256 manifest.
  - NEVER run during the v25 experiment loop; evaluate ONLY once on the final frozen v25
    release candidate after explicit user approval ("kör blindtest").

Sources (100% untouched splits never used in Primary, Sealed, Tier-4a, or Tier-4b):
  1. KBLab/sucx3_ner (pinned SUC_REV, cased/dev.jsonl; Primary only used test.jsonl)
     -> suc3-dev-virgin-cased.jsonl & suc3-dev-virgin-lower.jsonl
  2. unimelb-nlp/wikiann@f0a3be6dc5564c0cc4150bb660144800a1f539d4
     (sv/train-00000-of-00001.parquet, deterministic seed-25 sample of 6,000 rows;
     Sealed used test, Tier-4b used validation)
     -> wikiann-v25-virgin-sv.jsonl
  3. MultiCoNER/multiconer_v2@4be2d62c912977ee26ed14d2553a4fe17ca3d980
     (SV-Swedish/sv_train.conll + sv_dev.conll, PER-only; Primary only used sv_test.conll)
     -> multiconer-v25-virgin-sv.jsonl
  4. community-datasets/swedish_medical_ner@637834ee9f899513f6d1382b8057c03a724f2fc8
     (unseen lt + wiki slices after excluding all Tier-4a and Tier-4b rows)
     -> lakartidningen-v25-2k.jsonl & med-wiki-v25-1500.jsonl
"""

import hashlib
import json
import random
import re
import sys
import tarfile
from pathlib import Path

import pyarrow.parquet as pq
from huggingface_hub import hf_hub_download

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "training"))
from benchmark_suc3_external_v20 import SUC_REPO, SUC_REV, detokenize_with_spans  # noqa: E402

REPO = Path(__file__).resolve().parents[2]
OUT = REPO / "tmp/indep/final_blind_v25_corpora"

WIKIANN_REV = "f0a3be6dc5564c0cc4150bb660144800a1f539d4"
MULTICONER_REV = "4be2d62c912977ee26ed14d2553a4fe17ca3d980"
MED_REV = "637834ee9f899513f6d1382b8057c03a724f2fc8"
WIKIANN_NAMES = ["O", "B-PER", "I-PER", "B-ORG", "I-ORG", "B-LOC", "I-LOC"]
SUC_TYPES = {"PRS": "PER", "LOC": "LOC", "ORG": "ORG"}
MULTICONER_PER = {
    "Artist",
    "Athlete",
    "Politician",
    "Scientist",
    "Cleric",
    "SportsManager",
    "OtherPER",
}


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
        REPO / "tmp/indep/final_blind_v24_corpora",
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


def build_suc3_dev_virgin(exact_excl: set[str], prefix_excl: set[str], manifest: dict):
    archive = hf_hub_download(SUC_REPO, "data/simple_tags/cased.tar.gz", repo_type="dataset", revision=SUC_REV)
    cased, lower = [], []
    seen = set()
    dropped = 0
    with tarfile.open(archive, "r:gz") as tf:
        dev_member = next((m for m in tf.getnames() if m.endswith("dev.jsonl")), None)
        if not dev_member:
            raise RuntimeError(f"Could not find dev.jsonl in {SUC_REPO}: {tf.getnames()}")
        for idx, line in enumerate(tf.extractfile(dev_member).read().decode("utf-8").splitlines()):
            row = json.loads(line)
            if len(row["tokens"]) < 4:
                continue
            text, spans = detokenize_with_spans(row["tokens"], row["ner_tags"])
            nt = norm(text)
            ap = alnum_prefix(text)
            if nt in seen or nt in exact_excl or (len(nt) >= 30 and ap in prefix_excl):
                dropped += 1
                continue
            seen.add(nt)
            exact_excl.add(nt)
            if len(nt) >= 30:
                prefix_excl.add(ap)
            gold = [
                {"start": s["start"], "end": s["end"], "type": SUC_TYPES[s["type"]]}
                for s in spans
                if s["type"] in SUC_TYPES
            ]
            is_clean = all(t == "O" for t in row["ner_tags"])
            rid = f"suc3-dev-v25-{idx}"
            cased.append({"id": rid, "text": text, "gold": gold, "clean": is_clean})
            lower.append({"id": f"{rid}-lower", "text": text.lower(), "gold": gold, "clean": is_clean})
    print(f"suc3-dev-virgin overlap exclusion: dropped {dropped} overlapping rows")
    write_jsonl("suc3-dev-virgin-cased", cased, manifest)
    write_jsonl("suc3-dev-virgin-lower", lower, manifest)


def build_wikiann_v25_virgin(exact_excl: set[str], prefix_excl: set[str], manifest: dict):
    local = hf_hub_download(
        "unimelb-nlp/wikiann",
        "sv/train-00000-of-00001.parquet",
        repo_type="dataset",
        revision=WIKIANN_REV,
    )
    t = pq.read_table(local)
    candidates = []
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
        candidates.append({"id": f"wikiann-v25-{idx}", "text": text, "gold": gold, "clean": len(gold) == 0})
    rng = random.Random(25)
    rng.shuffle(candidates)
    rows = candidates[:6000]
    for r in rows:
        nt = norm(r["text"])
        exact_excl.add(nt)
        if len(nt) >= 30:
            prefix_excl.add(alnum_prefix(nt))
    print(f"wikiann-v25-virgin overlap exclusion: dropped {dropped} overlapping rows (sampled {len(rows)}/{len(candidates)})")
    write_jsonl("wikiann-v25-virgin-sv", rows, manifest)


def build_multiconer_v25_virgin(exact_excl: set[str], prefix_excl: set[str], manifest: dict):
    rows = []
    seen = set()
    dropped = 0
    for fname in ("SV-Swedish/sv_dev.conll", "SV-Swedish/sv_train.conll"):
        local = hf_hub_download(
            "MultiCoNER/multiconer_v2",
            fname,
            repo_type="dataset",
            revision=MULTICONER_REV,
        )
        tokens, tags = [], []

        def flush():
            nonlocal dropped
            if len(tokens) < 4:
                return
            per_tags = [
                f"{t[:2]}PER" if len(t) > 2 and t[2:] in MULTICONER_PER else "O"
                for t in tags
            ]
            if not any(t != "O" for t in per_tags):
                return
            text, spans = detokenize_with_spans(tokens, per_tags)
            nt = norm(text)
            ap = alnum_prefix(text)
            if nt in seen or nt in exact_excl or (len(nt) >= 30 and ap in prefix_excl):
                dropped += 1
                return
            seen.add(nt)
            exact_excl.add(nt)
            if len(nt) >= 30:
                prefix_excl.add(ap)
            gold = [{"start": s["start"], "end": s["end"], "type": "PER"} for s in spans]
            rows.append({"id": f"multiconer-v25-{len(rows)}", "text": text, "gold": gold, "clean": False})

        for line in Path(local).open(encoding="utf-8"):
            line = line.strip()
            if not line:
                flush()
                tokens, tags = [], []
            elif line.startswith("#"):
                continue
            else:
                parts = line.split()
                if len(parts) >= 4:
                    tokens.append(parts[0])
                    tags.append(parts[-1])
        flush()
    print(f"multiconer-v25-virgin overlap exclusion: dropped {dropped} overlapping rows")
    write_jsonl("multiconer-v25-virgin-sv", rows, manifest)


def build_medical_v25_virgin(exact_excl: set[str], prefix_excl: set[str], manifest: dict):
    for split_name, out_name, limit in [
        ("lt", "lakartidningen-v25-2k", 2000),
        ("wiki", "med-wiki-v25-1500", 1500),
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
            rows.append({"id": f"{split_name}-v25-{sid or len(rows)}", "text": text, "gold": [], "clean": True})
            if len(rows) >= limit:
                break
        write_jsonl(out_name, rows, manifest)


if __name__ == "__main__":
    ex, px = load_exclusion_sets()
    print(
        f"Exclusion index: {len(ex)} exact texts, {len(px)} alnum-35 prefixes "
        "(primary + sealed + final_blind_v22 + final_blind_v24 + train)"
    )
    manifest = {}
    build_suc3_dev_virgin(ex, px, manifest)
    build_wikiann_v25_virgin(ex, px, manifest)
    build_multiconer_v25_virgin(ex, px, manifest)
    build_medical_v25_virgin(ex, px, manifest)
    (OUT / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    total = sum(v["texts"] for v in manifest.values())
    print(f"\nLocked virgin Tier-4c v25 blind set: {total} texts across {len(manifest)} corpora -> {OUT}")
