# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 VKU.VIC
# Postgres 16 with pgvector (vector search) and PostGIS (geospatial queries).
FROM pgvector/pgvector:pg16
ARG SOURCE_COMMIT=unknown
LABEL org.opencontainers.image.title="SynapseOne Postgres" \
      org.opencontainers.image.source="https://github.com/vku-open-source-2026/SynapseOne" \
      org.opencontainers.image.revision="${SOURCE_COMMIT}" \
      org.opencontainers.image.licenses="Apache-2.0"
RUN apt-get update \
 && apt-get install -y --no-install-recommends postgresql-16-postgis-3 \
 && mkdir -p /usr/share/src/postgis /usr/share/licenses/postgis \
 && for file in /etc/apt/sources.list /etc/apt/sources.list.d/*.list; do \
      [ ! -f "$file" ] || sed -n 's/^deb /deb-src /p' "$file" >> /tmp/postgis-src.list; \
    done \
 && if [ -s /tmp/postgis-src.list ]; then mv /tmp/postgis-src.list /etc/apt/sources.list.d/postgis-src.list; fi \
 && for file in /etc/apt/sources.list.d/*.sources; do \
      [ ! -f "$file" ] || sed -i 's/^Types: deb$/Types: deb deb-src/' "$file"; \
    done \
 && apt-get update \
 && cd /usr/share/src/postgis \
 && apt-get source --download-only "$(dpkg-query -W -f='${source:Package}=${source:Version}' postgresql-16-postgis-3)" \
 && test -s "$(ls *.dsc)" \
 && cp -L /usr/share/doc/postgresql-16-postgis-3/copyright /usr/share/common-licenses/GPL-2 /usr/share/licenses/postgis/ \
 && rm -rf /var/lib/apt/lists/*
COPY LICENSE NOTICE THIRD-PARTY.md /usr/share/licenses/synapseone/
COPY licenses /usr/share/licenses/synapseone/licenses
RUN set -eux; \
    test -s /usr/share/licenses/synapseone/LICENSE; \
    test -s /usr/share/licenses/synapseone/NOTICE; \
    test -s /usr/share/licenses/synapseone/THIRD-PARTY.md; \
    test -s /usr/share/licenses/synapseone/licenses/SOURCE-OFFER.md; \
    test -s /usr/share/licenses/synapseone/licenses/THIRD-PARTY-NOTICES.txt; \
    test -s /usr/share/licenses/synapseone/licenses/THIRD-PARTY-NOTICES.generated.txt; \
    test -s /usr/share/licenses/synapseone/licenses/sbom/synapseone.cdx.json; \
    sed -i "s/SOURCE_COMMIT/${SOURCE_COMMIT}/g" /usr/share/licenses/synapseone/licenses/SOURCE-OFFER.md; \
    cp /usr/share/licenses/synapseone/licenses/SOURCE-OFFER.md /usr/share/licenses/synapseone/SOURCE-OFFER.txt
