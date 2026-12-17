# =============================================================================
# Performance Engineering Demo Platform (PEDP) - Apache JMeter Load Generator
# Isolated container for non-GUI JMeter execution, HTML Dashboard generation,
# and optional official Datadog Backend Listener reporting.
# =============================================================================
FROM node:20-alpine

ARG JMETER_VERSION=5.6.3
ARG DD_JMETER_PLUGIN_VERSION=1.0.0

ENV JMETER_HOME=/opt/apache-jmeter-${JMETER_VERSION}
ENV PATH="${JMETER_HOME}/bin:${PATH}"
ENV JVM_ARGS="-Xms256m -Xmx1024m -XX:+UseG1GC -Djava.awt.headless=true"

RUN apk add --no-cache \
    bash \
    ca-certificates \
    coreutils \
    curl \
    jq \
    openjdk17-jre \
    tzdata \
  && mkdir -p /opt /jmeter/test-plans /jmeter/data /jmeter/results /jmeter/scripts \
  && curl -fsSL "https://archive.apache.org/dist/jmeter/binaries/apache-jmeter-${JMETER_VERSION}.tgz" \
       -o /tmp/jmeter.tgz \
  && tar -xzf /tmp/jmeter.tgz -C /opt \
  && rm -f /tmp/jmeter.tgz \
  && curl -fsSL "https://github.com/DataDog/jmeter-datadog-backend-listener/releases/download/${DD_JMETER_PLUGIN_VERSION}/jmeter-datadog-backend-listener-${DD_JMETER_PLUGIN_VERSION}.jar" \
       -o "${JMETER_HOME}/lib/ext/jmeter-datadog-backend-listener-${DD_JMETER_PLUGIN_VERSION}.jar" \
  && rm -rf "${JMETER_HOME}/docs" "${JMETER_HOME}/printable_docs"

COPY user.properties ${JMETER_HOME}/bin/user.properties

# CRLF-safe entrypoint wrapper so Windows bind-mounted scripts work regardless of git autocrlf
RUN printf '#!/bin/sh\nset -e\ntr -d "\\r" < /jmeter/scripts/run-test.sh > /tmp/run-test.sh\nchmod +x /tmp/run-test.sh\nexec /bin/bash /tmp/run-test.sh "$@"\n' > /usr/local/bin/pedp-jmeter-entrypoint \
  && chmod +x /usr/local/bin/pedp-jmeter-entrypoint

WORKDIR /jmeter

# Verify Java, JMeter, Node, and Datadog plugin installation at build time
RUN java -version \
  && jmeter --version \
  && node -v \
  && ls -lh "${JMETER_HOME}/lib/ext/jmeter-datadog-backend-listener-${DD_JMETER_PLUGIN_VERSION}.jar"

# Drop root privileges — reuse non-root `node` (UID 1000) matching backend container
RUN chown -R node:node /jmeter "${JMETER_HOME}"

USER node

ENTRYPOINT ["/usr/local/bin/pedp-jmeter-entrypoint"]
CMD ["smoke"]
