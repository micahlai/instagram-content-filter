"""Encode the same MobileCLIP-S2 visual features as the filter, plus CLAP audio."""
from contextlib import nullcontext
import io
import os
import wave

CLIP_MODEL = "MobileCLIP-S2"
CLIP_CHECKPOINT = "datacompdr"
CLAP_MODEL = "laion/clap-htsat-unfused"
CLAP_SAMPLE_RATE = 48_000
WIRE_SAMPLE_RATE = 16_000


class Encoders:
    def __init__(self):
        import open_clip
        import torch
        from transformers import ClapFeatureExtractor, ClapModel

        self.torch = torch
        self.device = os.getenv("COLLECTION_DEVICE", "cpu")
        torch.set_num_threads(int(os.getenv("COLLECTION_CPU_THREADS", "2")))
        if self.device.startswith("cuda") and not torch.cuda.is_available():
            raise RuntimeError("CUDA was selected but is unavailable to PyTorch")
        self.clip, _, self.transform = open_clip.create_model_and_transforms(
            CLIP_MODEL, pretrained=CLIP_CHECKPOINT, device=self.device
        )
        self.clip.eval()
        self.clap_processor = ClapFeatureExtractor.from_pretrained(CLAP_MODEL)
        self.clap = ClapModel.from_pretrained(CLAP_MODEL).to(self.device).eval()
        self.revision = getattr(self.clap.config, "_commit_hash", None)
        self.clip_stream = None
        self.clap_stream = None
        if self.device.startswith("cuda"):
            self.clip_stream = torch.cuda.Stream(device=self.device)
            self.clap_stream = torch.cuda.Stream(device=self.device)
            initialized = torch.cuda.current_stream(device=self.device)
            self.clip_stream.wait_stream(initialized)
            self.clap_stream.wait_stream(initialized)

    def images(self, frames):
        from PIL import Image, ImageOps

        batch = []
        for frame in frames:
            with Image.open(io.BytesIO(frame), formats=["JPEG"]) as image:
                if not 1 <= min(image.size) <= max(image.size) <= 384:
                    raise ValueError("Frame dimensions exceed capture limits")
                padded = ImageOps.pad(image.convert("RGB"), (384, 384), color=(105, 105, 105))
                batch.append(self.transform(padded))
        if not batch:
            return []
        stream = self.torch.cuda.stream(self.clip_stream) if self.clip_stream else nullcontext()
        with self.torch.inference_mode(), stream:
            vectors = self.clip.encode_image(self.torch.stack(batch).to(self.device)).float()
            return self.torch.nn.functional.normalize(vectors).cpu().tolist()

    def audio(self, clip):
        import numpy as np
        from scipy.signal import resample_poly

        with wave.open(io.BytesIO(clip), "rb") as audio:
            if (audio.getnchannels(), audio.getsampwidth(), audio.getframerate()) != (1, 2, WIRE_SAMPLE_RATE):
                raise ValueError("Expected 16 kHz mono signed 16-bit WAV")
            count = audio.getnframes()
            if not 0 < count <= WIRE_SAMPLE_RATE * 10:
                raise ValueError("Audio duration exceeds capture limits")
            samples = audio.readframes(count)
            if len(samples) != count * 2:
                raise ValueError("Truncated audio")

        waveform = np.frombuffer(samples, dtype="<i2").astype(np.float32) / 32768
        waveform = resample_poly(waveform, CLAP_SAMPLE_RATE, WIRE_SAMPLE_RATE)
        inputs = self.clap_processor(
            waveform, sampling_rate=CLAP_SAMPLE_RATE, return_tensors="pt"
        )
        stream = self.torch.cuda.stream(self.clap_stream) if self.clap_stream else nullcontext()
        with self.torch.inference_mode(), stream:
            vector = self.clap.get_audio_features(**inputs.to(self.device)).float()
            return self.torch.nn.functional.normalize(vector).cpu()[0].tolist(), count / WIRE_SAMPLE_RATE
