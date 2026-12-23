#!/usr/bin/env bash
set -euo pipefail

fixture_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
for seconds in 60 180; do
  ffmpeg -hide_banner -loglevel error -y \
    -f lavfi -i "testsrc2=size=320x180:rate=25:duration=${seconds}" \
    -f lavfi -i "sine=frequency=440:sample_rate=48000:duration=${seconds}" \
    -vf "drawtext=text='frame %{n}':fontcolor=white:fontsize=20:box=1:boxcolor=black@0.8:x=10:y=10" \
    -c:v libx264 -preset ultrafast -crf 32 -pix_fmt yuv420p \
    -c:a aac -b:a 48k -shortest \
    "${fixture_dir}/scene-${seconds}s.mp4"
done

ffmpeg -hide_banner -loglevel error -y \
  -f lavfi -i 'color=c=red@0.7:s=160x60:d=1' \
  -frames:v 1 "${fixture_dir}/banner.png"
