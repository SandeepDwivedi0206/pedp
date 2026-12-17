const { AppError } = require('../utils/errors');

const RUN_STATES = Object.freeze({
  QUEUED: 'QUEUED',
  STARTING: 'STARTING',
  RUNNING: 'RUNNING',
  STOPPING: 'STOPPING',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
});

const ACTIVE_STATES = new Set([
  RUN_STATES.QUEUED,
  RUN_STATES.STARTING,
  RUN_STATES.RUNNING,
  RUN_STATES.STOPPING,
]);

const TERMINAL_STATES = new Set([
  RUN_STATES.COMPLETED,
  RUN_STATES.FAILED,
  RUN_STATES.CANCELLED,
]);

const ALLOWED_TRANSITIONS = Object.freeze({
  [RUN_STATES.QUEUED]: new Set([
    RUN_STATES.STARTING,
    RUN_STATES.STOPPING,
    RUN_STATES.CANCELLED,
    RUN_STATES.FAILED,
  ]),
  [RUN_STATES.STARTING]: new Set([
    RUN_STATES.RUNNING,
    RUN_STATES.STOPPING,
    RUN_STATES.FAILED,
    RUN_STATES.CANCELLED,
  ]),
  [RUN_STATES.RUNNING]: new Set([
    RUN_STATES.STOPPING,
    RUN_STATES.COMPLETED,
    RUN_STATES.FAILED,
    RUN_STATES.CANCELLED,
  ]),
  [RUN_STATES.STOPPING]: new Set([
    RUN_STATES.CANCELLED,
    RUN_STATES.FAILED,
    RUN_STATES.COMPLETED,
  ]),
  [RUN_STATES.COMPLETED]: new Set(),
  [RUN_STATES.FAILED]: new Set(),
  [RUN_STATES.CANCELLED]: new Set(),
});

function normalizeRunState(status) {
  if (!status || typeof status !== 'string') return null;
  const upper = status.trim().toUpperCase();
  return RUN_STATES[upper] || null;
}

function isActiveState(status) {
  const normalized = normalizeRunState(status);
  return normalized !== null && ACTIVE_STATES.has(normalized);
}

function isTerminalState(status) {
  const normalized = normalizeRunState(status);
  return normalized !== null && TERMINAL_STATES.has(normalized);
}

function canTransition(fromState, toState) {
  const from = normalizeRunState(fromState);
  const to = normalizeRunState(toState);
  if (!from || !to) return false;
  return ALLOWED_TRANSITIONS[from].has(to);
}

function assertValidTransition(fromState, toState) {
  const from = normalizeRunState(fromState);
  const to = normalizeRunState(toState);
  if (!from || !to || !ALLOWED_TRANSITIONS[from].has(to)) {
    throw new AppError(
      `Invalid run state transition from '${fromState}' to '${toState}'`,
      409,
      'InvalidRunStateTransition'
    );
  }
}

function transitionRunState(runRecord, nextState, reason = null) {
  if (!runRecord || typeof runRecord !== 'object') {
    throw new AppError('Run record is required for state transition', 500, 'InternalError');
  }
  const from = normalizeRunState(runRecord.status) || runRecord.status;
  const to = normalizeRunState(nextState);
  assertValidTransition(from, to);

  runRecord.status = to;
  if (!Array.isArray(runRecord.stateHistory)) {
    runRecord.stateHistory = [];
  }
  runRecord.stateHistory.push({
    from,
    to,
    at: new Date().toISOString(),
    ...(reason ? { reason } : {}),
  });
  return runRecord.status;
}

module.exports = {
  RUN_STATES,
  ALLOWED_TRANSITIONS,
  normalizeRunState,
  isActiveState,
  isTerminalState,
  canTransition,
  assertValidTransition,
  transitionRunState,
};
