#!/usr/bin/env python3
"""Run the pinned clipyyy transcription stage without its pipeline or LLM."""

from __future__ import annotations

import argparse
import hashlib
import importlib
import json
import os
import resource
import sys
import tempfile
import threading
import time
from pathlib import Path
from types import ModuleType
from typing import Any, Callable

ENGINE_REVISION = "fb45e2b0efc300e8f5a090618dc4f4a3c61016e2"
ENGINE_VERSION = "0.1.0"
MODEL_SHA256 = "3e305921506d8872816023e4c273e75d2419fb89b24da97b4fe7bce14170d671"
TRANSCRIBE_SOURCE_SHA256 = "f9397b8d3487b18087ba9cb3735cec87d2237683f42df988aaf5ea11b32d1e29"
LANGUAGE = "ru"
MODEL = "small"
MODEL_FILES = ("model.bin", "config.json", "tokenizer.json", "vocabulary.txt")


class UnavailableError(Exception):
    """The pinned runtime or the local model snapshot is unavailable."""


def _environment() -> tuple[Path, Path]:
    home_value = os.environ.get("CLIPYYY_HOME", "")
    model_value = os.environ.get("CLIPFLOW_WHISPER_MODEL_DIR", "")
    if not home_value or not Path(home_value).is_absolute():
        raise UnavailableError("CLIPYYY_HOME must be an absolute path")
    if not model_value or not Path(model_value).is_absolute():
        raise UnavailableError("CLIPFLOW_WHISPER_MODEL_DIR must be an absolute path")

    home = Path(home_value).resolve()
    model_dir = Path(model_value).resolve()
    try:
        home.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        raise UnavailableError("CLIPYYY_HOME is unavailable") from exc
    if not model_dir.is_dir() or any(not (model_dir / name).is_file() for name in MODEL_FILES):
        raise UnavailableError("local faster-whisper small snapshot is unavailable")
    try:
        with (model_dir / "model.bin").open("rb") as model:
            if hashlib.file_digest(model, "sha256").hexdigest() != MODEL_SHA256:
                raise UnavailableError("faster-whisper small snapshot checksum mismatch")
    except OSError as exc:
        raise UnavailableError("faster-whisper small snapshot cannot be read") from exc
    return home, model_dir


def _limit_cpu() -> int:
    """Apply the worker's CPU budget to native thread pools."""
    available = (
        len(os.sched_getaffinity(0))
        if hasattr(os, "sched_getaffinity")
        else (os.cpu_count() or 1)
    )
    budget = os.environ.get("CLIPFLOW_ASR_CPU_THREADS") or str(available)
    threads = min(available, max(1, int(budget)))
    for name in (
        "OMP_NUM_THREADS",
        "OMP_THREAD_LIMIT",
        "OPENBLAS_NUM_THREADS",
        "MKL_NUM_THREADS",
        "NUMEXPR_NUM_THREADS",
        "CT2_NUM_THREADS",
    ):
        os.environ[name] = str(threads)
    return threads


def _scrub_external_credentials() -> None:
    for name in tuple(os.environ):
        upper = name.upper()
        if (
            upper.startswith("CLIPYYY_LLM_")
            or upper.startswith("OPENROUTER_")
            or upper.startswith("PEXELS_")
            or upper.startswith("BUFFER_")
            or upper.startswith("S3_")
        ):
            os.environ.pop(name, None)
    sys.dont_write_bytecode = True
    os.environ["CUDA_VISIBLE_DEVICES"] = ""
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"


def _load_engine() -> tuple[ModuleType, Callable[..., dict[str, Any]]]:
    try:
        package = importlib.import_module("clipyyy")
        module = importlib.import_module("clipyyy.transcribe")
        function = getattr(module, "transcribe")
        source_path = Path(module.__file__).resolve()
        source_hash = hashlib.sha256(source_path.read_bytes()).hexdigest()
    except Exception as exc:
        raise UnavailableError("pinned clipyyy runtime is unavailable") from exc
    if getattr(package, "__version__", None) != ENGINE_VERSION:
        raise UnavailableError("clipyyy runtime version mismatch")
    if source_hash != TRANSCRIBE_SOURCE_SHA256:
        raise UnavailableError("clipyyy transcribe source does not match the pinned revision")
    return module, function


def _check_model(model_dir: Path, threads: int) -> None:
    try:
        from faster_whisper import WhisperModel

        # A local absolute directory is passed to CTranslate2. Offline flags above
        # make a missing local file fail instead of resolving a Hub model name.
        model = WhisperModel(
            str(model_dir), device="cpu", compute_type="int8", cpu_threads=threads, num_workers=1
        )
        del model
    except Exception as exc:
        raise UnavailableError("faster-whisper runtime or local model is unavailable") from exc


def _directory_bytes(path: Path) -> int:
    total = 0
    for root, _, names in os.walk(path):
        for name in names:
            try:
                total += (Path(root) / name).stat().st_size
            except OSError:
                continue
    return total


class _DiskSampler:
    def __init__(self, path: Path):
        self.path = path
        self.peak = 0
        self.stop_event = threading.Event()
        self.thread = threading.Thread(target=self._sample, daemon=True)

    def _sample(self) -> None:
        while not self.stop_event.is_set():
            self.peak = max(self.peak, _directory_bytes(self.path))
            self.stop_event.wait(0.01)
        self.peak = max(self.peak, _directory_bytes(self.path))

    def __enter__(self) -> _DiskSampler:
        self.thread.start()
        return self

    def __exit__(self, *_: object) -> None:
        self.stop_event.set()
        self.thread.join()


def _peak_rss_bytes() -> int:
    value = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return int(value * (1024 if sys.platform.startswith("linux") else 1))


def _run(source: Path, home: Path, model_dir: Path, engine: Callable[..., dict[str, Any]]) -> dict[str, Any]:
    if not source.is_file():
        raise ValueError("prepared audio file is unavailable")
    wall_start = time.monotonic_ns()
    cpu_start = time.process_time_ns()
    with tempfile.TemporaryDirectory(prefix="asr-", dir=home) as work_name:
        work_dir = Path(work_name)
        with _DiskSampler(work_dir) as sampler:
            result = engine(source, work_dir, str(model_dir), LANGUAGE)
        wall_ms = round((time.monotonic_ns() - wall_start) / 1_000_000)
        cpu_ms = round((time.process_time_ns() - cpu_start) / 1_000_000)
        words = result.get("words")
        sentences = result.get("sentences")
        language = result.get("language")
        if not isinstance(words, list) or not isinstance(sentences, list) or not isinstance(language, str):
            raise ValueError("clipyyy returned an invalid transcription shape")
        return {
            "language": language,
            "model": MODEL,
            "words": words,
            "sentences": sentences,
            "resources": {
                "wallMs": wall_ms,
                "cpuMs": cpu_ms,
                "peakRssBytes": _peak_rss_bytes(),
                "diskBytes": sampler.peak,
            },
        }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("source", nargs="?", type=Path, help="prepared local audio file")
    mode.add_argument("--check", action="store_true", help="validate runtime and local model without inference")
    args = parser.parse_args(argv)

    _scrub_external_credentials()
    try:
        threads = _limit_cpu()
        home, model_dir = _environment()
        _, engine = _load_engine()
        if args.check:
            _check_model(model_dir, threads)
            print(json.dumps({"ready": True, "revision": ENGINE_REVISION, "model": MODEL}, separators=(",", ":")))
            return 0
        assert args.source is not None
        print(json.dumps(_run(args.source.resolve(), home, model_dir, engine), ensure_ascii=False, separators=(",", ":")))
        return 0
    except UnavailableError as exc:
        print(f"unavailable: {exc}", file=sys.stderr)
        return 78
    except Exception as exc:
        print(f"transcription failed: {type(exc).__name__}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
