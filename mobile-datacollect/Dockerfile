FROM python:3.12-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends libgomp1 \
    && rm -rf /var/lib/apt/lists/*
COPY server/requirements.txt /app/server/requirements.txt
RUN pip install --no-cache-dir --index-url https://download.pytorch.org/whl/cpu torch torchvision \
    && pip install --no-cache-dir -r server/requirements.txt
COPY server /app/server
RUN useradd --system --create-home collector \
    && install -d -o collector -g collector /app/data
USER collector
ENV COLLECTION_DB=/app/data/ratings.sqlite3 HF_HOME=/app/data/huggingface PYTHONUNBUFFERED=1
VOLUME /app/data
EXPOSE 8080
CMD ["gunicorn", "--workers", "1", "--threads", "4", "--timeout", "120", "--bind", "0.0.0.0:8080", "server.app:create_app()"]
