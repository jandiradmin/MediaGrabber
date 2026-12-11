"""Local translation with OPUS-MT (MarianMT) models, no network access.

A model for each language pair lives in offline_models/opus-mt-<src>-<tgt>.
"""
import copy
import os
import re
from functools import lru_cache

from .logging_setup import logger

MODELS_DIR = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    "offline_models",
)
BATCH_SIZE = 16


@lru_cache(maxsize=1)
def _load(path):
    from transformers import MarianMTModel, MarianTokenizer

    logger.info(f"Loading offline translator: {os.path.basename(path)}")
    tokenizer = MarianTokenizer.from_pretrained(path, local_files_only=True)
    model = MarianMTModel.from_pretrained(path, local_files_only=True).eval()
    return tokenizer, model


def _sentences(text):
    # The models are trained on single sentences and may drop the rest
    return [s for s in re.split(r"(?<=[.!?…])\s+", text.strip()) if s]


def translate_offline(segments, target, source=None):
    if source == target:
        return segments
    path = os.path.join(MODELS_DIR, f"opus-mt-{source}-{target}")
    if not os.path.isdir(path):
        have = sorted(
            d[len("opus-mt-"):] for d in os.listdir(MODELS_DIR)
            if d.startswith("opus-mt-")
        ) if os.path.isdir(MODELS_DIR) else []
        raise ValueError(
            f"No offline translation model for {source} -> {target}. "
            f"Installed: {', '.join(have) or 'none'}. "
            "Choose google_translator_batch in 'Translation process'."
        )

    import torch

    tokenizer, model = _load(path)
    result = copy.deepcopy(segments)
    parts = [(i, s) for i, seg in enumerate(result)
             for s in _sentences(seg["text"])]
    translated = [[] for _ in result]
    for n in range(0, len(parts), BATCH_SIZE):
        batch = parts[n:n + BATCH_SIZE]
        inputs = tokenizer(
            [s for _, s in batch],
            return_tensors="pt", padding=True, truncation=True, max_length=512,
        )
        with torch.inference_mode():
            output = model.generate(**inputs, num_beams=4, max_length=512)
        lines = tokenizer.batch_decode(output, skip_special_tokens=True)
        for (i, _), line in zip(batch, lines):
            translated[i].append(line.strip())
    for seg, lines in zip(result, translated):
        seg["text"] = " ".join(lines)
    return result
