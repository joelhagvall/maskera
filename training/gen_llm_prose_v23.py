#!/usr/bin/env python3
"""
Blackwell G4 v23 expansion of llm_prose_pool_v22f.json -> llm_prose_pool_v23.json.

Targets the exact measured v22g structural weaknesses with 100%-synthetic Swedish prose:
  1. Clean informal Swedish blog / diary / forum prose (cuts sic2-sv 84% NAMN FPs)
  2. Clean Swedish medical journal & clinical editorial prose (cuts Lakartidningen 13.8% FP)
  3. Slotted Swedish news / policy / business / travel prose with {LOC1_GEN}, {ORG1_GEN},
     and sentence-initial {LOC1} / {ORG1} / {PER1} (recovers genitive & sent-start recall)
  4. Minimal contrast pairs for ORG vs generic institutions and homographs.

Runs in ~8-12 min on NVIDIA RTX PRO 6000 Blackwell 96 GB (bf16, batch 64).
"""
import gc
import json
import os
import random
import re
import sys
from pathlib import Path

import torch
from transformers import AutoModelForCausalLM, AutoTokenizer

sys.path.insert(0, str(Path(__file__).resolve().parent))
import gen_llm_prose as base  # noqa: E402

base.FORBIDDEN_PROPER_LOWER |= {
    "centralstationen",
    "centralsstationen",
    "t-centralen",
    "centralen",
    "alperna",
}

V23_ALLOWED_SLOTS = base.ALLOWED_SLOTS | {"LOC1_GEN", "ORG1_GEN"}

BASE_POOL = Path(sys.argv[1] if len(sys.argv) > 1 else "data/llm_prose_pool_v22f.json")
OUT_PATH = Path(sys.argv[2] if len(sys.argv) > 2 else "data/llm_prose_pool_v23.json")
MODEL_ID = os.environ.get("LLM_EXPAND_MODEL", "Qwen/Qwen2.5-14B-Instruct")
BATCH_SIZE = int(os.environ.get("LLM_EXPAND_BATCH", "64"))
ADD_CLEAN = int(os.environ.get("LLM_ADD_CLEAN", "1800"))
ADD_SLOTTED = int(os.environ.get("LLM_ADD_SLOTTED", "2400"))
ADD_CONTRAST = int(os.environ.get("LLM_ADD_CONTRAST", "600"))
SEED = int(os.environ.get("LLM_EXPAND_SEED", "2304"))

CLEAN_V23_DOMAINS = [
    ("vardagsblogg", "personlig, ledig svensk vardagsblogg om familj, matlagning, fika, väder, träning, husdjur, promenader, filmer och helgplaner"),
    ("svenskt diskussionsforum", "informellt vardagligt foruminlägg på talspråklig svenska om jobb, bostad, pendling, studier, ekonomi eller fritidsintressen"),
    ("medicinsk fackartikel", "saklig svensk medicinsk tidskriftsartikel om symtom, diagnostik, läkemedelsbehandling, provsvar, blodtryck, infektioner, inflammation och uppföljning"),
    ("klinisk riktlinje", "saklig svensk vårdrutin om mottagningsbesök, provtagning, röntgen, ultraljud, dosering, biverkningar och rehabilitering"),
    ("svensk krönika och kultur", "saklig svensk tidningstext eller krönika om samhällsfrågor, utbildning, klimat, trafik, bostäder, arbetsmarknad och forskning"),
    ("teknik och vardagsärenden", "saklig svensk text om mjukvara, supportärenden, leveranser, abonnemang, fakturor och hushållsekonomi"),
]

MED_ALLOWED_CAPS = {
    "EKG", "MR", "DT", "CT", "CRP", "HbA1c", "BMI", "KOL", "NSAID", "SSRI",
    "ACE", "DNA", "RNA", "HIV", "ADHD", "PTSD", "IVA", "HLR", "BVC", "MVC",
    "Alzheimers", "Parkinsons", "Crohns", "Sjögrens", "Downs", "Addisons",
    "Cushings", "Graves", "Hashimotos", "Hodgkins", "Marfans", "Raynauds",
    "Tourettes", "Bells", "Menières", "Pagets", "Wilsons", "Huntingtons",
}

SLOTTED_V23_DOMAINS = [
    ("svensk nyhetsartikel", "saklig svensk nyhetstext om politik, ekonomi, infrastruktur, arbetsmarknad och myndighetsbeslut"),
    ("affärs- och näringslivsnyhet", "svensk ekonominyhet om företag, kvartalsrapporter, samarbeten, upphandlingar och expansion"),
    ("regional och kommunal nyhet", "svensk nyhet om kommuner, län, kollektivtrafik, skolor, sjukhus och föreningsliv"),
    ("internationell bevakning", "saklig svensk utrikesnyhet om handel, energi, klimat, kultur och resande mellan länder och städer"),
    ("sport och kultur", "svensk tidningstext om klubbar, förbund, tävlingar, teatrar, universitet och redaktioner"),
]

SLOTTED_V23_RECIPES = [
    (["{LOC1_GEN}", "{ORG1}"], "Låt meningen börja direkt med {LOC1_GEN} följt av ett substantiv (t.ex. arbetsmarknad, ekonomi, kollektivtrafik)."),
    (["{ORG1_GEN}", "{LOC1}"], "Låt meningen börja direkt med {ORG1_GEN} följt av ett substantiv (t.ex. rapport, beslut, satsning, styrelse)."),
    (["{LOC1}", "{ORG1}", "{LOC2}"], "Låt första meningen börja direkt med {LOC1} som subjekt."),
    (["{ORG1}", "{LOC1}", "{PER1}"], "Låt första meningen börja direkt med {ORG1} som subjekt."),
    (["{PER1}", "{ORG1_GEN}", "{LOC1}"], "Låt första meningen börja direkt med {PER1} som subjekt."),
    (["{LOC1_GEN}", "{LOC2}", "{ORG1}"], "Använd {LOC1_GEN} som plats i genitiv mitt i texten."),
    (["{ORG1_GEN}", "{ORG2}", "{LOC1}"], "Använd {ORG1_GEN} som organisation i genitiv mitt i texten."),
    (["{PER_LAST}", "{ORG1}", "{LOC1_GEN}"], "Låt en mening börja med {PER_LAST} följt av ett verb."),
    (["{LOC1}", "{ORG1_GEN}", "{PER1_GEN}"], "Kombinera {LOC1}, {ORG1_GEN} och {PER1_GEN} naturligt i nyhetsstil."),
    (["{ORG1}", "{ORG2}", "{LOC1}", "{LOC2}"], "Skriv en saklig nyhetsnotis med två organisationer och två platser."),
]

SLOT_HINTS = {
    "{LOC1}": "en stad, ett landskap eller ett land",
    "{LOC2}": "en annan stad eller ett annat land",
    "{LOC1_GEN}": "en plats i genitiv (ägarform, t.ex. '{LOC1_GEN} ekonomi')",
    "{ORG1}": "ett företag, en myndighet, en förening eller ett medium",
    "{ORG2}": "en annan organisation",
    "{ORG1_GEN}": "en organisation i genitiv (ägarform, t.ex. '{ORG1_GEN} rapport')",
    "{PER1}": "ett fullständigt personnamn",
    "{PER1_GEN}": "ett personnamn i genitiv",
    "{PER_LAST}": "ett fristående efternamn",
}

ORG_CONTRAST_WORDS = [
    "myndigheten", "företaget", "banken", "kliniken", "vårdcentralen",
    "skolan", "förskolan", "universitetet", "föreningen", "kommunen",
    "redaktionen", "domstolen", "stiftelsen", "styrelsen", "förvaltningen",
    "leverantören", "operatören", "klubben", "bolaget", "institutet",
]


def build_v23_clean_prompt(rng: random.Random) -> tuple[str, bool]:
    domain, desc = rng.choice(CLEAN_V23_DOMAINS)
    is_med = domain in ("medicinsk fackartikel", "klinisk riktlinje")
    n_sents = rng.choice(["1-2 naturliga meningar", "2-3 meningar"])
    extra = (
        "- Du får gärna nämna vanliga medicinska begrepp, läkemedel (t.ex. metformin, omeprazol, ibuprofen) eller förkortningar (t.ex. EKG, CRP, HbA1c, NSAID, SSRI) men INGA personnamn, sjukhusnamn eller städer.\n"
        if is_med
        else "- Använd naturlig vardagssvenska utan några egennamn alls: inga personnamn, städer, länder, företag, myndigheter eller varumärken.\n"
    )
    prompt = (
        f"Skriv {n_sents} på idiomatisk svenska inom '{domain}' ({desc}).\n"
        "REGLER:\n"
        f"{extra}"
        "- Inga klamrar, inga siffror som liknar personnummer, telefonnummer, postnummer eller e-post.\n"
        "- Inga stora bokstäver mitt i en mening utom vanliga förkortningar.\n"
        "- Skriv enbart själva texten, utan rubrik eller punktlista."
    )
    return prompt, is_med


def build_v23_slotted_prompt(rng: random.Random) -> str:
    domain, desc = rng.choice(SLOTTED_V23_DOMAINS)
    slots, placement_hint = rng.choice(SLOTTED_V23_RECIPES)
    slot_str = ", ".join(f"{s} ({SLOT_HINTS[s]})" for s in slots)
    return (
        f"Skriv 2-3 naturliga meningar på saklig svenska inom '{domain}' ({desc}).\n"
        f"Inkludera exakt dessa platshållare: {slot_str}.\n"
        f"Placering: {placement_hint}\n"
        "REGLER:\n"
        "- Skriv platshållarna exakt som ovan med måsvingar (t.ex. {LOC1_GEN}, {ORG1_GEN}, {LOC1}, {ORG1}).\n"
        "- Hitta INTE på några andra egennamn utanför platshållarna.\n"
        "- Inga telefonnummer, postnummer, personnummer, e-post eller webbadresser.\n"
        "- Skriv enbart själva texten."
    )


def build_v23_contrast_prompt(rng: random.Random):
    r = rng.random()
    if r < 0.55:
        word = rng.choice(ORG_CONTRAST_WORDS)
        prompt = (
            "Skriv två korta, nästan identiska svenska texter (1-2 meningar vardera) märkta POS: och NEG:.\n"
            "- I POS: börjar första meningen eller en bisats med {ORG1_GEN} följt av ett substantiv (t.ex. beslut, rapport, satsning).\n"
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


def main():
    rng = random.Random(SEED)
    torch.manual_seed(SEED)

    prev = json.loads(BASE_POOL.read_text(encoding="utf-8"))
    clean_pool = list(prev.get("clean", []))
    slotted_pool = list(prev.get("slotted", []))
    contrast_pool = list(prev.get("contrast_pairs", []))
    clean_seen = set(clean_pool)
    slotted_seen = set(slotted_pool)
    contrast_seen = {f"{p['pos']} ||| {p['neg']}" for p in contrast_pool}
    used_models = list(prev.get("models", []))
    if f"{MODEL_ID}:v23-expand" not in used_models:
        used_models.append(f"{MODEL_ID}:v23-expand")

    goal_clean = len(clean_pool) + ADD_CLEAN
    goal_slotted = len(slotted_pool) + ADD_SLOTTED
    goal_contrast = len(contrast_pool) + ADD_CONTRAST
    rejects: dict[str, int] = {}

    def rec_rej(reason: str):
        k = reason.split(":")[0]
        rejects[k] = rejects.get(k, 0) + 1

    gpu_name = torch.cuda.get_device_name(0) if torch.cuda.is_available() else "cpu"
    print(
        f"== Loading {MODEL_ID} in native bf16 on {gpu_name} (batch={BATCH_SIZE}) ==\n"
        f"   Adding: +{ADD_CLEAN} clean, +{ADD_SLOTTED} slotted, +{ADD_CONTRAST} contrast",
        flush=True,
    )
    tokenizer = AutoTokenizer.from_pretrained(MODEL_ID)
    tokenizer.padding_side = "left"
    if tokenizer.pad_token_id is None:
        tokenizer.pad_token_id = tokenizer.eos_token_id
    model = AutoModelForCausalLM.from_pretrained(
        MODEL_ID,
        device_map="auto",
        torch_dtype=torch.bfloat16,
    ).eval()

    try:
        print(f"\n== [1/3] Expanding clean (blog/forum/medical/editorial) -> {goal_clean} ==", flush=True)
        for rnd in range(max(20, (ADD_CLEAN // BATCH_SIZE) * 3 + 8)):
            if len(clean_pool) >= goal_clean:
                break
            specs = [build_v23_clean_prompt(rng) for _ in range(BATCH_SIZE)]
            outs = base.generate_batch(model, tokenizer, [s[0] for s in specs], max_new_tokens=150)
            for (_, is_med), raw in zip(specs, outs):
                text = base.normalize_paragraph(raw)
                if text in clean_seen:
                    continue
                ok, reason = base.passes_deterministic_checks(
                    text,
                    set(),
                    require_slots=False,
                    extra_allowed_words=(MED_ALLOWED_CAPS if is_med else None),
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
                print(f"  clean: {len(clean_pool)}/{goal_clean} (round {rnd + 1})", flush=True)

        print(f"\n== [2/3] Expanding slotted (genitive LOC/ORG + sent-start) -> {goal_slotted} ==", flush=True)
        for rnd in range(max(20, (ADD_SLOTTED // BATCH_SIZE) * 3 + 8)):
            if len(slotted_pool) >= goal_slotted:
                break
            prompts = [build_v23_slotted_prompt(rng) for _ in range(BATCH_SIZE)]
            for raw in base.generate_batch(model, tokenizer, prompts, max_new_tokens=160):
                text = base.normalize_paragraph(raw)
                if text in slotted_seen:
                    continue
                ok, reason = base.passes_deterministic_checks(
                    text, V23_ALLOWED_SLOTS, require_slots=True, min_chars=35, min_words=9
                )
                if ok:
                    slotted_seen.add(text)
                    slotted_pool.append(text)
                    if len(slotted_pool) >= goal_slotted:
                        break
                else:
                    rec_rej(f"slotted_{reason}")
            if (rnd + 1) % 4 == 0 or len(slotted_pool) >= goal_slotted:
                print(f"  slotted: {len(slotted_pool)}/{goal_slotted} (round {rnd + 1})", flush=True)

        print(f"\n== [3/3] Expanding contrast (org_gen + homograph) -> {goal_contrast} ==", flush=True)
        for rnd in range(max(12, (ADD_CONTRAST // BATCH_SIZE) * 4 + 6)):
            if len(contrast_pool) >= goal_contrast:
                break
            specs = [build_v23_contrast_prompt(rng) for _ in range(BATCH_SIZE)]
            outs = base.generate_batch(model, tokenizer, [s[2] for s in specs], max_new_tokens=190)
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
                        pos, V23_ALLOWED_SLOTS | {"HOMO_PER"}, require_slots=True, min_chars=25, min_words=6
                    )
                    ok_n, rn = base.passes_deterministic_checks(
                        neg, {"HOMO_WORD"}, require_slots=True, min_chars=25, min_words=6
                    )
                else:
                    if "{ORG1_GEN}" not in pos:
                        rec_rej("contrast_missing_slot")
                        continue
                    ok_p, rp = base.passes_deterministic_checks(
                        pos, V23_ALLOWED_SLOTS, require_slots=True, min_chars=30, min_words=7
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
                print(f"  contrast: {len(contrast_pool)}/{goal_contrast} (round {rnd + 1})", flush=True)
    finally:
        del model
        del tokenizer
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()

    rng.shuffle(clean_pool)
    rng.shuffle(slotted_pool)
    rng.shuffle(contrast_pool)
    payload = {
        "schemaVersion": 1,
        "models": used_models,
        "seed": SEED,
        "counts": {
            "clean": len(clean_pool),
            "slotted": len(slotted_pool),
            "contrast_pairs": len(contrast_pool),
        },
        "rejectStats": rejects,
        "clean": clean_pool,
        "slotted": slotted_pool,
        "contrast_pairs": contrast_pool,
    }
    tmp = OUT_PATH.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, OUT_PATH)
    print(f"\n[ALL DONE] Wrote {OUT_PATH}: {payload['counts']}", flush=True)
    print(f"Rejects: {rejects}", flush=True)


if __name__ == "__main__":
    main()
