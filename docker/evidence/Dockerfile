# Turns the browser journeys' recordings into what goes in a pull request: a small animated GIF per journey, an H.264 video of the
# same run, and screenshots shrunk to a size a repository can carry. ffmpeg only; it runs with no network, on a read-only copy of the pictures.
FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg \
 && rm -rf /var/lib/apt/lists/* \
 && ffmpeg -hide_banner -encoders 2>/dev/null | grep -q libx264
COPY convert.sh /usr/local/bin/convert.sh
RUN chmod 0755 /usr/local/bin/convert.sh
USER nobody
ENTRYPOINT ["/usr/local/bin/convert.sh"]
