/**
 * PEDP JMeter Dataset Compiler (P4.2)
 *
 * Translates validated CSV dataset metadata + controlled storage files into
 * JMeter `CSVDataSet` elements with deterministic allocation and exhaustion behavior:
 *   - sequential -> shareMode.all (ordered rows shared across VUs)
 *   - per_vu     -> shareMode.thread (each VU iterates independently)
 *   - random     -> shuffled run-scoped ephemeral copy inside runDir + shareMode.all
 *
 * Exhaustion policies:
 *   - stop_thread (default) -> recycle=false, stopThread=true (stops ONLY the exhausted VU thread)
 *   - stop_test             -> recycle=false, stopThread=false + pure-XML SwitchController/TestAction
 *                              EOF guard (ActionProcessor.action=0 STOP, target=2 TEST + thread stop) that
 *                              terminates ALL active VUs and ThreadGroups across the entire test cleanly
 *                              without sending any `<EOF>` sample and without JSR223/Groovy scripts.
 *   - recycle               -> recycle=true,  stopThread=false
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { escapeXml } = require('./jmeterCompilationValidator');

function createShuffledCsvCopy(sourcePath, runDir, datasetKey) {
  const raw = fs.readFileSync(sourcePath, 'utf8');
  const lines = raw.replace(/\r\n/g, '\n').split('\n').filter((l) => l.length > 0);
  if (lines.length <= 2) return sourcePath;

  const header = lines[0];
  const dataLines = lines.slice(1);
  // Cryptographically random Fisher-Yates shuffle for 'random' allocation mode
  for (let i = dataLines.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(0, i + 1);
    const tmp = dataLines[i];
    dataLines[i] = dataLines[j];
    dataLines[j] = tmp;
  }

  fs.mkdirSync(runDir, { recursive: true });
  const shuffledPath = path.join(runDir, `.pedp-dataset-shuffled-${datasetKey}.csv`);
  fs.writeFileSync(shuffledPath, `${header}\n${dataLines.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
  return shuffledPath;
}

function compileDatasetsToJmx(datasets = [], { runDir = null } = {}) {
  if (!Array.isArray(datasets) || datasets.length === 0) {
    return { xml: '', stopTestGuardsXml: '', tempFiles: [], requiresStopTestOnExhaustion: false };
  }

  const blocks = [];
  const guardBlocks = [];
  const tempFiles = [];
  let requiresStopTestOnExhaustion = false;

  for (const ds of datasets) {
    let effectivePath = ds.resolvedPath;
    if (ds.allocationMode === 'random' && runDir && fs.existsSync(ds.resolvedPath)) {
      effectivePath = createShuffledCsvCopy(ds.resolvedPath, runDir, ds.datasetKey);
      if (effectivePath !== ds.resolvedPath) {
        tempFiles.push(effectivePath);
      }
    }

    const shareMode =
      ds.allocationMode === 'per_vu' ? 'shareMode.thread' : 'shareMode.all';
    const isRecycle = ds.exhaustionPolicy === 'recycle';
    const isStopTest = ds.exhaustionPolicy === 'stop_test';
    // For stop_test, CSVDataSet must emit `<EOF>` (stopThread=false) so the SwitchController
    // EOF guard can execute TestAction(action=2 STOP_NOW, target=2 TEST) to stop ALL VUs
    // across the entire test rather than only the single thread that encountered EOF.
    const recycle = isRecycle;
    const stopThread = !isRecycle && !isStopTest;
    if (isStopTest) {
      requiresStopTestOnExhaustion = true;
    }

    const columns = Array.isArray(ds.columns) ? ds.columns : [];
    const variableNames = columns.join(',');
    const testName = escapeXml(`Dataset: ${ds.name || ds.datasetKey} (v${ds.versionNumber || 1})`);

    blocks.push(`
        <CSVDataSet guiclass="TestBeanGUI" testclass="CSVDataSet" testname="${testName}" enabled="true">
          <stringProp name="delimiter">,</stringProp>
          <stringProp name="fileEncoding">UTF-8</stringProp>
          <stringProp name="filename">${escapeXml(effectivePath)}</stringProp>
          <boolProp name="ignoreFirstLine">true</boolProp>
          <boolProp name="quotedData">true</boolProp>
          <boolProp name="recycle">${recycle ? 'true' : 'false'}</boolProp>
          <stringProp name="shareMode">${shareMode}</stringProp>
          <boolProp name="stopThread">${stopThread ? 'true' : 'false'}</boolProp>
          <stringProp name="variableNames">${escapeXml(variableNames)}</stringProp>
        </CSVDataSet>
        <hashTree/>`);

    if (isStopTest && columns.length > 0) {
      const sentinelCol = columns[0];
      const guardName = escapeXml(`Dataset EOF Stop-Test Guard: ${ds.name || ds.datasetKey}`);
      guardBlocks.push(`
        <SwitchController guiclass="SwitchControllerGui" testclass="SwitchController" testname="${guardName}" enabled="true">
          <stringProp name="SwitchController.value">pedp_eof_\${${sentinelCol}}</stringProp>
        </SwitchController>
        <hashTree>
          <TestAction guiclass="TestActionGui" testclass="TestAction" testname="default" enabled="true">
            <intProp name="ActionProcessor.action">1</intProp>
            <intProp name="ActionProcessor.target">0</intProp>
            <stringProp name="ActionProcessor.duration">0</stringProp>
          </TestAction>
          <hashTree/>
          <GenericController guiclass="LogicControllerGui" testclass="GenericController" testname="pedp_eof_&lt;EOF&gt;" enabled="true"/>
          <hashTree>
            <TestAction guiclass="TestActionGui" testclass="TestAction" testname="Stop Entire Test on Dataset EOF" enabled="true">
              <intProp name="ActionProcessor.action">0</intProp>
              <intProp name="ActionProcessor.target">2</intProp>
              <stringProp name="ActionProcessor.duration">0</stringProp>
            </TestAction>
            <hashTree/>
            <TestAction guiclass="TestActionGui" testclass="TestAction" testname="Stop Current Thread on Dataset EOF" enabled="true">
              <intProp name="ActionProcessor.action">0</intProp>
              <intProp name="ActionProcessor.target">0</intProp>
              <stringProp name="ActionProcessor.duration">0</stringProp>
            </TestAction>
            <hashTree/>
          </hashTree>
        </hashTree>`);
    }
  }

  return {
    xml: blocks.join('\n'),
    stopTestGuardsXml: guardBlocks.join('\n'),
    tempFiles,
    requiresStopTestOnExhaustion,
  };
}

module.exports = {
  compileDatasetsToJmx,
};
