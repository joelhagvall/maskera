#!/usr/bin/env python3
"""
Fair, reproducible four-configuration Microsoft Presidio benchmark for Swedish.

Configurations (all pinned to presidio-analyzer==2.2.366 & presidio-anonymizer==2.2.366):
  A) presidio-a-spacy:
       spaCy sv_core_news_lg (3.8.0) + Presidio's default Swedish predefined
       recognizers (no Swedish ID recognizers enabled).
  B) presidio-b-spacy-se:
       Config A + Presidio's built-in Swedish recognizers enabled
       (SePersonnummerRecognizer and SeOrganisationsnummerRecognizer, shipped
       since 2.2.363 but disabled by default).
  C) presidio-c-kb-bert-hbg:
       TransformersNlpEngine with KB/bert-base-swedish-cased-ner + sv_core_news_sm
       and the exact Swedish recognizer configuration from
       github.com/helsingborg-stad/presidio-config.
  D) presidio-d-combined:
       Best reasonable combination of A, B, and C without tuning on test data:
       KB/bert-base-swedish-cased-ner (full SUC tag mapping incl. compound tags,
       ignoring non-PII tags) + sv_core_news_lg fallback NER recognizer +
       built-in Luhn-validated SePersonnummerRecognizer /
       SeOrganisationsnummerRecognizer + PhoneRecognizer with SE region +
       Helsingborg's Swedish phone/postal/bankgiro patterns, without DateRecognizer.

Outputs:
  <out-dir>/<config>/<corpus>.jsonl   {"id": str, "preds": [{"start", "end", "label"}]}
  <out-dir>/<config>/meta.json        hardware, versions, model disk size, CPU latency

Run:
  bench/.venv/bin/python bench/independent/run_presidio_configs.py tmp/indep/corpora/*.jsonl
"""

from __future__ import annotations

import argparse
import hashlib
import importlib.metadata
import json
import os
import platform
import statistics
import subprocess
import sys
import time
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path
from typing import Any

KB_BERT_MODEL = "KB/bert-base-swedish-cased-ner"
KB_BERT_REVISION = "5226665bfceabcfe48ed424744c4b89e7731a2ad"
LATENCY_SEED = "seed42"
LATENCY_PER_CORPUS = 100
LATENCY_CORPORA = ("ai4privacy-sv", "multiconer-sv", "sic2-sv", "suc3-test-cased")

CONFIG_IDS = (
    "presidio-a-spacy",
    "presidio-b-spacy-se",
    "presidio-c-kb-bert-hbg",
    "presidio-d-combined",
)

# Exact Swedish custom recognizers from github.com/helsingborg-stad/presidio-config
# (analyzer/recognizers.yaml).
HELSINGBORG_CUSTOM_RECOGNIZERS: list[dict[str, Any]] = [
    {
        "name": "SwedishPersonnummerRecognizer",
        "supported_entity": "SE_PERSONNUMMER",
        "patterns": [
            ("personnummer_12", r"\b(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])[-+]?\d{4}\b", 0.85),
            ("personnummer_10", r"\b\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])[-+]?\d{4}\b", 0.6),
        ],
        "context": ["personnummer", "personnr", "pnr", "person nummer", "födelsenummer"],
    },
    {
        "name": "SwedishSamordningsnummerRecognizer",
        "supported_entity": "SE_SAMORDNINGSNUMMER",
        "patterns": [
            ("samordningsnummer_12", r"\b(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:6[1-9]|[78]\d|9[01])[-+]?\d{4}\b", 0.85),
            ("samordningsnummer_10", r"\b\d{2}(?:0[1-9]|1[0-2])(?:6[1-9]|[78]\d|9[01])[-+]?\d{4}\b", 0.6),
        ],
        "context": ["samordningsnummer", "samordningsnr"],
    },
    {
        "name": "SwedishOrganisationsnummerRecognizer",
        "supported_entity": "SE_ORGANISATIONSNUMMER",
        "patterns": [
            ("organisationsnummer", r"\b\d{2}[2-9]\d{3}-?\d{4}\b", 0.6),
        ],
        "context": ["organisationsnummer", "org.nr", "orgnr", "org nummer"],
    },
    {
        "name": "SwedishPhoneRecognizer",
        "supported_entity": "SE_PHONE_NUMBER",
        "patterns": [
            ("swedish_mobile", r"\b(?:\+46[\s-]?|0)7[02369][\s-]?\d{3}[\s-]?\d{2}[\s-]?\d{2}\b", 0.75),
            ("swedish_landline", r"\b(?:\+46[\s-]?|0)(?:8|[1-9]\d)[\s-]?\d{2,3}[\s-]?\d{2,3}[\s-]?\d{2,3}\b", 0.5),
        ],
        "context": ["telefon", "telefonnummer", "tel", "mobil", "mobilnummer", "ring"],
    },
    {
        "name": "SwedishPostalCodeRecognizer",
        "supported_entity": "SE_POSTAL_CODE",
        "patterns": [
            ("postnummer", r"\b\d{3}\s?\d{2}\b", 0.3),
        ],
        "context": ["postnummer", "postnr", "postadress"],
    },
    {
        "name": "SwedishBankgiroRecognizer",
        "supported_entity": "SE_BANKGIRO",
        "patterns": [
            ("bankgiro", r"\b\d{3,4}-\d{4}\b", 0.4),
        ],
        "context": ["bankgiro", "bg"],
    },
]


def _make_pattern_recognizer(spec: dict[str, Any]):
    from presidio_analyzer import Pattern, PatternRecognizer

    return PatternRecognizer(
        supported_entity=spec["supported_entity"],
        name=spec["name"],
        supported_language="sv",
        patterns=[Pattern(name=n, regex=r, score=s) for n, r, s in spec["patterns"]],
        context=spec["context"],
    )


def _make_spacy_lg_fallback_recognizer():
    """Secondary spaCy sv_core_news_lg NER recognizer registered in Presidio's
    RecognizerRegistry for Config D so lowercase names missed by cased KB-BERT
    are still detected while higher-scoring KB-BERT spans win on overlap."""
    import spacy
    from presidio_analyzer import EntityRecognizer, RecognizerResult

    entity_map = {
        "PRS": "PERSON",
        "PER": "PERSON",
        "LOC": "LOCATION",
        "ORG": "ORGANIZATION",
    }

    class SvSpacyLgNerRecognizer(EntityRecognizer):
        def __init__(self):
            super().__init__(
                supported_entities=["PERSON", "LOCATION", "ORGANIZATION"],
                supported_language="sv",
                name="SvSpacyLgNerRecognizer",
            )
            self._nlp = spacy.load("sv_core_news_lg", disable=["tagger", "parser", "lemmatizer", "attribute_ruler", "morphologizer"])

        def load(self) -> None:
            pass

        def analyze(self, text: str, entities: list[str], nlp_artifacts=None):
            doc = self._nlp(text)
            out = []
            for ent in doc.ents:
                mapped = entity_map.get(ent.label_)
                if mapped and (not entities or mapped in entities):
                    out.append(
                        RecognizerResult(
                            entity_type=mapped,
                            start=ent.start_char,
                            end=ent.end_char,
                            score=0.85,
                        )
                    )
            return out

    return SvSpacyLgNerRecognizer()


def build_analyzer(config_id: str, torch_threads: int = 1):
    import torch
    from presidio_analyzer import AnalyzerEngine, RecognizerRegistry
    from presidio_analyzer.nlp_engine import NlpEngineProvider
    from presidio_analyzer.predefined_recognizers import (
        CreditCardRecognizer,
        CryptoRecognizer,
        DateRecognizer,
        EmailRecognizer,
        IbanRecognizer,
        IpRecognizer,
        PhoneRecognizer,
        SeOrganisationsnummerRecognizer,
        SePersonnummerRecognizer,
        TransformersRecognizer,
        UrlRecognizer,
    )

    torch.set_num_threads(torch_threads)

    if config_id in ("presidio-a-spacy", "presidio-b-spacy-se"):
        nlp_conf = {
            "nlp_engine_name": "spacy",
            "models": [{"lang_code": "sv", "model_name": "sv_core_news_lg"}],
            "ner_model_configuration": {
                "model_to_presidio_entity_mapping": {
                    "PRS": "PERSON",
                    "PER": "PERSON",
                    "LOC": "LOCATION",
                    "ORG": "ORGANIZATION",
                },
                "labels_to_ignore": ["TME", "MSR", "WRK", "OBJ", "EVN", "O"],
                "default_score": 0.85,
            },
        }
        nlp_engine = NlpEngineProvider(nlp_configuration=nlp_conf).create_engine()
        registry = RecognizerRegistry(supported_languages=["sv"])
        registry.load_predefined_recognizers(nlp_engine=nlp_engine, languages=["sv"])
        if config_id == "presidio-b-spacy-se":
            registry.add_recognizer(SePersonnummerRecognizer(supported_language="sv"))
            registry.add_recognizer(SeOrganisationsnummerRecognizer(supported_language="sv"))
        return AnalyzerEngine(nlp_engine=nlp_engine, registry=registry, supported_languages=["sv"])

    if config_id == "presidio-c-kb-bert-hbg":
        # Exact nlp_config.yaml + recognizers.yaml + analyzer_config.yaml from
        # github.com/helsingborg-stad/presidio-config.
        nlp_conf = {
            "nlp_engine_name": "transformers",
            "models": [
                {
                    "lang_code": "sv",
                    "model_name": {
                        "spacy": "sv_core_news_sm",
                        "transformers": KB_BERT_MODEL,
                    },
                }
            ],
            "ner_model_configuration": {
                "labels_to_ignore": ["O"],
                "aggregation_strategy": "simple",
                "stride": 16,
                "alignment_mode": "expand",
                "model_to_presidio_entity_mapping": {
                    "PER": "PERSON",
                    "LOC": "LOCATION",
                    "ORG": "ORGANIZATION",
                    "MISC": "MISC",
                },
                "low_confidence_score_multiplier": 0.4,
                "low_score_entity_names": ["MISC"],
            },
        }
        nlp_engine = NlpEngineProvider(nlp_configuration=nlp_conf).create_engine()
        registry = RecognizerRegistry(supported_languages=["sv"])
        registry.add_recognizer(
            TransformersRecognizer(
                supported_language="sv",
                supported_entities=["PERSON", "LOCATION", "ORGANIZATION", "MISC"],
                ner_strength=1.0,
            )
        )
        for cls in (
            EmailRecognizer,
            CreditCardRecognizer,
            IbanRecognizer,
            UrlRecognizer,
            CryptoRecognizer,
            IpRecognizer,
            DateRecognizer,
        ):
            registry.add_recognizer(cls(supported_language="sv"))
        for spec in HELSINGBORG_CUSTOM_RECOGNIZERS:
            registry.add_recognizer(_make_pattern_recognizer(spec))
        return AnalyzerEngine(
            nlp_engine=nlp_engine,
            registry=registry,
            supported_languages=["sv"],
            default_score_threshold=0.0,
        )

    if config_id == "presidio-d-combined":
        # Best reasonable combination of A, B, and C without test-data tuning:
        #   - KB/bert-base-swedish-cased-ner with complete SUC tag mapping
        #     (including compound tags ORG/PRS, LOC/PRS, PRS/WRK, LOC/ORG, OBJ/ORG)
        #   - sv_core_news_lg fallback NER recognizer for lowercase resilience
        #   - Presidio 2.2.366 built-in Luhn-validated SePersonnummerRecognizer
        #     and SeOrganisationsnummerRecognizer
        #   - PhoneRecognizer with Sweden ("SE") enabled + Helsingborg's Swedish
        #     phone/postal/bankgiro recognizers + Email/CreditCard/Iban/Ip/Url
        #   - DateRecognizer omitted (dates are not PII)
        nlp_conf = {
            "nlp_engine_name": "transformers",
            "models": [
                {
                    "lang_code": "sv",
                    "model_name": {
                        "spacy": "sv_core_news_sm",
                        "transformers": KB_BERT_MODEL,
                    },
                }
            ],
            "ner_model_configuration": {
                "labels_to_ignore": ["O", "TME", "MSR", "WRK", "OBJ", "EVN"],
                "aggregation_strategy": "simple",
                "stride": 16,
                "alignment_mode": "expand",
                "model_to_presidio_entity_mapping": {
                    "PER": "PERSON",
                    "PRS": "PERSON",
                    "ORG/PRS": "PERSON",
                    "LOC/PRS": "PERSON",
                    "PRS/WRK": "PERSON",
                    "LOC": "LOCATION",
                    "LOC/ORG": "LOCATION",
                    "ORG": "ORGANIZATION",
                    "OBJ/ORG": "ORGANIZATION",
                },
                "low_confidence_score_multiplier": 0.4,
                "low_score_entity_names": [],
            },
        }
        nlp_engine = NlpEngineProvider(nlp_configuration=nlp_conf).create_engine()
        registry = RecognizerRegistry(supported_languages=["sv"])
        registry.add_recognizer(
            TransformersRecognizer(
                supported_language="sv",
                supported_entities=["PERSON", "LOCATION", "ORGANIZATION"],
                ner_strength=1.0,
            )
        )
        registry.add_recognizer(_make_spacy_lg_fallback_recognizer())
        registry.add_recognizer(SePersonnummerRecognizer(supported_language="sv"))
        registry.add_recognizer(SeOrganisationsnummerRecognizer(supported_language="sv"))
        registry.add_recognizer(
            PhoneRecognizer(
                supported_language="sv",
                supported_regions=("SE", "US", "GB", "DE"),
            )
        )
        for cls in (
            EmailRecognizer,
            CreditCardRecognizer,
            IbanRecognizer,
            IpRecognizer,
            UrlRecognizer,
        ):
            registry.add_recognizer(cls(supported_language="sv"))
        for spec in HELSINGBORG_CUSTOM_RECOGNIZERS:
            if spec["name"] in (
                "SwedishPhoneRecognizer",
                "SwedishPostalCodeRecognizer",
                "SwedishBankgiroRecognizer",
            ):
                registry.add_recognizer(_make_pattern_recognizer(spec))
        return AnalyzerEngine(
            nlp_engine=nlp_engine,
            registry=registry,
            supported_languages=["sv"],
            default_score_threshold=0.0,
        )

    raise ValueError(f"Unknown config_id: {config_id}")


def resolve_overlaps(results) -> list[dict[str, Any]]:
    ordered = sorted(results, key=lambda r: (-r.score, -(r.end - r.start), r.start, r.entity_type))
    kept = []
    for r in ordered:
        if any(max(r.start, k.start) < min(r.end, k.end) for k in kept):
            continue
        kept.append(r)
    kept.sort(key=lambda r: (r.start, r.end))
    return [{"start": r.start, "end": r.end, "label": r.entity_type} for r in kept]


# Worker globals for ProcessPoolExecutor
_WORKER_ANALYZER = None


def _init_worker(config_id: str):
    global _WORKER_ANALYZER
    os.environ["OMP_NUM_THREADS"] = "1"
    os.environ["MKL_NUM_THREADS"] = "1"
    os.environ["TOKENIZERS_PARALLELISM"] = "false"
    _WORKER_ANALYZER = build_analyzer(config_id, torch_threads=1)


def _predict_chunk(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    out = []
    for row in rows:
        res = _WORKER_ANALYZER.analyze(text=row["text"], language="sv")
        out.append({"id": row["id"], "preds": resolve_overlaps(res)})
    return out


def _dir_bytes(path: Path) -> int:
    return sum(f.stat().st_size for f in path.rglob("*") if f.is_file())


def measure_model_size_bytes(config_id: str) -> dict[str, Any]:
    import sv_core_news_lg
    import sv_core_news_sm
    from huggingface_hub import snapshot_download

    lg_bytes = _dir_bytes(Path(sv_core_news_lg.__file__).parent)
    sm_bytes = _dir_bytes(Path(sv_core_news_sm.__file__).parent)
    kb_dir = Path(snapshot_download(KB_BERT_MODEL, local_files_only=True))
    kb_bytes = sum(f.stat().st_size for f in kb_dir.iterdir() if f.is_file())

    if config_id in ("presidio-a-spacy", "presidio-b-spacy-se"):
        return {
            "bytes": lg_bytes,
            "sizeMb": round(lg_bytes / 1e6, 1),
            "components": {"sv_core_news_lg": lg_bytes},
        }
    if config_id == "presidio-c-kb-bert-hbg":
        total = kb_bytes + sm_bytes
        return {
            "bytes": total,
            "sizeMb": round(total / 1e6, 1),
            "components": {"KB/bert-base-swedish-cased-ner": kb_bytes, "sv_core_news_sm": sm_bytes},
        }
    if config_id == "presidio-d-combined":
        total = kb_bytes + sm_bytes + lg_bytes
        return {
            "bytes": total,
            "sizeMb": round(total / 1e6, 1),
            "components": {
                "KB/bert-base-swedish-cased-ner": kb_bytes,
                "sv_core_news_sm": sm_bytes,
                "sv_core_news_lg": lg_bytes,
            },
        }
    raise ValueError(config_id)


def collect_hardware_and_versions() -> dict[str, Any]:
    cpu = platform.processor()
    ram_gb = None
    os_desc = platform.platform()
    if sys.platform == "darwin":
        try:
            cpu = subprocess.check_output(["sysctl", "-n", "machdep.cpu.brand_string"], text=True).strip()
            mem_bytes = int(subprocess.check_output(["sysctl", "-n", "hw.memsize"], text=True).strip())
            ram_gb = round(mem_bytes / (1024**3))
            prod = subprocess.check_output(["sw_vers", "-productVersion"], text=True).strip()
            os_desc = f"macOS {prod} ({platform.machine()})"
        except Exception:
            pass
    return {
        "cpu": cpu,
        "cpuCores": os.cpu_count(),
        "ramGb": ram_gb,
        "os": os_desc,
        "device": "cpu",
        "python": platform.python_version(),
        "packages": {
            "presidio-analyzer": importlib.metadata.version("presidio-analyzer"),
            "presidio-anonymizer": importlib.metadata.version("presidio-anonymizer"),
            "spacy": importlib.metadata.version("spacy"),
            "sv_core_news_lg": importlib.metadata.version("sv-core-news-lg"),
            "sv_core_news_sm": importlib.metadata.version("sv-core-news-sm"),
            "transformers": importlib.metadata.version("transformers"),
            "torch": importlib.metadata.version("torch"),
            "spacy-huggingface-pipelines": importlib.metadata.version("spacy-huggingface-pipelines"),
        },
        "kbBertModel": KB_BERT_MODEL,
        "kbBertRevision": KB_BERT_REVISION,
    }


def select_latency_sample(corpora_paths: list[Path]) -> list[str]:
    by_stem = {p.stem: p for p in corpora_paths}
    texts: list[str] = []
    for stem in LATENCY_CORPORA:
        if stem not in by_stem:
            continue
        rows = [json.loads(line) for line in open(by_stem[stem], encoding="utf-8") if line.strip()]
        rows.sort(key=lambda r: hashlib.sha256(f"{LATENCY_SEED}:{r['id']}".encode()).hexdigest())
        texts.extend(r["text"] for r in rows[:LATENCY_PER_CORPUS])
    return texts


def measure_latency_and_verify_anonymizer(config_id: str, sample_texts: list[str]) -> dict[str, Any]:
    from presidio_anonymizer import AnonymizerEngine

    analyzer = build_analyzer(config_id, torch_threads=1)
    anonymizer = AnonymizerEngine()

    # Smoke-verify presidio-anonymizer==2.2.366 end-to-end
    probe = "Anna Andersson bor i Stockholm, mejl test@example.com."
    probe_res = analyzer.analyze(text=probe, language="sv")
    anon = anonymizer.anonymize(text=probe, analyzer_results=probe_res)
    if "test@example.com" in anon.text or "Anna Andersson" in anon.text:
        raise RuntimeError(f"AnonymizerEngine verification failed for {config_id}: {anon.text}")

    # Warmup
    for text in sample_texts[:10]:
        analyzer.analyze(text=text, language="sv")

    times_ms: list[float] = []
    for text in sample_texts:
        t0 = time.perf_counter()
        analyzer.analyze(text=text, language="sv")
        times_ms.append((time.perf_counter() - t0) * 1000.0)

    times_ms.sort()
    n = len(times_ms)
    total_ms = sum(times_ms)
    return {
        "anonymizerVerified": True,
        "sampleTexts": n,
        "sampleSeed": LATENCY_SEED,
        "meanMs": round(total_ms / n, 2) if n else None,
        "medianMs": round(statistics.median(times_ms), 2) if n else None,
        "p95Ms": round(times_ms[min(n - 1, int(n * 0.95))], 2) if n else None,
        "textsPerSec": round(n / (total_ms / 1000.0), 1) if total_ms > 0 else None,
    }


def run_config(config_id: str, corpora_paths: list[Path], out_dir: Path, workers: int, sample_texts: list[str]):
    sys_dir = out_dir / config_id
    sys_dir.mkdir(parents=True, exist_ok=True)

    print(f"\n=== {config_id} ===", flush=True)
    t_lat = time.perf_counter()
    latency = measure_latency_and_verify_anonymizer(config_id, sample_texts)
    print(
        f"  latency ({latency['sampleTexts']} texts, 1-thread CPU): "
        f"mean={latency['meanMs']}ms median={latency['medianMs']}ms p95={latency['p95Ms']}ms "
        f"({time.perf_counter() - t_lat:.1f}s)",
        flush=True,
    )

    corpus_timings: dict[str, dict[str, Any]] = {}
    chunk_size = 200
    if workers > 1:
        with ProcessPoolExecutor(max_workers=workers, initializer=_init_worker, initargs=(config_id,)) as pool:
            for corpus_path in corpora_paths:
                rows = [json.loads(line) for line in open(corpus_path, encoding="utf-8") if line.strip()]
                chunks = [rows[i : i + chunk_size] for i in range(0, len(rows), chunk_size)]
                started = time.perf_counter()
                out_path = sys_dir / corpus_path.name
                with open(out_path, "w", encoding="utf-8") as f:
                    for chunk_out in pool.map(_predict_chunk, chunks):
                        for item in chunk_out:
                            f.write(json.dumps(item, ensure_ascii=False) + "\n")
                elapsed = time.perf_counter() - started
                corpus_timings[corpus_path.stem] = {
                    "texts": len(rows),
                    "wallSec": round(elapsed, 2),
                    "workers": workers,
                }
                print(f"  {config_id} {corpus_path.stem}: {len(rows)} texts in {elapsed:.1f}s ({workers}w)", flush=True)
    else:
        analyzer = build_analyzer(config_id, torch_threads=1)
        for corpus_path in corpora_paths:
            rows = [json.loads(line) for line in open(corpus_path, encoding="utf-8") if line.strip()]
            started = time.perf_counter()
            out_path = sys_dir / corpus_path.name
            with open(out_path, "w", encoding="utf-8") as f:
                for row in rows:
                    res = analyzer.analyze(text=row["text"], language="sv")
                    item = {"id": row["id"], "preds": resolve_overlaps(res)}
                    f.write(json.dumps(item, ensure_ascii=False) + "\n")
            elapsed = time.perf_counter() - started
            corpus_timings[corpus_path.stem] = {
                "texts": len(rows),
                "wallSec": round(elapsed, 2),
                "workers": 1,
            }
            print(f"  {config_id} {corpus_path.stem}: {len(rows)} texts in {elapsed:.1f}s (1w)", flush=True)

    meta = {
        "system": config_id,
        "modelSize": measure_model_size_bytes(config_id),
        "latency": latency,
        "hardware": collect_hardware_and_versions(),
        "corpusTimings": corpus_timings,
    }
    (sys_dir / "meta.json").write_text(json.dumps(meta, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description="Run Presidio A/B/C/D Swedish benchmark configurations")
    parser.add_argument("corpora", nargs="+", help="Corpus JSONL files (from build_corpora.py)")
    parser.add_argument("--out-dir", default="tmp/indep/preds")
    parser.add_argument("--configs", default=",".join(CONFIG_IDS))
    parser.add_argument("--workers", type=int, default=min(6, max(1, (os.cpu_count() or 2) // 2)))
    args = parser.parse_args()

    corpora_paths = [Path(p) for p in args.corpora]
    out_dir = Path(args.out_dir)
    sample_texts = select_latency_sample(corpora_paths)
    configs = [c.strip() for c in args.configs.split(",") if c.strip()]

    for config_id in configs:
        run_config(config_id, corpora_paths, out_dir, args.workers, sample_texts)


if __name__ == "__main__":
    main()
