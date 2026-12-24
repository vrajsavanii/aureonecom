# AUREON Product Radar — Worker Dockerfile
# Multi-arch: python:3.12-slim and Debian Tesseract packages support linux/amd64 and linux/arm64.
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

# System packages: Tesseract OCR (English, Hindi, Gujarati), libpq runtime, image libs
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    libjpeg62-turbo \
    libpq5 \
    tesseract-ocr \
    tesseract-ocr-eng \
    tesseract-ocr-guj \
    tesseract-ocr-hin \
    zlib1g \
    && rm -rf /var/lib/apt/lists/*

# Non-root application user (uid/gid 1000 matches docker-compose.yml)
RUN groupadd --gid 1000 radar \
    && useradd --uid 1000 --gid 1000 --create-home --shell /usr/sbin/nologin radar

WORKDIR /app

# Install Python package (lean default; omit heavy [ml] extra unless enabled explicitly)
COPY pyproject.toml ./
COPY src ./src
RUN pip install --no-cache-dir . \
    && mkdir -p /app/data/media /app/sessions /app/config /app/supabase/migrations \
    && chown -R radar:radar /app

USER radar

HEALTHCHECK --interval=30s --timeout=10s --start-period=20s --retries=3 \
    CMD python -c "import radar, radar.config; radar.config.load_settings(); print('ok')"

CMD ["python", "-m", "radar.jobs.scheduler"]
