"""One-shot CPU speech worker. Input and output use pipes only.

Set PATH to a virtual environment with sherpa-onnx and numpy. Invoked by
the runtime with Python isolated mode, no user site and no bytecode cache.
"""
import io
import json
from pathlib import Path
import sys
import wave


def transcribe(root, language):
    import numpy as np
    import sherpa_onnx as ort

    pcm = sys.stdin.buffer.read(2880001)
    if not pcm or len(pcm) % 2 or len(pcm) > 2880000:
        raise ValueError("invalid PCM")
    model = ort.OfflineRecognizer.from_sense_voice(
        model=str(root / "model.int8.onnx"), tokens=str(root / "tokens.txt"),
        num_threads=1, language=language, use_itn=True,
    )
    stream = model.create_stream()
    samples = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768
    stream.accept_waveform(16000, samples)
    model.decode_stream(stream)
    result = stream.result
    text = result.text.strip() if result.event in ("", "<|Speech|>") else ""
    emotion = {
        "<|NEUTRAL|>": "平静", "<|HAPPY|>": "开心", "<|ANGRY|>": "生气",
        "<|SAD|>": "难过", "<|SURPRISED|>": "惊讶", "<|FEARFUL|>": "害怕",
        "<|DISGUSTED|>": "厌恶",
    }.get(result.emotion)
    return json.dumps({"text": text, "emotion": emotion}).encode("ascii")


def synthesize(root, speed):
    import numpy as np
    import sherpa_onnx as ort

    text = sys.stdin.buffer.read(2049).decode("utf-8").strip()
    if not text or len(text) > 500 or not 80 <= int(speed) <= 320:
        raise ValueError("invalid speech input")
    vits = ort.OfflineTtsVitsModelConfig(
        model=str(root / "model.onnx"), tokens=str(root / "tokens.txt"),
        lexicon=str(root / "lexicon.txt"),
    )
    rules = ["phone.fst", "date.fst", "number.fst", "new_heteronym.fst"]
    cfg = ort.OfflineTtsConfig(
        model=ort.OfflineTtsModelConfig(vits=vits, num_threads=1),
        rule_fsts=",".join(str(root / name) for name in rules),
    )
    if not cfg.validate():
        raise ValueError("invalid model")
    tts = ort.OfflineTts(cfg)
    audio = tts.generate(text, sid=0, speed=int(speed) / 155)
    data = np.asarray(audio.samples, dtype=np.float32)
    if not 8000 <= audio.sample_rate <= 48000 or not 500 <= data.size <= 4194282:
        raise ValueError("invalid duration")
    if not np.isfinite(data).all() or np.max(np.abs(data)) < 0.001:
        raise ValueError("invalid samples")
    out = io.BytesIO()
    with wave.open(out, "wb") as writer:
        writer.setparams((1, 2, audio.sample_rate, 0, "NONE", ""))
        writer.writeframes((np.clip(data, -1, 1) * 32767).astype("<i2").tobytes())
    return out.getvalue()


if __name__ == "__main__":
    mode, directory, option = sys.argv[1:]
    root = Path(directory)
    if not root.is_absolute() or root.resolve(strict=True) != root:
        raise ValueError("invalid model directory")
    job = {"sensevoice": transcribe, "melo": synthesize}[mode]
    sys.stdout.buffer.write(job(root, option))
