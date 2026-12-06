#!/bin/sh
# Level-match UI cues to "UI Mouse Interaction.mp3" (reference: -14.8 LUFS integrated, -1.8 dBFS peak).
# Originals live in sfx-src/original/. Output ceiling is -1.5 dBFS (alimiter limit 0.84).
# Verify: ffmpeg -i <file> -af ebur128=peak=true -f null -
set -e
cd "$(dirname "$0")"
LIM="alimiter=limit=0.84:attack=1:release=30:level=disabled"
ffmpeg -y -i "original/Saved Memory1.mp3" -af "volume=6.2dB,$LIM" -c:a libmp3lame -b:a 192k "../public/sfx/Saved Memory1.mp3"
ffmpeg -y -i "original/Through blackhole.mp3" -af "acompressor=threshold=-30dB:ratio=3:attack=5:release=120:makeup=1,volume=20.4dB,$LIM" -c:a libmp3lame -b:a 192k "../public/sfx/Through blackhole.mp3"
