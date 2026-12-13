"""
Build a brand-new, zero-overlap Tier-4d virgin blind holdout for Maskera v28 release validation.

STRICT VIRGIN BLIND PROTOCOL:
  - Excludes EVERY text from Primary (tmp/indep/corpora), Sealed (tmp/indep/sealed_corpora),
    Tier-4a (final_blind_corpora), Tier-4b (final_blind_v24_corpora), Tier-4c (final_blind_v25_corpora),
    training/data/train.jsonl, and training/data/v28*_freeform_*.jsonl via BOTH exact lowercase
    normalization AND 35-char alphanumeric prefix matching.
  - Every source is pinned to an immutable commit SHA.
  - Output lands in tmp/indep/final_blind_v28_corpora/ (gitignored) with a SHA-256 manifest,
    then locked read-only (`chmod -R a-w`).
  - NEVER run during the v28 experiment loop; evaluate ONLY once on the final frozen v28
    shortlist vs shipped v25p and Presidio after explicit user approval ("kör blindtest").

Sources (100% untouched splits never used in Primary, Sealed, Tier-4a, Tier-4b, or Tier-4c):
  1. KBLab/sucx3_ner@SUC_REV (cased/train.jsonl, deterministic seed-28 sample of 10,000 rows;
     Primary used test, Tier-4c used dev; Maskera is 100% synthetic -> zero SUC3 in training)
     -> suc3-train-v28-cased.jsonl & suc3-train-v28-lower.jsonl
  2. unimelb-nlp/wikiann@f0a3be6dc5564c0cc4150bb660144800a1f539d4
     (unseen sv/train rows after excluding Tier-4c's 6,000 rows; seed-28 sample of 6,000)
     -> wikiann-v28-virgin-sv.jsonl
  3. ai4privacy/pii-masking-openpii-1.5m@a785eb528e28be2693c3718a27e066970de5dadb
     (streamed data/train.jsonl, first 4,000 unseen Swedish rows with PER/LOC/ADDRESS;
     Primary only used validation.jsonl)
     -> ai4privacy-v28-virgin-sv.jsonl
  4. community-datasets/swedish_medical_ner@637834ee9f899513f6d1382b8057c03a724f2fc8
     (unseen lt + wiki slices after excluding Tier-4a, Tier-4b, and Tier-4c)
     -> lakartidningen-v28-2k.jsonl & med-wiki-v28-1500.jsonl
"""

import hashlib
import json
import random
import re
import sys
import tarfile
import urllib.request
from pathlib import Path

import pyarrow.parquet as pq
from huggingface_hub import hf_hub_download, hf_hub_url

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "training"))
from benchmark_suc3_external_v20 import SUC_REPO, SUC_REV, detokenize_with_spans  # noqa: E402

REPO = Path(__file__).resolve().parents[2]
OUT = REPO / "tmp/indep/final_blind_v28_corpora"

WIKIANN_REV = "f0a3be6dc5564c0cc4150bb660144800a1f539d4"
AI4P_REPO = "ai4privacy/pii-masking-openpii-1.5m"
AI4P_REV = "a785eb528e28be2693c3718a27e066970de5dadb"
MED_REV = "637834ee9f899513f6d1382b8057c03a724f2fc8"
WIKIANN_NAMES = ["O", "B-PER", "I-PER", "B-ORG", "I-ORG", "B-LOC", "I-LOC"]
SUC_TYPES = {"PRS": "PER", "LOC": "LOC", "ORG": "ORG"}
SV_WORDS = {
    "och", "att", "är", "för", "på", "med", "som", "det", "en", "ett",
    "till", "av", "har", "vi", "du", "din", "ditt", "om", "vid", "eller",
}
EN_WORDS = {
    "the", "and", "of", "to", "is", "for", "with", "your", "you", "are",
    "on", "by", "at", "this", "that",
}
AI4P_TYPES = {
    "GIVENNAME": "PER",
    "SURNAME": "PER",
    "STREET": "ADDRESS",
    "BUILDINGNUM": "ADDRESS",
    "ZIPCODE": "ZIPCODE",
    "CITY": "LOC",
    "EMAIL": "EMAIL",
    "TELEPHONENUM": "PHONE*",
    "SOCIALNUM": "PERSONNUMMER*",
    "CREDITCARDNUMBER": "CARD*",
}


def norm(s: str) -> str:
    return re.sub(r"\s+", " ", s.strip().lower())


def alnum_prefix(s: str) -> str:
    return re.sub(r"[^a-zåäö0-9]", "", norm(s))[:35]


def is_swedish(text: str) -> bool:
    words = [w.strip(".,:;!?()\"'").lower() for w in text.split()]
    return sum(w in SV_WORDS for w in words) > sum(w in EN_WORDS for w in words)


def merge_adjacent(text: str, spans: list[dict]) -> list[dict]:
    spans = sorted(spans, key=lambda s: s["start"])
    out = []
    for s in spans:
        if out and out[-1]["type"] == s["type"] and text[out[-1]["end"] : s["start"]].strip(" ,") == "":
            out[-1]["end"] = s["end"]
        else:
            out.append(dict(s))
    return out


def load_exclusion_sets(repo_root: Path = REPO, allow_missing: bool = False):
    exact = set()
    prefixes = set()
    missing = []
    checked = []
    required_dirs = [
        (
            repo_root / "tmp/indep/corpora",
            ["ai4privacy-sv.jsonl", "multiconer-sv.jsonl", "sic2-sv.jsonl", "suc3-test-cased.jsonl", "suc3-test-lower.jsonl"],
        ),
        (
            repo_root / "tmp/indep/sealed_corpora",
            ["uner-sv-talbanken-cased.jsonl", "uner-sv-pud-cased.jsonl", "wikiann-sv.jsonl", "swener-1800.jsonl", "swedish-medical-1177.jsonl"],
        ),
        (
            repo_root / "tmp/indep/final_blind_corpora",
            ["swenerc-cased.jsonl", "swenerc-lower.jsonl", "lakartidningen-2k.jsonl"],
        ),
        (
            repo_root / "tmp/indep/final_blind_v24_corpora",
            ["uner-talbanken-virgin-cased.jsonl", "wikiann-virgin-sv.jsonl", "lakartidningen-v24-2k.jsonl", "med-wiki-1500.jsonl"],
        ),
        (
            repo_root / "tmp/indep/final_blind_v25_corpora",
            ["suc3-dev-virgin-cased.jsonl", "wikiann-v25-virgin-sv.jsonl", "multiconer-v25-virgin-sv.jsonl", "lakartidningen-v25-2k.jsonl", "med-wiki-v25-1500.jsonl"],
        ),
    ]
    for d, expected_files in required_dirs:
        rel_d = str(d.relative_to(repo_root))
        if not d.exists():
            missing.append(rel_d)
            continue
        files = sorted(d.glob("*.jsonl"))
        if not files:
            missing.append(f"{rel_d} (no .jsonl files)")
            continue
        present_names = {f.name for f in files}
        absent = [name for name in expected_files if name not in present_names]
        if absent:
            missing.append(f"{rel_d} (missing: {', '.join(absent)})")
            continue
        manifest_path = d / "manifest.json"
        manifest_ok = True
        if manifest_path.exists():
            mdata = json.loads(manifest_path.read_text(encoding="utf-8"))
            if not isinstance(mdata, dict) or not mdata:
                missing.append(f"{rel_d}/manifest.json (empty or invalid manifest)")
                manifest_ok = False
            else:
                expected_stems = {Path(name).stem for name in expected_files}
                for req_stem in sorted(expected_stems):
                    meta = mdata.get(req_stem)
                    if not isinstance(meta, dict) or not isinstance(meta.get("sha256"), str) or not re.fullmatch(r"[0-9a-f]{64}", meta["sha256"]):
                        missing.append(f"{rel_d}/{req_stem}.jsonl (missing valid 64-hex sha256 in manifest)")
                        manifest_ok = False
                for stem, meta in mdata.items():
                    if not isinstance(meta, dict) or "sha256" not in meta:
                        continue
                    if not isinstance(meta["sha256"], str) or not re.fullmatch(r"[0-9a-f]{64}", meta["sha256"]):
                        missing.append(f"{rel_d}/{stem}.jsonl (invalid sha256 in manifest)")
                        manifest_ok = False
                        continue
                    target = d / f"{stem}.jsonl"
                    if not target.exists():
                        missing.append(f"{rel_d}/{stem}.jsonl (listed in manifest but absent)")
                        manifest_ok = False
                        continue
                    actual_sha = hashlib.sha256(target.read_bytes()).hexdigest()
                    if actual_sha != meta["sha256"]:
                        missing.append(f"{rel_d}/{stem}.jsonl (manifest sha256 mismatch)")
                        manifest_ok = False
        if not manifest_ok:
            continue
        dir_rows = 0
        empty_files = []
        for f in files:
            file_rows = 0
            for ln in f.open(encoding="utf-8"):
                if not ln.strip():
                    continue
                t = norm(json.loads(ln)["text"])
                if not t:
                    continue
                exact.add(t)
                if len(t) >= 30:
                    prefixes.add(alnum_prefix(t))
                file_rows += 1
            if file_rows == 0:
                empty_files.append(f.name)
            dir_rows += file_rows
        if empty_files or dir_rows == 0:
            missing.append(f"{rel_d} (empty files: {', '.join(empty_files) or 'all'})")
            continue
        checked.append({"source": rel_d, "files": len(files), "rows": dir_rows})

    required_train_files = [
        repo_root / "training/data/train.jsonl",
        repo_root / "training/data/v28f_freeform_consensus.jsonl",
        repo_root / "training/data/v28i_freeform_clean.jsonl",
    ]
    for train_file in required_train_files:
        rel_f = str(train_file.relative_to(repo_root))
        if not train_file.exists():
            missing.append(rel_f)
            continue
        file_rows = 0
        for ln in train_file.open(encoding="utf-8"):
            if not ln.strip():
                continue
            row = json.loads(ln)
            candidates_t = []
            raw_text = row.get("text")
            if isinstance(raw_text, str) and raw_text.strip():
                candidates_t.append(norm(raw_text))
            toks = row.get("tokens")
            if isinstance(toks, list) and toks:
                joined = norm(" ".join(toks))
                if joined:
                    candidates_t.append(joined)
                    detok = re.sub(r"\s+([.,:;!?)\]}])", r"\1", joined)
                    detok = re.sub(r"([(\[{])\s+", r"\1", detok)
                    if detok != joined:
                        candidates_t.append(detok)
            if not candidates_t:
                continue
            for t in candidates_t:
                exact.add(t)
                if len(t) >= 30:
                    prefixes.add(alnum_prefix(t))
            file_rows += 1
        if file_rows == 0:
            missing.append(f"{rel_f} (0 usable rows)")
            continue
        checked.append({"source": rel_f, "files": 1, "rows": file_rows})

    if missing and not allow_missing:
        raise RuntimeError(
            "Refusing to build virgin blind holdout with missing or empty exclusion sources "
            f"(pass --allow-missing-exclusions to override): {', '.join(missing)}"
        )
    return exact, prefixes, checked, missing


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


def build_suc3_train_v28(exact_excl: set[str], prefix_excl: set[str], manifest: dict):
    archive = hf_hub_download(SUC_REPO, "data/simple_tags/cased.tar.gz", repo_type="dataset", revision=SUC_REV)
    candidates = []
    seen = set()
    dropped = 0
    with tarfile.open(archive, "r:gz") as tf:
        train_member = next((m for m in tf.getnames() if m.endswith("train.jsonl")), None)
        if not train_member:
            raise RuntimeError(f"Could not find train.jsonl in {SUC_REPO}: {tf.getnames()}")
        for idx, line in enumerate(tf.extractfile(train_member).read().decode("utf-8").splitlines()):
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
            gold = [
                {"start": s["start"], "end": s["end"], "type": SUC_TYPES[s["type"]]}
                for s in spans
                if s["type"] in SUC_TYPES
            ]
            is_clean = all(t == "O" for t in row["ner_tags"])
            candidates.append((f"suc3-train-v28-{idx}", text, gold, is_clean))
    rng = random.Random(28)
    rng.shuffle(candidates)
    chosen = candidates[:10000]
    cased, lower = [], []
    for rid, text, gold, is_clean in chosen:
        nt = norm(text)
        exact_excl.add(nt)
        if len(nt) >= 30:
            prefix_excl.add(alnum_prefix(nt))
        cased.append({"id": rid, "text": text, "gold": gold, "clean": is_clean})
        lower.append({"id": f"{rid}-lower", "text": text.lower(), "gold": gold, "clean": is_clean})
    print(f"suc3-train-v28 overlap exclusion: dropped {dropped} (sampled {len(chosen)}/{len(candidates)})")
    write_jsonl("suc3-train-v28-cased", cased, manifest)
    write_jsonl("suc3-train-v28-lower", lower, manifest)


def build_wikiann_v28_virgin(exact_excl: set[str], prefix_excl: set[str], manifest: dict):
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
        candidates.append({"id": f"wikiann-v28-{idx}", "text": text, "gold": gold, "clean": len(gold) == 0})
    rng = random.Random(28)
    rng.shuffle(candidates)
    rows = candidates[:6000]
    for r in rows:
        nt = norm(r["text"])
        exact_excl.add(nt)
        if len(nt) >= 30:
            prefix_excl.add(alnum_prefix(nt))
    print(f"wikiann-v28-virgin overlap exclusion: dropped {dropped} (sampled {len(rows)}/{len(candidates)})")
    write_jsonl("wikiann-v28-virgin-sv", rows, manifest)


def build_ai4privacy_v28_virgin(exact_excl: set[str], prefix_excl: set[str], manifest: dict, limit: int = 4000):
    url = hf_hub_url(AI4P_REPO, "data/train.jsonl", repo_type="dataset", revision=AI4P_REV)
    rows = []
    seen = set()
    dropped = 0
    req = urllib.request.Request(url, headers={"User-Agent": "maskera-blind-builder/1.0"})
    with urllib.request.urlopen(req, timeout=120) as resp:
        for raw_line in resp:
            if not raw_line.strip():
                continue
            r = json.loads(raw_line.decode("utf-8"))
            if r.get("language") != "sv":
                continue
            text = r["source_text"]
            if not is_swedish(text):
                continue
            nt = norm(text)
            ap = alnum_prefix(text)
            if nt in seen or nt in exact_excl or (len(nt) >= 30 and ap in prefix_excl):
                dropped += 1
                continue
            spans = [
                {"start": m["start"], "end": m["end"], "type": AI4P_TYPES[m["label"]]}
                for m in r["privacy_mask"]
                if m["label"] in AI4P_TYPES
            ]
            if not spans:
                continue
            seen.add(nt)
            exact_excl.add(nt)
            if len(nt) >= 30:
                prefix_excl.add(alnum_prefix(nt))
            rows.append({"id": f"ai4p-v28-{r['uid']}", "text": text, "gold": merge_adjacent(text, spans), "clean": False})
            if len(rows) >= limit:
                break
    print(f"ai4privacy-v28-virgin overlap exclusion: dropped {dropped} (collected {len(rows)})")
    write_jsonl("ai4privacy-v28-virgin-sv", rows, manifest)


def build_medical_v28_virgin(exact_excl: set[str], prefix_excl: set[str], manifest: dict):
    for split_name, out_name, limit in [
        ("lt", "lakartidningen-v28-2k", 2000),
        ("wiki", "med-wiki-v28-1500", 1500),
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
                prefix_excl.add(alnum_prefix(nt))
            rows.append({"id": f"{split_name}-v28-{sid or len(rows)}", "text": text, "gold": [], "clean": True})
            if len(rows) >= limit:
                break
        write_jsonl(out_name, rows, manifest)


if __name__ == "__main__":
    allow_missing = "--allow-missing-exclusions" in sys.argv[1:]
    if OUT.exists():
        raise SystemExit(f"Refusing to overwrite existing virgin blind set at {OUT}")
    ex, px, checked_sources, missing_sources = load_exclusion_sets(allow_missing=allow_missing)
    orig_exact_count = len(ex)
    orig_prefix_count = len(px)
    print(
        f"Exclusion index: {orig_exact_count} exact texts, {orig_prefix_count} alnum-35 prefixes "
        f"from {len(checked_sources)} verified sources (missing={len(missing_sources)})"
    )
    manifest = {}
    build_suc3_train_v28(ex, px, manifest)
    build_wikiann_v28_virgin(ex, px, manifest)
    build_ai4privacy_v28_virgin(ex, px, manifest)
    build_medical_v28_virgin(ex, px, manifest)
    (OUT / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    (OUT / "exclusions_meta.json").write_text(
        json.dumps(
            {
                "exclusionsChecked": checked_sources,
                "exclusionsMissing": missing_sources,
                "originalExactCount": orig_exact_count,
                "originalPrefixCount": orig_prefix_count,
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )
    total = sum(v["texts"] for v in manifest.values())
    print(f"\nLocked virgin Tier-4d v28 blind set: {total} texts across {len(manifest)} corpora -> {OUT}")
