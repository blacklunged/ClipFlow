#!/usr/bin/env python3
"""Check local clipyyy source loading and transcription without OpenRouter."""

from __future__ import annotations

import argparse
import json
import os
import tempfile
from pathlib import Path


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="Short local video file")
    parser.add_argument(
        "--home",
        type=Path,
        default=Path(os.environ["CLIPYYY_HOME"])
        if os.environ.get("CLIPYYY_HOME")
        else None,
        help="Isolated CLIPYYY_HOME (or set CLIPYYY_HOME)",
    )
    parser.add_argument("--model", default="tiny", help="Whisper model size")
    parser.add_argument("--language", default="en", help="Language code or auto")
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    if args.home is None:
        raise SystemExit("set CLIPYYY_HOME or pass --home")
    if not args.source.is_file():
        raise SystemExit(f"source file not found: {args.source}")

    home = args.home.expanduser().resolve()
    home.mkdir(parents=True, exist_ok=True)
    os.environ["CLIPYYY_HOME"] = str(home)
    os.environ.pop("OPENROUTER_API_KEY", None)

    from clipyyy.source import fetch_source
    from clipyyy.transcribe import transcribe

    with tempfile.TemporaryDirectory(prefix="local-smoke-", dir=home) as temp:
        work_dir = Path(temp)
        download = fetch_source(str(args.source.resolve()), work_dir)
        result = transcribe(
            Path(download["video_path"]), work_dir, args.model, args.language
        )

    print(
        json.dumps(
            {
                "home": str(home),
                "download": {
                    key: value
                    for key, value in download.items()
                    if key != "video_path"
                },
                "language": result["language"],
                "model": result["model"],
                "words": result["words"],
                "sentences": result["sentences"],
            },
            ensure_ascii=False,
            indent=2,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
