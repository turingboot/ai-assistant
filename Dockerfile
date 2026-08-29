FROM node:22-slim

WORKDIR /app

# Price PDFs and scanned knowledge PDFs are parsed by local Python workers.
# Keep their virtualenv in the image so Docker deployments do not depend on
# a host-only .venv directory.
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 python3-pip python3-venv libgl1 libglib2.0-0 \
  && rm -rf /var/lib/apt/lists/*

# 依赖先装，便于复用 Docker 层缓存
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts && npm cache clean --force

# Python/OCR 依赖单独成层。只有 requirements 变化时才重新创建虚拟环境，
# 日常修改 TypeScript、迁移或 Admin UI 都直接复用这个耗时层。
COPY scripts/requirements-price-pdf.txt scripts/requirements-knowledge-ocr.txt ./scripts/
RUN python3 -m venv /app/.venv \
  && /app/.venv/bin/pip install --no-cache-dir -r scripts/requirements-price-pdf.txt -r scripts/requirements-knowledge-ocr.txt

# 应用代码 + 库迁移 + seed + 启动脚本 + admin UI 构建配置
COPY src ./src
COPY db ./db
COPY scripts ./scripts
COPY tsconfig.json ./
COPY tsconfig.admin.json ./
COPY vite.admin.config.ts ./

RUN mkdir -p /app/data \
  && npm run admin:build \
  && sed -i 's/\r$//' /app/scripts/startup.sh \
  && chmod +x /app/scripts/startup.sh /app/scripts/deploy-local.sh

ENV NODE_ENV=production
ENV PORT=3000
EXPOSE 3000

# start_period 放宽：首次可能导入较大 seed
HEALTHCHECK --interval=10s --timeout=5s --start-period=300s --retries=30 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["/app/scripts/startup.sh"]
