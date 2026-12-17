#!/usr/bin/env bash
# =============================================================================
# PEDP Apache JMeter Non-GUI Test Runner
#
# Usage:
#   run-test.sh <scenario> [extra -JKEY=VALUE args...]
#
# Allowed scenarios (strictly allowlisted):
#   smoke | load | stress | spike | endurance | billing-workflow
#
# Environment variables (all optional, sensible defaults per scenario):
#   TARGET_HOST, TARGET_PORT, TARGET_PROTOCOL, DATA_DIR, RESULTS_BASE_DIR
#   USERS, RAMP_UP, DURATION, THINK_TIME_MS
#   WEIGHT_CLAIM_READ, WEIGHT_CLAIM_WRITE, WEIGHT_PAYMENT_READ,
#   WEIGHT_PAYMENT_WRITE, WEIGHT_FINANCIAL_REPORT
#   STAGE1_USERS, STAGE2_USERS, STAGE3_USERS, STAGE4_USERS, STAGE_RAMP_UP
#   STAGE1_DURATION, STAGE2_DURATION, STAGE3_DURATION, STAGE4_DURATION
#   STAGE2_DELAY, STAGE3_DELAY, STAGE4_DELAY
#   BASE_USERS, BASE_RAMP_UP, SPIKE_USERS, SPIKE_RAMP_UP, SPIKE_DELAY, SPIKE_DURATION
#   MAX_ERROR_RATE_PCT, MAX_AVG_LATENCY_MS, SAFETY_MIN_SAMPLES
#   DD_API_KEY, DD_SITE, DD_ENV, DD_APP, DD_SEND_LOGS, DD_JMETER_ENABLED
# =============================================================================
set -euo pipefail

SCENARIO="${1:-smoke}"
if [[ $# -gt 0 ]]; then
  shift
fi

# Strict scenario allowlist (prevents path traversal or arbitrary execution)
case "${SCENARIO}" in
  smoke)
    PLAN_FILE="smoke-test.jmx"
    TEST_TYPE="smoke"
    ;;
  load)
    PLAN_FILE="load-test.jmx"
    TEST_TYPE="load"
    ;;
  stress)
    PLAN_FILE="stress-test.jmx"
    TEST_TYPE="stress"
    ;;
  spike)
    PLAN_FILE="spike-test.jmx"
    TEST_TYPE="spike"
    ;;
  endurance)
    PLAN_FILE="endurance-test.jmx"
    TEST_TYPE="endurance"
    ;;
  billing-workflow)
    PLAN_FILE="billing-workflow-test.jmx"
    TEST_TYPE="load"
    ;;
  *)
    echo "[pedp-jmeter] ERROR: Unknown scenario '${SCENARIO}'." >&2
    echo "Allowed scenarios: smoke, load, stress, spike, endurance, billing-workflow" >&2
    exit 2
    ;;
esac

JMETER_BASE="${JMETER_BASE:-/jmeter}"
TEST_PLANS_DIR="${TEST_PLANS_DIR:-${JMETER_BASE}/test-plans}"
DATA_DIR="${DATA_DIR:-${JMETER_BASE}/data}"
RESULTS_BASE_DIR="${RESULTS_BASE_DIR:-${JMETER_BASE}/results}"
SOURCE_JMX="${TEST_PLANS_DIR}/${PLAN_FILE}"

if [[ ! -f "${SOURCE_JMX}" ]]; then
  echo "[pedp-jmeter] ERROR: Test plan not found: ${SOURCE_JMX}" >&2
  exit 1
fi

# Generate unique run ID and dedicated output directory (or honor validated caller-supplied RUN_ID)
if [[ -n "${RUN_ID:-}" ]]; then
  if [[ ! "${RUN_ID}" =~ ^[a-zA-Z0-9_-]{3,80}$ ]]; then
    echo "[pedp-jmeter] ERROR: Invalid RUN_ID '${RUN_ID}'" >&2
    exit 2
  fi
else
  TIMESTAMP="$(date -u +%Y%m%d-%H%M%S)"
  RAND_SUFFIX="$(head -c 4 /dev/urandom | od -An -tx1 | tr -d ' \n' | cut -c1-6)"
  RUN_ID="${SCENARIO}-${TIMESTAMP}-${RAND_SUFFIX}"
fi
RUN_DIR="${RESULTS_BASE_DIR}/${RUN_ID}"
JTL_FILE="${RUN_DIR}/results.jtl"
HTML_DIR="${RUN_DIR}/html-report"
LOG_FILE="${RUN_DIR}/jmeter.log"
METADATA_FILE="${RUN_DIR}/run-metadata.json"

mkdir -p "${RUN_DIR}"

TARGET_PROTOCOL="${TARGET_PROTOCOL:-http}"
TARGET_HOST="${TARGET_HOST:-backend}"
TARGET_PORT="${TARGET_PORT:-3001}"
DD_ENV="${DD_ENV:-performance-demo}"
DD_APP="${DD_APP:-sample-billing}"
DD_SITE="${DD_SITE:-datadoghq.com}"
DD_JMETER_ENABLED="${DD_JMETER_ENABLED:-auto}"

# Prepare JMeter property arguments (only forward non-empty overrides)
JMETER_PROPS=(
  "-JTARGET_PROTOCOL=${TARGET_PROTOCOL}"
  "-JTARGET_HOST=${TARGET_HOST}"
  "-JTARGET_PORT=${TARGET_PORT}"
  "-JDATA_DIR=${DATA_DIR}"
  "-JTEST_TYPE=${TEST_TYPE}"
  "-JSCENARIO_NAME=${SCENARIO}"
  "-JTEST_RUN_ID=${RUN_ID}"
  "-JDD_ENV=${DD_ENV}"
  "-JDD_APP=${DD_APP}"
)

OPTIONAL_ENV_VARS=(
  USERS RAMP_UP DURATION THINK_TIME_MS
  HTTP_CONNECT_TIMEOUT_MS HTTP_RESPONSE_TIMEOUT_MS
  WEIGHT_CLAIM_READ WEIGHT_CLAIM_WRITE WEIGHT_PAYMENT_READ WEIGHT_PAYMENT_WRITE WEIGHT_FINANCIAL_REPORT WEIGHT_SMOKE_ALL
  STAGE1_USERS STAGE2_USERS STAGE3_USERS STAGE4_USERS STAGE_RAMP_UP
  STAGE1_DURATION STAGE2_DURATION STAGE3_DURATION STAGE4_DURATION
  STAGE2_DELAY STAGE3_DELAY STAGE4_DELAY
  BASE_USERS BASE_RAMP_UP SPIKE_USERS SPIKE_RAMP_UP SPIKE_DELAY SPIKE_DURATION
  POLLER_USERS POLLER_INTERVAL_MS
  MAX_ERROR_RATE_PCT MAX_AVG_LATENCY_MS SAFETY_MIN_SAMPLES
  DD_SEND_LOGS DD_STATS_MODE
)

for VAR_NAME in "${OPTIONAL_ENV_VARS[@]}"; do
  VAR_VAL="${!VAR_NAME:-}"
  if [[ -n "${VAR_VAL}" ]]; then
    JMETER_PROPS+=("-J${VAR_NAME}=${VAR_VAL}")
  fi
done

# Append any extra -JKEY=VALUE CLI overrides safely
for ARG in "$@"; do
  if [[ "${ARG}" == -J*=* ]]; then
    JMETER_PROPS+=("${ARG}")
  else
    echo "[pedp-jmeter] WARNING: Ignoring unsupported argument '${ARG}' (only -JKEY=VALUE allowed)" >&2
  fi
done

# Datadog Backend Listener graceful handling (never write API key to tracked files, logs, or CLI argv)
EFFECTIVE_JMX="${SOURCE_JMX}"
TEMP_JMX=""
TEMP_SECRET_PROPS=""
DD_MODE="local-fallback"

cleanup() {
  if [[ -n "${TEMP_JMX}" && -f "${TEMP_JMX}" ]]; then
    rm -f "${TEMP_JMX}"
  fi
  if [[ -n "${TEMP_SECRET_PROPS}" && -f "${TEMP_SECRET_PROPS}" ]]; then
    rm -f "${TEMP_SECRET_PROPS}"
  fi
}
trap cleanup EXIT

if [[ "${DD_JMETER_ENABLED}" != "false" && -n "${DD_API_KEY:-}" ]]; then
  DD_MODE="datadog-backend-listener"
  TEMP_JMX="$(mktemp /tmp/pedp-plan-XXXXXX.jmx)"
  TEMP_SECRET_PROPS="$(mktemp /tmp/pedp-dd-XXXXXX.properties)"
  chmod 600 "${TEMP_SECRET_PROPS}"
  printf 'DD_API_KEY=%s\n' "${DD_API_KEY}" > "${TEMP_SECRET_PROPS}"
  # Enable only the Datadog Backend Listener in the ephemeral execution copy
  sed 's/testname="Datadog Backend Listener" enabled="false"/testname="Datadog Backend Listener" enabled="true"/' \
    "${SOURCE_JMX}" > "${TEMP_JMX}"
  EFFECTIVE_JMX="${TEMP_JMX}"
  JMETER_PROPS+=(
    "-JDD_API_URL=https://api.${DD_SITE}/api/"
    "-JDD_LOG_INTAKE_URL=https://http-intake.logs.${DD_SITE}/v1/input/"
  )
fi

# Verify target health before starting load generation (fail fast if backend unreachable)
HEALTH_URL="${TARGET_PROTOCOL}://${TARGET_HOST}:${TARGET_PORT}/health"
echo "============================================================================="
echo "[pedp-jmeter] Starting Performance Test Execution"
echo "  Run ID       : ${RUN_ID}"
echo "  Scenario     : ${SCENARIO} (${PLAN_FILE})"
echo "  Test Type    : ${TEST_TYPE}"
echo "  Target       : ${TARGET_PROTOCOL}://${TARGET_HOST}:${TARGET_PORT}"
echo "  Datadog Mode : ${DD_MODE}"
echo "  Output Dir   : ${RUN_DIR}"
echo "============================================================================="

if ! curl -fsS --max-time 5 "${HEALTH_URL}" >/dev/null 2>&1; then
  echo "[pedp-jmeter] WARNING: Target health check failed at ${HEALTH_URL}. Proceeding anyway..." >&2
fi

STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
START_EPOCH="$(date -u +%s)"

set +e
EXTRA_PROP_FILES=()
if [[ "${DD_MODE}" == "datadog-backend-listener" ]]; then
  EXTRA_PROP_FILES+=("-q" "${TEMP_SECRET_PROPS}")
fi
if [[ -n "${CUSTOM_SECRET_PROPS_FILE:-}" && -f "${CUSTOM_SECRET_PROPS_FILE}" ]]; then
  EXTRA_PROP_FILES+=("-q" "${CUSTOM_SECRET_PROPS_FILE}")
fi

# Pass secrets via 0600 temporary properties files (-q) rather than CLI argv
jmeter -n \
  -t "${EFFECTIVE_JMX}" \
  -l "${JTL_FILE}" \
  -j "${LOG_FILE}" \
  -e -o "${HTML_DIR}" \
  "${EXTRA_PROP_FILES[@]}" \
  "${JMETER_PROPS[@]}"
JMETER_EXIT=$?
set -e

ENDED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
END_EPOCH="$(date -u +%s)"
ELAPSED_SEC=$((END_EPOCH - START_EPOCH))

# Parse JTL / statistics.json into run-metadata.json and display summary table
if command -v node >/dev/null 2>&1 && [[ -f "${JMETER_BASE}/scripts/validate-jtl.js" ]]; then
  node "${JMETER_BASE}/scripts/validate-jtl.js" \
    --run-id "${RUN_ID}" \
    --scenario "${SCENARIO}" \
    --test-type "${TEST_TYPE}" \
    --plan-file "${PLAN_FILE}" \
    --target "${TARGET_PROTOCOL}://${TARGET_HOST}:${TARGET_PORT}" \
    --datadog-mode "${DD_MODE}" \
    --started-at "${STARTED_AT}" \
    --ended-at "${ENDED_AT}" \
    --elapsed-sec "${ELAPSED_SEC}" \
    --exit-code "${JMETER_EXIT}" \
    --run-dir "${RUN_DIR}" \
    --metadata-out "${METADATA_FILE}"
fi

# Automatically generate executive HTML, JSON, and CSV performance reports (Module 8)
if command -v node >/dev/null 2>&1 && [[ -f "${JMETER_BASE}/analysis/reportGenerator.js" ]] && [[ -f "${METADATA_FILE}" ]]; then
  node "${JMETER_BASE}/analysis/reportGenerator.js" \
    --run-dir "${RUN_DIR}" \
    --out "${JMETER_BASE}/reports/${RUN_ID}" || true
fi

echo "============================================================================="
echo "[pedp-jmeter] Execution Finished (exit=${JMETER_EXIT}, elapsed=${ELAPSED_SEC}s)"
echo "  JTL Results  : ${JTL_FILE}"
echo "  HTML Report  : ${HTML_DIR}/index.html"
echo "  Metadata JSON: ${METADATA_FILE}"
echo "  JMeter Log   : ${LOG_FILE}"
echo "============================================================================="

exit "${JMETER_EXIT}"
