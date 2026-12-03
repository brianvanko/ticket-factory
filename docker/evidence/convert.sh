#!/bin/sh
# usage: convert.sh <in-dir> <out-dir> <gif-max-kb> <jpg-max-kb> <mp4-max-kb>
# <in-dir> holds *.webm and *.jpg (read-only). <out-dir> gets, for every .webm, a .gif (shown inline in the pull request) and an
# H.264 .mp4 (a video a browser plays when the file is opened), and a smaller .jpg for every .jpg, with the same base names.
# A file that cannot be brought under its limit is left out, never written over the limit.
set -u
IN="$1"; OUT="$2"; GIF_MAX_KB="${3:-2000}"; JPG_MAX_KB="${4:-150}"; MP4_MAX_KB="${5:-3000}"
mkdir -p "$OUT"
size_kb() { echo $(( ($(wc -c < "$1") + 1023) / 1024 )); }

for f in "$IN"/*.webm; do
  [ -e "$f" ] || continue
  base=$(basename "$f" .webm)
  # Widths and rates tried in turn, smallest last; the first GIF under the limit is kept.
  for spec in "480 8 20" "400 6 20" "320 5 15" "240 4 12"; do
    set -- $spec
    w=$1; fps=$2; secs=$3
    ffmpeg -v error -y -t "$secs" -i "$f" \
      -vf "fps=$fps,scale=$w:-2:flags=lanczos,split[a][b];[a]palettegen=max_colors=64[p];[b][p]paletteuse=dither=bayer:bayer_scale=4" \
      -loop 0 -f gif "$OUT/$base.gif.tmp" 2>/dev/null
    if [ -s "$OUT/$base.gif.tmp" ] && [ "$(size_kb "$OUT/$base.gif.tmp")" -le "$GIF_MAX_KB" ]; then
      mv "$OUT/$base.gif.tmp" "$OUT/$base.gif"
      break
    fi
    rm -f "$OUT/$base.gif.tmp"
  done
  # The same recording as H.264 (yuv420p, even sides, moov atom first so it plays at once). Width, rate and quality are tried in
  # turn, smallest last; the first file under the limit is kept. At most 60 seconds, no sound.
  for spec in "960 24 28" "720 15 32" "480 12 36" "360 10 40"; do
    set -- $spec
    w=$1; fps=$2; crf=$3
    ffmpeg -v error -y -t 60 -i "$f" -an \
      -vf "fps=$fps,scale='trunc(min($w,iw)/2)*2':-2" \
      -c:v libx264 -preset veryfast -crf "$crf" -pix_fmt yuv420p -movflags +faststart -f mp4 "$OUT/$base.mp4.tmp" 2>/dev/null
    if [ -s "$OUT/$base.mp4.tmp" ] && [ "$(size_kb "$OUT/$base.mp4.tmp")" -le "$MP4_MAX_KB" ]; then
      mv "$OUT/$base.mp4.tmp" "$OUT/$base.mp4"
      break
    fi
    rm -f "$OUT/$base.mp4.tmp"
  done
done

for f in "$IN"/*.jpg; do
  [ -e "$f" ] || continue
  base=$(basename "$f" .jpg)
  # JPEG quality 2 (best) to 31 (worst); the first one under the limit is kept. Width at most 960.
  for q in 5 8 12 18 25; do
    ffmpeg -v error -y -i "$f" -vf "scale='min(960,iw)':-2" -q:v "$q" -f image2 "$OUT/$base.jpg.tmp" 2>/dev/null
    if [ -s "$OUT/$base.jpg.tmp" ] && [ "$(size_kb "$OUT/$base.jpg.tmp")" -le "$JPG_MAX_KB" ]; then
      mv "$OUT/$base.jpg.tmp" "$OUT/$base.jpg"
      break
    fi
    rm -f "$OUT/$base.jpg.tmp"
  done
done
exit 0
