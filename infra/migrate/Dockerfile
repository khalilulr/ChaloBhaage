FROM node:20-alpine

ARG PRISMA_ENGINES_MIRROR

WORKDIR /migrate

RUN apk add --no-cache openssl libc6-compat && \
    npm install --no-save prisma@5.22.0

COPY identity-service/prisma ./identity-service/prisma
COPY activity-service/prisma ./activity-service/prisma
COPY verification-service/prisma ./verification-service/prisma
COPY wallet-service/prisma ./wallet-service/prisma
COPY progression-service/prisma ./progression-service/prisma
COPY room-service/prisma ./room-service/prisma
COPY share-service/prisma ./share-service/prisma
COPY subscription-service/prisma ./subscription-service/prisma
COPY config-service/prisma ./config-service/prisma
COPY notification-service/prisma ./notification-service/prisma
COPY admin-service/prisma ./admin-service/prisma
COPY infra/migrate/run-migrations.sh ./run-migrations.sh

RUN NODE_OPTIONS="--dns-result-order=ipv4first" ./node_modules/.bin/prisma generate --schema=./identity-service/prisma/schema.prisma && \
    sed -i 's/\r$//' ./run-migrations.sh && chmod +x ./run-migrations.sh

CMD ["./run-migrations.sh"]
