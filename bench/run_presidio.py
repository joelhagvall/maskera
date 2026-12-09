#!/usr/bin/env python3
"""Microsoft Presidio predictions for the legacy local corpora (curated, adr, gold-real).

Presidio 2.2.363+ ships built-in Swedish recognizers (SePersonnummerRecognizer
and SeOrganisationsnummerRecognizer), though they are not enabled by default in
RecognizerRegistry.load_predefined_recognizers(languages=["sv"]). For the full
fair four-configuration Swedish comparison (spaCy baseline, spaCy + built-in
Swedish recognizers, TransformersNlpEngine with KB/bert-base-swedish-cased-ner
matching helsingborg-stad/presidio-config, and a combined setup), run:

  pnpm bench:presidio
  # or directly:
  bench/.venv/bin/python bench/independent/run_presidio_configs.py tmp/indep/corpora/*.jsonl

This script runs spaCy sv_core_news_lg with explicit Swedish entity mapping and
built-in Swedish recognizers on the local bench/corpora/*.json sets.
"""

import json
import os
import sys

from presidio_analyzer import AnalyzerEngine, RecognizerRegistry
from presidio_analyzer.nlp_engine import NlpEngineProvider
from presidio_analyzer.predefined_recognizers import (
    SeOrganisationsnummerRecognizer,
    SePersonnummerRecognizer,
)

HERE = os.path.dirname(os.path.abspath(__file__))
CORPORA = ["curated", "adr", "gold-real"]

NLP_CONF = {
    "nlp_engine_name": "spacy",
    "models": [{"lang_code": "sv", "model_name": "sv_core_news_lg"}],
    "ner_model_configuration": {
        "model_to_presidio_entity_mapping": {
            "PER": "PERSON",
            "PRS": "PERSON",
            "LOC": "LOCATION",
            "GPE": "LOCATION",
            "ORG": "ORGANIZATION",
        },
        "labels_to_ignore": ["TME", "MSR", "WRK", "OBJ", "EVN", "O"],
        "low_confidence_score_multiplier": 0.4,
        "low_score_entity_names": [],
    },
}

provider = NlpEngineProvider(nlp_configuration=NLP_CONF)
nlp_engine = provider.create_engine()
registry = RecognizerRegistry(supported_languages=["sv"])
registry.load_predefined_recognizers(nlp_engine=nlp_engine, languages=["sv"])
registry.add_recognizer(SePersonnummerRecognizer(supported_language="sv"))
registry.add_recognizer(SeOrganisationsnummerRecognizer(supported_language="sv"))
analyzer = AnalyzerEngine(nlp_engine=nlp_engine, registry=registry, supported_languages=["sv"])

# Keep only the labels the gold sets annotate.
KEEP = {"PERSON", "LOCATION", "ORGANIZATION"}

os.makedirs(os.path.join(HERE, "out"), exist_ok=True)

for name in CORPORA:
    with open(os.path.join(HERE, "corpora", f"{name}.json")) as f:
        gold = json.load(f)
    docs = []
    for doc in gold:
        results = analyzer.analyze(text=doc["text"], language="sv")
        spans = [
            {"start": r.start, "end": r.end, "label": r.entity_type}
            for r in results
            if r.entity_type in KEEP
        ]
        docs.append({"text": doc["text"], "spans": spans})
    out = os.path.join(HERE, "out", f"{name}.presidio-sv.json")
    with open(out, "w") as f:
        json.dump({"system": "presidio-sv", "corpus": name, "docs": docs}, f, indent=1)
    print(f"{name}: {len(docs)} docs -> {out}", file=sys.stderr)
