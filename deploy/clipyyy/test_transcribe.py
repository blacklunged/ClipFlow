from __future__ import annotations

import contextlib
import hashlib
import importlib.util
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from types import ModuleType
from unittest.mock import patch


SCRIPT = Path(__file__).with_name("transcribe.py")
SPEC = importlib.util.spec_from_file_location("clipflow_clipyyy_transcribe", SCRIPT)
assert SPEC is not None and SPEC.loader is not None
wrapper = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(wrapper)


class TranscribeContractTests(unittest.TestCase):
    def test_native_thread_budget_can_use_all_available_cpus(self) -> None:
        with patch.dict(os.environ, {"CLIPFLOW_ASR_CPU_THREADS": "12"}, clear=True), patch.object(
            os, "sched_getaffinity", return_value=set(range(8)), create=True
        ):
            self.assertEqual(wrapper._limit_cpu(), 8)
            self.assertEqual(os.environ["OMP_NUM_THREADS"], "8")
            self.assertEqual(os.environ["OMP_THREAD_LIMIT"], "8")

    def test_main_emits_pinned_shape_and_scrubs_llm_credentials(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root / "prepared.wav"
            source.write_bytes(b"wav fixture")
            home = root / "attempt"
            model_dir = root / "small-snapshot"
            model_dir.mkdir()
            (model_dir / "model.bin").write_bytes(b"model")
            for name in ("config.json", "tokenizer.json", "vocabulary.txt"):
                (model_dir / name).write_text("{}", encoding="utf-8")
            calls: list[tuple[Path, Path, str, str]] = []

            def fake_engine(audio: Path, work: Path, model: str, language: str) -> dict:
                self.assertFalse(work == home)
                self.assertFalse(os.environ.get("OPENROUTER_API_KEY"))
                self.assertFalse(os.environ.get("CLIPYYY_LLM_MODEL"))
                calls.append((audio, work, model, language))
                return {
                    "language": "ru",
                    "model": str(model_dir),
                    "words": [{"word": "Тест.", "start": 0.1, "end": 0.5}],
                    "sentences": [{"text": "Тест.", "start": 0.1, "end": 0.5}],
                }

            environment = {
                "PATH": os.environ.get("PATH", ""),
                "CLIPYYY_HOME": str(home),
                "CLIPFLOW_WHISPER_MODEL_DIR": str(model_dir),
                "OPENROUTER_API_KEY": "test-secret-sentinel",
                "CLIPYYY_LLM_MODEL": "test-model-sentinel",
            }
            stdout = io.StringIO()
            with patch.dict(os.environ, environment, clear=True), patch.object(
                wrapper, "_limit_cpu", lambda: None
            ), patch.object(wrapper, "MODEL_SHA256", hashlib.sha256(b"model").hexdigest()), patch.object(wrapper, "_load_engine", return_value=(ModuleType("unused"), fake_engine)), contextlib.redirect_stdout(stdout):
                code = wrapper.main([str(source)])

            self.assertEqual(code, 0)
            payload = json.loads(stdout.getvalue())
            self.assertEqual(payload["language"], "ru")
            self.assertEqual(payload["model"], "small")
            self.assertEqual(payload["words"][0]["word"], "Тест.")
            self.assertEqual(set(payload["resources"]), {"wallMs", "cpuMs", "peakRssBytes", "diskBytes"})
            self.assertEqual(calls[0], (source.resolve(), calls[0][1], str(model_dir.resolve()), "ru"))
            self.assertTrue(calls[0][1].is_relative_to(home))

    def test_empty_transcription_is_a_successful_empty_result(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            audio = root / "prepared.wav"
            audio.write_bytes(b"wav fixture")
            home = root / "attempt"
            home.mkdir()
            result = wrapper._run(
                audio,
                home,
                root / "model",
                lambda *_: {"language": "ru", "model": "small", "words": [], "sentences": []},
            )
        self.assertEqual(result["words"], [])
        self.assertEqual(result["sentences"], [])

    def test_missing_local_model_returns_78_without_engine_call(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            environment = {
                "PATH": os.environ.get("PATH", ""),
                "CLIPYYY_HOME": str(root / "attempt"),
                "CLIPFLOW_WHISPER_MODEL_DIR": str(root / "missing-model"),
            }
            stdout = io.StringIO()
            stderr = io.StringIO()
            with patch.dict(os.environ, environment, clear=True), patch.object(
                wrapper, "_limit_cpu", lambda: None
            ), contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                code = wrapper.main(["--check"])
        self.assertEqual(code, 78)
        self.assertEqual(stdout.getvalue(), "")
        self.assertIn("unavailable:", stderr.getvalue())


if __name__ == "__main__":
    unittest.main()
