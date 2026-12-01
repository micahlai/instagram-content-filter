"""Option B. Local visual and caption embeddings with explicit synthetic-media disclosures."""

import base64
import io
import os
import re
from collections import defaultdict

MODEL = "MobileCLIP-S2"
TOPICS = {
    "art": ("an artist making a drawing painting sculpture or design", "a tutorial on art technique"),
    "filmmaking": ("a cinematographer filming a scene", "filmmaking lighting color grading and camera techniques"),
    "faith": ("a Christian reading scripture or explaining a Bible passage", "Christian theology and apologetics"),
    "low_value": ("a random viral meme prank or reaction video", "a gameplay clip with unrelated split screen footage"),
    "unwanted": ("a graphic violent fight or sexually suggestive imagery", "shocking and disturbing content"),
    "unrelated": ("an everyday personal update or selfie", "a product advertisement sports cooking or travel video"),
}
DESIRED = {"art", "filmmaking", "faith"}
DISCLOSURE = re.compile(
    r"\b(?:#?aigenerated|#?aiart|#?aifilm|#?aivideo|ai[- ]generated(?:\s+(?:video|art|imagery))?|made (?:with|by) (?:generative )?ai|created (?:with|using) (?:midjourney|sora|veo|runway))\b",
    re.IGNORECASE,
)


def verdict(scores, minimum, margin):
    if not scores:
        return "uncertain", None
    ranked = sorted(scores, key=scores.get, reverse=True)
    topic = ranked[0]
    if scores[topic] < minimum or scores[topic] - scores[ranked[1]] < margin:
        return "uncertain", topic
    return ("allow" if topic in DESIRED else "skip"), topic


def response(visual, caption, disclosure, actual_frames):
    text_only, _ = verdict(caption, 0.32, 0.035)
    visual_only, _ = verdict(visual, 0.18, 0.018)
    if disclosure:
        return {"verdict": "skip", "topic": "ai_disclosure", "text_only": "skip",
                "visual_only": visual_only, "ai_disclosure": True, "reason": "ai_disclosure"}
    # Center each modality across the rubric before combining incompatible cosine baselines.
    combined = defaultdict(float)
    for scores, weight in ((visual, 0.7), (caption, 0.3)):
        if scores:
            baseline = sum(scores.values()) / len(scores)
            for topic, score in scores.items():
                combined[topic] += weight * (score - baseline)
    full, topic = verdict(combined, 0.014, 0.014)
    ranked = sorted(combined.values(), reverse=True)
    score = ranked[0] if ranked else None
    margin = ranked[0] - ranked[1] if ranked else None
    if not actual_frames:
        full = "uncertain"
        reason = "no_video_frame"
    elif score is None or score < 0.014:
        reason = "low_score"
    elif margin < 0.014:
        reason = "close_topics"
    else:
        reason = "desired_topic" if full == "allow" else "other_topic"
    return {"verdict": full, "topic": topic, "text_only": text_only,
            "visual_only": visual_only, "ai_disclosure": False, "reason": reason,
            "score": score, "margin": margin}


class MobileClassifier:
    name = MODEL

    def __init__(self):
        import open_clip
        import torch
        from PIL import Image, ImageOps

        self.torch = torch
        self.image = Image
        self.image_ops = ImageOps
        self.device = os.getenv("REELS_FILTER_DEVICE", "cpu")
        self.model, _, self.transform = open_clip.create_model_and_transforms(
            MODEL, pretrained="datacompdr", device=self.device,
        )
        self.model.eval()
        self.tokenize = open_clip.get_tokenizer(MODEL)
        self.labels = [topic for topic, prompts in TOPICS.items() for _ in prompts]
        self.prompts = self.embed_text([prompt for prompts in TOPICS.values() for prompt in prompts])

    def embed_text(self, strings):
        tokens = self.tokenize(strings).to(self.device)
        with self.torch.inference_mode():
            return self.torch.nn.functional.normalize(self.model.encode_text(tokens).float())

    def reduce_scores(self, similarities):
        values = similarities.mean(dim=0).cpu().tolist()
        return {topic: max(value for label, value in zip(self.labels, values) if label == topic) for topic in TOPICS}

    def classify(self, evidence):
        frames, poster, text = evidence
        visual, caption = {}, {}
        with self.torch.inference_mode():
            if frames or poster:
                tensors = []
                for encoded in frames or [poster]:
                    jpeg = base64.b64decode(encoded.split(",", 1)[1], validate=True)
                    with self.image.open(io.BytesIO(jpeg), formats=["JPEG"]) as image:
                        if max(image.size) > 384:
                            raise ValueError("Image dimensions exceed evidence limit")
                        padded = self.image_ops.pad(image.convert("RGB"), (384, 384), color=(105, 105, 105))
                        tensors.append(self.transform(padded))
                inputs = self.torch.stack(tensors).to(self.device)
                vectors = self.torch.nn.functional.normalize(self.model.encode_image(inputs).float())
                visual = self.reduce_scores(vectors @ self.prompts.T)
            if text:
                snippets = [text[offset:offset + 180] for offset in range(0, min(len(text), 720), 180)]
                caption = self.reduce_scores(self.embed_text(snippets) @ self.prompts.T)
        return response(visual, caption, bool(DISCLOSURE.search(text)), bool(frames))


class FixtureClassifier:
    """Returns known fixture decisions and requires that frame capture actually works."""

    name = "fixture"

    def classify(self, evidence):
        frames, _, text = evidence
        match = re.search(r"\bfixture (art|filmmaking|faith|low_value)\b", text)
        topic = match[1] if match else None
        allowed = topic in DESIRED
        return {"verdict": ("allow" if allowed else "skip") if frames and topic else "uncertain",
                "topic": topic, "text_only": "allow" if allowed else "skip",
                "visual_only": "uncertain", "ai_disclosure": False}
