/**
 * PEDP Workload Engineering Domain Types & Canonical Enums (P4.1)
 *
 * Engine-independent constants defining workload patterns, load models,
 * stage execution modes, journey step types, and execution contracts.
 */

const EXECUTION_CONTRACT_SCHEMA_VERSION = '1.0.0';

const WORKLOAD_PATTERNS = Object.freeze({
  SMOKE: 'smoke',
  LOAD: 'load',
  STRESS: 'stress',
  SPIKE: 'spike',
  ENDURANCE: 'endurance',
  CUSTOM: 'custom',
});

const VALID_WORKLOAD_PATTERNS = new Set(Object.values(WORKLOAD_PATTERNS));

/**
 * Explicit separation of load generation models:
 * - 'vu'  (closed model): Virtual-user driven (concurrency target + think time / pacing).
 * - 'rps' (open model):   Arrival-rate driven (requests/sec target + optional max concurrency ceiling).
 * Mixing both targets at the same scope is rejected deterministically.
 */
const LOAD_MODELS = Object.freeze({
  VU_DRIVEN: 'vu',
  RPS_DRIVEN: 'rps',
});

const VALID_LOAD_MODELS = new Set(Object.values(LOAD_MODELS));

const STAGE_EXECUTION_MODES = Object.freeze({
  SEQUENTIAL: 'sequential',
});

const VALID_STAGE_EXECUTION_MODES = new Set(Object.values(STAGE_EXECUTION_MODES));

const EXECUTION_ENGINES = Object.freeze({
  JMETER: 'apache-jmeter-5.6.3',
});

// Only Apache JMeter 5.6.3 is executable in P4.1; future engines (e.g. k6) are contract-only.
const EXECUTABLE_ENGINES = new Set([EXECUTION_ENGINES.JMETER]);

const JOURNEY_STEP_TYPES = Object.freeze({
  HTTP_REQUEST: 'http_request',
  THINK_TIME: 'think_time',
  ASSERTION: 'assertion',
});

// Deliberately excludes shell/script/exec step types (Rule 12: never execute untrusted scripts).
const VALID_JOURNEY_STEP_TYPES = new Set(Object.values(JOURNEY_STEP_TYPES));

const ALLOWED_HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']);

const DATASET_FORMATS = new Set(['csv', 'json']);
const DATASET_SHARING_MODES = new Set(['shared', 'per_thread', 'unique_once']);

module.exports = {
  EXECUTION_CONTRACT_SCHEMA_VERSION,
  WORKLOAD_PATTERNS,
  VALID_WORKLOAD_PATTERNS,
  LOAD_MODELS,
  VALID_LOAD_MODELS,
  STAGE_EXECUTION_MODES,
  VALID_STAGE_EXECUTION_MODES,
  EXECUTION_ENGINES,
  EXECUTABLE_ENGINES,
  JOURNEY_STEP_TYPES,
  VALID_JOURNEY_STEP_TYPES,
  ALLOWED_HTTP_METHODS,
  DATASET_FORMATS,
  DATASET_SHARING_MODES,
};
