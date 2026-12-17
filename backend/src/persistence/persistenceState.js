const os = require('os');
const crypto = require('crypto');

let dbPersistenceEnabled = false;
let workerId = `${os.hostname()}-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;

function isDbPersistenceEnabled() {
  return dbPersistenceEnabled;
}

function setDbPersistenceEnabled(enabled) {
  dbPersistenceEnabled = Boolean(enabled);
}

function getWorkerId() {
  return workerId;
}

function setWorkerId(customId) {
  if (customId && typeof customId === 'string') {
    workerId = customId.slice(0, 128);
  }
}

module.exports = {
  isDbPersistenceEnabled,
  setDbPersistenceEnabled,
  getWorkerId,
  setWorkerId,
};
