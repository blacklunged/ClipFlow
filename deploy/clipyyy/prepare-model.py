"""Download the pinned Whisper snapshot and verify it with the ASR runtime."""

import hashlib
from pathlib import Path
import subprocess
import sys
import tempfile
from urllib.request import urlopen

from huggingface_hub import snapshot_download

from transcribe import MODEL_FILES


FACE_MODEL_URL = (
    "https://storage.googleapis.com/mediapipe-models/face_detector/"
    "blaze_face_short_range/float16/latest/blaze_face_short_range.tflite"
)
FACE_MODEL_SHA256 = "b4578f35940bf5a1a655214a1cce5cab13eba73c1297cd78e1a04c2380b0152f"


def prepare_face_model(directory: Path) -> None:
    target = directory / "blaze_face_short_range.tflite"
    if target.is_file() and hashlib.sha256(target.read_bytes()).hexdigest() == FACE_MODEL_SHA256:
        return
    with urlopen(FACE_MODEL_URL, timeout=30) as response:
        model = response.read(256 * 1024)
    if hashlib.sha256(model).hexdigest() != FACE_MODEL_SHA256:
        raise ValueError("MediaPipe face model checksum mismatch")
    with tempfile.NamedTemporaryFile(dir=directory, delete=False) as temporary:
        temporary.write(model)
    Path(temporary.name).replace(target)


def main() -> None:
    model_dir = Path("/data/models/whisper-small")
    if not all((model_dir / name).is_file() for name in MODEL_FILES):
        snapshot_download(
            repo_id="Systran/faster-whisper-small",
            revision="536b0662742c02347bc0e980a01041f333bce120",
            allow_patterns=list(MODEL_FILES),
            local_dir=model_dir,
        )
    prepare_face_model(model_dir.parent)
    with tempfile.TemporaryDirectory(prefix="clipflow-model-") as home:
        subprocess.run(
            [sys.executable, "-I", str(Path(__file__).with_name("transcribe.py")), "--check"],
            env={"CLIPYYY_HOME": home, "CLIPFLOW_WHISPER_MODEL_DIR": str(model_dir)},
            check=True,
        )


if __name__ == "__main__":
    main()
