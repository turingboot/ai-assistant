FROM node:22-slim

# better-sqlite3 是原生模块,需要构建工具链
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts \
 && npm rebuild better-sqlite3

COPY src ./src
COPY scripts ./scripts
COPY tsconfig.json ./

# 种子数据库(含商品、FAQ、知识库，不含向量表)
# 同时记录版本指纹，启动时比对自动更新
COPY scripts/seed.sqlite /app/seed.sqlite
RUN sh -c 'md5sum /app/seed.sqlite | cut -d" " -f1 > /app/seed.version'

# 数据库落在挂载卷上,容器重建不丢数据
VOLUME ["/app/data"]
ENV DB_PATH=/app/data/app.sqlite
ENV PORT=3000
EXPOSE 3000

# 首次启动自动从 seed.sqlite 初始化
RUN chmod +x /app/scripts/startup.sh

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://localhost:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["/app/scripts/startup.sh"]
