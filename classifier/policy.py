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


def topic_comparison(scores):
    if not scores:
        return None, None, None, None
    topic = max(scores, key=scores.get)
    # Two wanted topics can agree that a Reel belongs in the feed.
    opposition = (key for key in scores if (key in DESIRED) != (topic in DESIRED))
    competing = max(opposition, key=scores.get, default=None)
    margin = scores[topic] - scores[competing] if competing is not None else None
    return topic, scores[topic], competing, margin


def verdict(scores, minimum, required_margin):
    topic, score, _, margin = topic_comparison(scores)
    if score is None or score < minimum or margin is None or margin < required_margin:
        return "uncertain"
    return "allow" if topic in DESIRED else "skip"


def response(visual, caption, disclosure, actual_frames):
    text_only = verdict(caption, 0.32, 0.035)
    visual_only = verdict(visual, 0.18, 0.018)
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
    topic, score, competing, margin = topic_comparison(combined)
    full = "uncertain"
    if not actual_frames:
        reason = "no_video_frame"
    elif score is None or score < 0.014:
        reason = "low_score"
    elif margin is None or margin < 0.014:
        # A strong caption can resolve a close match when the frames do not
        # independently favor a topic outside the user's interests.
        if topic in DESIRED and text_only == "allow" and visual_only == "uncertain":
            full, reason = "allow", "caption_supported_topic"
        else:
            reason = "close_topics"
    else:
        full = "allow" if topic in DESIRED else "skip"
        reason = "desired_topic" if full == "allow" else "other_topic"
    return {"verdict": full, "topic": topic, "text_only": text_only,
            "visual_only": visual_only, "ai_disclosure": False, "reason": reason,
            "score": score, "margin": margin, "competing_topic": competing}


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
        if self.device == "cpu":
            torch.set_num_threads(int(os.getenv("REELS_FILTER_CPU_THREADS", "1")))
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
        result = self.classify_batch([evidence])[0]
        if isinstance(result, Exception):
            raise result
        return result

    def classify_batch(self, items):
        images, snippets, groups = [], [], []
        for frames, poster, text in items:
            try:
                reel_images = [self.decode_image(encoded) for encoded in frames or ([poster] if poster else [])]
            except (OSError, ValueError) as error:
                groups.append(error)
                continue
            except self.image.DecompressionBombError:
                groups.append(ValueError("Image dimensions exceed evidence limit"))
                continue
            reel_snippets = [text[offset:offset + 180] for offset in range(0, min(len(text), 720), 180)]
            groups.append((len(reel_images), len(reel_snippets), bool(DISCLOSURE.search(text)), bool(frames)))
            images.extend(reel_images)
            snippets.extend(reel_snippets)
        with self.torch.inference_mode():
            image_scores = None
            if images:
                inputs = self.torch.stack(images).to(self.device)
                vectors = self.torch.nn.functional.normalize(self.model.encode_image(inputs).float())
                image_scores = (vectors @ self.prompts.T).cpu()
            text_scores = (self.embed_text(snippets) @ self.prompts.T).cpu() if snippets else None

        image_offset = text_offset = 0
        results = []
        for group in groups:
            if isinstance(group, Exception):
                results.append(group)
                continue
            frame_count, text_count, disclosure, actual_frames = group
            next_image = image_offset + frame_count
            next_text = text_offset + text_count
            visual = self.reduce_scores(image_scores[image_offset:next_image]) if frame_count else {}
            caption = self.reduce_scores(text_scores[text_offset:next_text]) if text_count else {}
            results.append(response(visual, caption, disclosure, actual_frames))
            image_offset, text_offset = next_image, next_text
        return results

    def decode_image(self, encoded):
        jpeg = base64.b64decode(encoded.split(",", 1)[1], validate=True)
        with self.image.open(io.BytesIO(jpeg), formats=["JPEG"]) as image:
            if max(image.size) > 384:
                raise ValueError("Image dimensions exceed evidence limit")
            padded = self.image_ops.pad(image.convert("RGB"), (384, 384), color=(105, 105, 105))
            return self.transform(padded)


class FixtureClassifier:
    """Returns known fixture decisions and requires that frame capture actually works."""

    name = "fixture"

    def classify_batch(self, items):
        return [self.classify(evidence) for evidence in items]

    def classify(self, evidence):
        frames, _, text = evidence
        match = re.search(r"\bfixture (art|filmmaking|faith|low_value)\b", text)
        topic = match[1] if match else None
        allowed = topic in DESIRED
        return {"verdict": ("allow" if allowed else "skip") if frames and topic else "uncertain",
                "topic": topic, "text_only": "allow" if allowed else "skip",
                "visual_only": "uncertain", "ai_disclosure": False}
