#!/usr/bin/env python3
"""
Multi-family Apache-2.0 Swedish synthetic prose pool builder (v24).

Expands llm_prose_pool_v23.json -> llm_prose_pool_v24_multi.json across three
completely independent open-weight model families to break single-LLM stylistic
mode collapse on idiomatic Swedish:
  1. utter-project/EuroLLM-22B-Instruct-2512   (Apache-2.0, EU multilingual / Swedish)
  2. mistralai/Mistral-Small-24B-Instruct-2501 (Apache-2.0, Mistral 24B text LM)
  3. Qwen/Qwen3-32B                            (Apache-2.0, non-thinking mode)

Targets the exact remaining error mechanisms measured after v23h/v23i/v23k:
  - Idiomatic Swedish blog/forum/chat/medical clean prose (no unpaired medical eponyms)
  - Direct-quote and post-colon capitalized common-word clean prose
  - Single-token person names ({PER_LAST}, {PER_FIRST}) and rich {ORG1}/{ORG1_GEN} news prose
  - Natural Swedish address slots ({ADR1}) in correspondence, delivery, and news contexts
  - Historical / literary Swedish narrative prose with {PER1}, {LOC1}, {ORG1}

Checkpoints to OUT_PATH after each model family finishes.
"""
import gc
import json
import os
import random
import re
import shutil
import sys
from pathlib import Path

import torch
from transformers import AutoModelForCausalLM, AutoTokenizer, BitsAndBytesConfig

try:
    from transformers import AutoModelForImageTextToText
except ImportError:
    AutoModelForImageTextToText = None

sys.path.insert(0, str(Path(__file__).resolve().parent))
import gen_llm_prose as base  # noqa: E402

base.FORBIDDEN_PROPER_LOWER |= {
    "centralstationen",
    "centralsstationen",
    "t-centralen",
    "centralen",
    "alperna",
}

V24_ALLOWED_SLOTS = base.ALLOWED_SLOTS | {"LOC1_GEN", "ORG1_GEN"}

BASE_POOL = Path(sys.argv[1] if len(sys.argv) > 1 else "data/llm_prose_pool_v23.json")
OUT_PATH = Path(sys.argv[2] if len(sys.argv) > 2 else "data/llm_prose_pool_v24_multi.json")
SEED = int(os.environ.get("LLM_V24_SEED", "2409"))

# Per-model budgets: 4 independent model families -> +4000 clean, +5400 slotted, +1100 contrast.
MODEL_SPECS = [
    ("unsloth/gemma-3-27b-it", 32, 1200, 1400, 300),
    ("utter-project/EuroLLM-22B-Instruct-2512", 48, 1000, 1400, 300),
    ("mistralai/Mistral-Small-24B-Instruct-2501", 48, 900, 1300, 250),
    ("Qwen/Qwen3-32B", 32, 900, 1300, 250),
]

# Keep ONLY non-eponym medical acronyms (never unpaired medical eponym surnames!).
MED_ALLOWED_NON_EPONYM = {
    "EKG", "MR", "DT", "CT", "CRP", "HbA1c", "BMI", "KOL", "NSAID", "SSRI",
    "ACE", "DNA", "RNA", "HIV", "ADHD", "PTSD", "IVA", "HLR", "BVC", "MVC",
    "EEG", "MRT", "KBT", "OCD", "ALS", "MS",
}

CLEAN_V24_DOMAINS = [
    (
        "personlig vardagsblogg",
        "ledig, äkta svensk vardagsblogg i jag-form om fika, matlagning, hundpromenader, väder, serier, träning, trötthet och helgplaner",
    ),
    (
        "svenskt familje- och vardagsforum",
        "talspråkligt svenskt foruminlägg med vardagliga uttryck om renovering, pendling, jobb, studier, sömn, barnvagn eller hushållsekonomi",
    ),
    (
        "1177 och medicinsk patientinformation",
        "saklig svensk patientinformation om vanliga symtom, feber, hosta, utslag, blodprov, dosering, biverkningar och egenvård",
    ),
    (
        "svensk läkartidning och klinik",
        "saklig svensk medicinsk facktext om diagnostik, röntgen, ultraljud, labbsvar, infektioner, inflammation och uppföljning i primärvården",
    ),
    (
        "svensk debatt och krönika med citat",
        "saklig svensk tidningstext eller krönika som gärna innehåller ett kort citat inom citationstecken eller en förklaring efter kolon",
    ),
    (
        "vardaglig teknik och kundtjänst",
        "naturlig svensk text om abonnemang, leveranser, felsökning, uppdateringar, kvitton, bokningar och garantier",
    ),
]

SLOTTED_V24_DOMAINS = [
    ("svensk nyhetsnotis", "kort, rappt skriven svensk nyhetsnotis om politik, arbetsmarknad, energi, kollektivtrafik och samhälle"),
    ("ekonomi och bolagsnyhet", "saklig svensk ekonomitext om kvartalsrapporter, investeringar, avtal, upphandlingar och styrelsebeslut"),
    ("lokalnyhet och föreningsliv", "svensk lokalnyhet om kommuner, skolor, idrottsföreningar, vårdcentraler, kulturhus och lokala initiativ"),
    ("utrikes- och resereportage", "saklig svensk text om utrikespolitik, handel, forskning och resande mellan städer och länder"),
    ("historisk och litterär prosa", "svensk berättande prosa eller historisk krönika om brev, resor, studier, författarskap och äldre skeden"),
    ("kundärende och leveransbesked", "sakligt svenskt meddelande om bokning, leverans, besöksadress, kontaktperson och uppföljning"),
]

SLOTTED_V24_RECIPES = [
    (["{PER_LAST}", "{ORG1}", "{LOC1}"], "Använd fristående efternamn {PER_LAST} i nyhetsstil (t.ex. 'Enligt {PER_LAST}...' eller '{PER_LAST} menar att...')."),
    (["{PER_FIRST}", "{PER_LAST}", "{LOC1}"], "Låt en mening börja med {PER_FIRST} och en annan nämna {PER_LAST}."),
    (["{PER1}", "{ORG1}", "{ORG2}", "{LOC1}"], "Skriv en rik nyhetstext där {PER1} uttalar sig om samarbetet mellan {ORG1} och {ORG2}."),
    (["{ORG1_GEN}", "{ORG2}", "{LOC1_GEN}"], "Använd både {ORG1_GEN} och {LOC1_GEN} i genitiv i naturlig nyhetsprosa."),
    (["{LOC1_GEN}", "{ORG1}", "{PER1}"], "Börja första meningen direkt med {LOC1_GEN} följt av ett substantiv."),
    (["{ORG1}", "{LOC1}", "{LOC2}"], "Börja första meningen direkt med {ORG1} som subjekt."),
    (["{PER1}", "{ADR1}", "{LOC1}"], "Inkludera {ADR1} naturligt som gatuadress eller besöksadress i samband med {PER1} och {LOC1}."),
    (["{ORG1}", "{ADR1}", "{LOC1}"], "Ange att {ORG1} har kontor, mottagning eller utlämning på {ADR1} i {LOC1}."),
    (["{PER1}", "{PER2}", "{LOC1}"], "Skriv berättande eller historisk prosa där {PER1} och {PER2} möts eller brevväxlar i {LOC1}."),
    (["{LOC1}", "{PER1_GEN}", "{ORG1_GEN}"], "Kombinera {LOC1}, {PER1_GEN} och {ORG1_GEN} i en varierad nyhetsmening."),
]

SLOT_HINTS = {
    "{LOC1}": "en stad, ett landskap eller ett land",
    "{LOC2}": "en annan stad eller ett annat land",
    "{LOC1_GEN}": "en plats i genitiv (t.ex. '{LOC1_GEN} kollektivtrafik')",
    "{ORG1}": "ett företag, en myndighet, en klubb eller en förening",
    "{ORG2}": "en annan organisation",
    "{ORG1_GEN}": "en organisation i genitiv (t.ex. '{ORG1_GEN} styrelse')",
    "{PER1}": "ett fullständigt personnamn",
    "{PER2}": "ett annat personnamn",
    "{PER1_GEN}": "ett personnamn i genitiv",
    "{PER_LAST}": "ett fristående efternamn",
    "{PER_FIRST}": "ett fristående förnamn",
    "{ADR1}": "en gatuadress",
}

ORG_CONTRAST_WORDS = [
    "myndigheten", "företaget", "banken", "kliniken", "vårdcentralen",
    "skolan", "förskolan", "universitetet", "föreningen", "kommunen",
    "redaktionen", "domstolen", "stiftelsen", "styrelsen", "förvaltningen",
    "leverantören", "operatören", "klubben", "bolaget", "institutet",
]


def generate_batch_v24(model, tokenizer, prompts: list[str], max_new_tokens: int = 160, temperature: float = 0.90) -> list[str]:
    messages_batch = [
        [
            {
                "role": "system",
                "content": (
                    "Du är en skicklig svensk skribent som skriver helt påhittad, idiomatisk och "
                    "stilistiskt varierad svenska. Undvik klyschor och upprepade meningsinledningar. "
                    "Följ reglerna exakt och svara enbart med själva texten."
                ),
            },
            {"role": "user", "content": p},
        ]
        for p in prompts
    ]
    texts = []
    for m in messages_batch:
        try:
            t = tokenizer.apply_chat_template(
                m, tokenize=False, add_generation_prompt=True, enable_thinking=False
            )
        except TypeError:
            try:
                t = tokenizer.apply_chat_template(m, tokenize=False, add_generation_prompt=True)
            except Exception:
                merged = [{"role": "user", "content": f"{m[0]['content']}\n\n{m[1]['content']}"}]
                t = tokenizer.apply_chat_template(merged, tokenize=False, add_generation_prompt=True)
        except Exception:
            merged = [{"role": "user", "content": f"{m[0]['content']}\n\n{m[1]['content']}"}]
            t = tokenizer.apply_chat_template(merged, tokenize=False, add_generation_prompt=True)
        texts.append(t)
    enc = tokenizer(texts, return_tensors="pt", padding=True, truncation=True, max_length=768).to(
        model.device
    )
    prompt_len = enc["input_ids"].shape[1]
    with torch.no_grad():
        out = model.generate(
            **enc,
            max_new_tokens=max_new_tokens,
            do_sample=True,
            temperature=temperature,
            top_p=0.93,
            pad_token_id=tokenizer.pad_token_id,
        )
    decoded = tokenizer.batch_decode(out[:, prompt_len:], skip_special_tokens=True)
    cleaned = []
    for d in decoded:
        d = re.sub(r"<think>.*?</think>", "", d, flags=re.S).strip()
        cleaned.append(d)
    return cleaned


def build_clean_prompt(rng: random.Random) -> tuple[str, bool]:
    domain, desc = rng.choice(CLEAN_V24_DOMAINS)
    is_med = "medicinsk" in domain or "läkartidning" in domain or "1177" in domain
    n_sents = rng.choice(["1-2 naturliga meningar", "2-3 korta meningar", "2 meningar"])
    style_nudge = rng.choice([
        "Börja inte med 'Under', 'Enligt' eller 'I dag'.",
        "Skriv med varierad svensk ordföljd och naturlig rytm.",
        "Använd konkret vardagsspråk i stället för byråkratiska fraser.",
        "Variera meningslängden naturligt.",
    ])
    extra = (
        "- Du får nämna vanliga symtom, läkemedel (t.ex. metformin, paracetamol, ibuprofen) eller förkortningar (EKG, CRP, BMI, KOL, NSAID) men INGA personnamn, inga eponymer (som Alzheimers/Parkinsons), inga sjukhusnamn och inga städer.\n"
        if is_med
        else "- Helt utan egennamn: inga personnamn, städer, länder, företag, myndigheter eller varumärken.\n"
    )
    prompt = (
        f"Skriv {n_sents} på äkta, idiomatisk svenska inom '{domain}' ({desc}).\n"
        f"{style_nudge}\n"
        "REGLER:\n"
        f"{extra}"
        "- Inga klamrar, inga siffror som liknar personnummer, telefonnummer, postnummer eller e-post.\n"
        "- Inga stora bokstäver mitt i en mening utom i vanliga förkortningar eller efter kolon/citationstecken.\n"
        "- Skriv enbart själva texten, utan rubrik eller punktlista."
    )
    return prompt, is_med


def build_slotted_prompt(rng: random.Random) -> str:
    domain, desc = rng.choice(SLOTTED_V24_DOMAINS)
    slots, placement_hint = rng.choice(SLOTTED_V24_RECIPES)
    slot_str = ", ".join(f"{s} ({SLOT_HINTS[s]})" for s in slots)
    style_nudge = rng.choice([
        "Börja inte med 'Under mötet' eller 'Enligt rapporten'.",
        "Skriv som en riktig svensk skribent med konkret innehåll.",
        "Variera meningsbyggnaden naturligt.",
    ])
    return (
        f"Skriv 2-3 naturliga meningar på idiomatisk svenska inom '{domain}' ({desc}).\n"
        f"Inkludera exakt dessa platshållare: {slot_str}.\n"
        f"Placering: {placement_hint}\n"
        f"{style_nudge}\n"
        "REGLER:\n"
        "- Skriv platshållarna exakt som ovan med måsvingar.\n"
        "- Hitta INTE på några andra egennamn utanför platshållarna.\n"
        "- Inga telefonnummer, postnummer, personnummer, e-post eller webbadresser.\n"
        "- Skriv enbart själva texten."
    )


def build_contrast_prompt(rng: random.Random):
    if rng.random() < 0.55:
        word = rng.choice(ORG_CONTRAST_WORDS)
        prompt = (
            "Skriv två korta, nästan identiska svenska texter (1-2 meningar vardera) märkta POS: och NEG:.\n"
            "- I POS: används {ORG1_GEN} följt av ett substantiv (t.ex. beslut, rapport, satsning, förslag).\n"
            f"- I NEG: byts {{ORG1_GEN}} ut mot det vanliga ordet '{word}s' utan något egennamn alls.\n"
            "- Hitta inte på några andra egennamn i POS eller NEG.\n"
            "Svara exakt i formatet:\nPOS: ...\nNEG: ..."
        )
        return ("org_gen_vs_generic", word, prompt)
    word, meaning = rng.choice(base.HOMOGRAPH_WORDS)
    prompt = (
        "Skriv två korta, naturliga vardagssvenska texter (1-2 meningar) märkta POS: och NEG:.\n"
        "- I POS: används {HOMO_PER} som ett tydligt personnamn.\n"
        f"- I NEG: används {{HOMO_WORD}} som det vanliga ordet '{word.lower()}' ({meaning}), helt utan personnamn.\n"
        "- Inga andra egennamn i någondera texten.\n"
        "Svara exakt i formatet:\nPOS: ...\nNEG: ..."
    )
    return ("homograph", word, prompt)


def save_pool(path: Path, models: list[str], clean: list[str], slotted: list[str], contrast: list[dict], rejects: dict[str, int]):
    payload = {
        "schemaVersion": 1,
        "models": models,
        "seed": SEED,
        "counts": {
            "clean": len(clean),
            "slotted": len(slotted),
            "contrast_pairs": len(contrast),
        },
        "rejectStats": rejects,
        "clean": clean,
        "slotted": slotted,
        "contrast_pairs": contrast,
    }
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, path)
    print(f"== Checkpointed {path}: {payload['counts']} ==", flush=True)


def main():
    rng = random.Random(SEED)
    torch.manual_seed(SEED)

    start_path = OUT_PATH if OUT_PATH.exists() else BASE_POOL
    prev = json.loads(start_path.read_text(encoding="utf-8"))
    clean_pool = list(prev.get("clean", []))
    slotted_pool = list(prev.get("slotted", []))
    contrast_pool = list(prev.get("contrast_pairs", []))
    clean_seen = set(clean_pool)
    slotted_seen = set(slotted_pool)
    contrast_seen = {f"{p['pos']} ||| {p['neg']}" for p in contrast_pool}
    used_models = list(prev.get("models", []))
    rejects: dict[str, int] = dict(prev.get("rejectStats", {}))

    def rec_rej(reason: str):
        k = reason.split(":")[0]
        rejects[k] = rejects.get(k, 0) + 1

    gpu_name = torch.cuda.get_device_name(0) if torch.cuda.is_available() else "cpu"
    vram_gb = (
        torch.cuda.get_device_properties(0).total_memory / (1024**3)
        if torch.cuda.is_available()
        else 0.0
    )
    use_4bit = vram_gb < 72.0
    print(
        f"== v24 Multi-LLM Swedish generator on {gpu_name} ({vram_gb:.1f} GB, 4bit={use_4bit}) "
        f"| starting from {start_path} ==",
        flush=True,
    )

    for model_id, batch_size, add_clean, add_slotted, add_contrast in MODEL_SPECS:
        tag = f"{model_id}:v24-multi"
        if tag in used_models:
            print(f"== Skipping already-completed model {tag} ==", flush=True)
            continue

        eff_batch = min(batch_size, 32) if use_4bit else batch_size
        goal_clean = len(clean_pool) + add_clean
        goal_slotted = len(slotted_pool) + add_slotted
        goal_contrast = len(contrast_pool) + add_contrast
        print(
            f"\n=== Loading {model_id} ({'nf4-4bit+bf16' if use_4bit else 'native bf16'}, batch={eff_batch}) ===\n"
            f"    Adding +{add_clean} clean, +{add_slotted} slotted, +{add_contrast} contrast",
            flush=True,
        )
        tokenizer = AutoTokenizer.from_pretrained(model_id)
        tokenizer.padding_side = "left"
        if tokenizer.pad_token_id is None:
            tokenizer.pad_token_id = tokenizer.eos_token_id
        load_kwargs = {"device_map": "auto"}
        if use_4bit:
            load_kwargs["quantization_config"] = BitsAndBytesConfig(
                load_in_4bit=True,
                bnb_4bit_compute_dtype=torch.bfloat16,
                bnb_4bit_quant_type="nf4",
                bnb_4bit_use_double_quant=True,
            )
        else:
            load_kwargs["torch_dtype"] = torch.bfloat16
        try:
            model = AutoModelForCausalLM.from_pretrained(model_id, **load_kwargs).eval()
        except ValueError:
            if AutoModelForImageTextToText is None:
                raise
            model = AutoModelForImageTextToText.from_pretrained(model_id, **load_kwargs).eval()

        batch_size = eff_batch

        try:
            for rnd in range(max(18, (add_clean // batch_size) * 3 + 10)):
                if len(clean_pool) >= goal_clean:
                    break
                specs = [build_clean_prompt(rng) for _ in range(batch_size)]
                outs = generate_batch_v24(model, tokenizer, [s[0] for s in specs], max_new_tokens=145, temperature=0.92)
                for (_, is_med), raw in zip(specs, outs):
                    text = base.normalize_paragraph(raw)
                    if text in clean_seen:
                        continue
                    ok, reason = base.passes_deterministic_checks(
                        text,
                        set(),
                        require_slots=False,
                        extra_allowed_words=(MED_ALLOWED_NON_EPONYM if is_med else None),
                        min_chars=30,
                        min_words=8,
                    )
                    if ok:
                        clean_seen.add(text)
                        clean_pool.append(text)
                        if len(clean_pool) >= goal_clean:
                            break
                    else:
                        rec_rej(f"clean_{reason}")
                if (rnd + 1) % 4 == 0 or len(clean_pool) >= goal_clean:
                    print(f"  [{model_id}] clean: {len(clean_pool)}/{goal_clean} (round {rnd + 1})", flush=True)

            for rnd in range(max(20, (add_slotted // batch_size) * 3 + 10)):
                if len(slotted_pool) >= goal_slotted:
                    break
                prompts = [build_slotted_prompt(rng) for _ in range(batch_size)]
                for raw in generate_batch_v24(model, tokenizer, prompts, max_new_tokens=160, temperature=0.88):
                    text = base.normalize_paragraph(raw)
                    if text in slotted_seen:
                        continue
                    ok, reason = base.passes_deterministic_checks(
                        text, V24_ALLOWED_SLOTS, require_slots=True, min_chars=35, min_words=9
                    )
                    if ok:
                        slotted_seen.add(text)
                        slotted_pool.append(text)
                        if len(slotted_pool) >= goal_slotted:
                            break
                    else:
                        rec_rej(f"slotted_{reason}")
                if (rnd + 1) % 4 == 0 or len(slotted_pool) >= goal_slotted:
                    print(f"  [{model_id}] slotted: {len(slotted_pool)}/{goal_slotted} (round {rnd + 1})", flush=True)

            for rnd in range(max(10, (add_contrast // batch_size) * 4 + 8)):
                if len(contrast_pool) >= goal_contrast:
                    break
                specs = [build_contrast_prompt(rng) for _ in range(batch_size)]
                outs = generate_batch_v24(model, tokenizer, [s[2] for s in specs], max_new_tokens=190, temperature=0.85)
                for (kind, word, _), raw in zip(specs, outs):
                    m_pos = re.search(r"POS:\s*(.+?)(?=\n\s*NEG:|$)", raw, re.S)
                    m_neg = re.search(r"NEG:\s*(.+)", raw, re.S)
                    if not m_pos or not m_neg:
                        rec_rej("contrast_format")
                        continue
                    pos = base.normalize_paragraph(m_pos.group(1))
                    neg = base.normalize_paragraph(m_neg.group(1))
                    key = f"{pos} ||| {neg}"
                    if key in contrast_seen:
                        continue
                    if kind == "homograph":
                        if "{HOMO_PER}" not in pos or "{HOMO_WORD}" not in neg:
                            rec_rej("contrast_homo_slot")
                            continue
                        ok_p, rp = base.passes_deterministic_checks(
                            pos, V24_ALLOWED_SLOTS | {"HOMO_PER"}, require_slots=True, min_chars=25, min_words=6
                        )
                        ok_n, rn = base.passes_deterministic_checks(
                            neg, {"HOMO_WORD"}, require_slots=True, min_chars=25, min_words=6
                        )
                    else:
                        if "{ORG1_GEN}" not in pos:
                            rec_rej("contrast_missing_slot")
                            continue
                        ok_p, rp = base.passes_deterministic_checks(
                            pos, V24_ALLOWED_SLOTS, require_slots=True, min_chars=30, min_words=7
                        )
                        ok_n, rn = base.passes_deterministic_checks(
                            neg, set(), require_slots=False, min_chars=30, min_words=7
                        )
                    if ok_p and ok_n:
                        contrast_seen.add(key)
                        contrast_pool.append({"kind": kind, "word": word, "pos": pos, "neg": neg})
                        if len(contrast_pool) >= goal_contrast:
                            break
                    else:
                        rec_rej(f"contrast_{rp if not ok_p else rn}")
                if (rnd + 1) % 3 == 0 or len(contrast_pool) >= goal_contrast:
                    print(f"  [{model_id}] contrast: {len(contrast_pool)}/{goal_contrast} (round {rnd + 1})", flush=True)

            used_models.append(tag)
        finally:
            del model
            del tokenizer
            gc.collect()
            if torch.cuda.is_available():
                torch.cuda.empty_cache()
            # Free the HF cache for this 22B-32B model immediately so 4 models never fill disk.
            hf_home = Path(os.environ.get("HF_HOME", Path.home() / ".cache/huggingface"))
            cache_dir = hf_home / "hub" / f"models--{model_id.replace('/', '--')}"
            if cache_dir.exists():
                shutil.rmtree(cache_dir, ignore_errors=True)
                print(f"  [cache] cleaned {cache_dir}", flush=True)

        save_pool(OUT_PATH, used_models, clean_pool, slotted_pool, contrast_pool, rejects)

    rng.shuffle(clean_pool)
    rng.shuffle(slotted_pool)
    rng.shuffle(contrast_pool)
    save_pool(OUT_PATH, used_models, clean_pool, slotted_pool, contrast_pool, rejects)
    print(f"\n[ALL DONE] Final multi-LLM pool written to {OUT_PATH}", flush=True)


if __name__ == "__main__":
    main()
