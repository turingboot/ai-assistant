FROM node:22-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

COPY src ./src
COPY db ./db
COPY scripts ./scripts
COPY tsconfig.json ./
COPY tsconfig.admin.json ./
COPY vite.admin.config.ts ./

ENV PORT=3000
EXPOSE 3000

RUN npm run admin:build \
  && sed -i 's/\r$//' /app/scripts/startup.sh \
  && chmod +x /app/scripts/startup.sh

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://localhost:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["/app/scripts/startup.sh"]
