/**
 * PEDP JMeter Stage Compiler (P4.2)
 *
 * Compiles VU-driven and RPS-driven workloads (single-phase or multi-stage sequential,
 * including optional warm-up and cool-down phases) into JMeter ThreadGroups with
 * deterministic start delays, ramp-up times, durations, think-time timers, and
 * ConstantThroughputTimer rate shaping for RPS workloads.
 *
 * Important Engineering Honesty:
 *   Configured target RPS is a scheduler ceiling (ConstantThroughputTimer).
 *   Achieved RPS is ALWAYS measured strictly from the real JMeter JTL output.
 */

const { escapeXml } = require('./jmeterCompilationValidator');

/**
 * Resolves a normalized workload into an ordered array of concrete execution phases.
 */
function buildExecutionTimeline(workload, executionLimits = {}) {
  const phases = [];
  let cursorSeconds = 0;

  const loadModel = workload.loadModel;
  const maxConcurrency = workload.concurrencyLimit || executionLimits.maxVus || 50;

  const rawStages = Array.isArray(workload.stages) && workload.stages.length > 0
    ? [...workload.stages].sort((a, b) => Number(a.executionOrder) - Number(b.executionOrder))
    : [
        {
          stageId: 'main',
          name: `${workload.name} (Main)`,
          executionOrder: 1,
          durationSeconds: Number(workload.durationSeconds),
          rampUpSeconds: Number(workload.rampUpSeconds || 0),
          targetVus: loadModel === 'vu' ? Number(workload.virtualUsers) : null,
          targetRps: loadModel === 'rps' ? Number(workload.targetRps) : null,
          pacingMs: workload.pacingMs > 0 ? Number(workload.pacingMs) : null,
          thinkTimeMs: workload.thinkTimeMs > 0 ? Number(workload.thinkTimeMs) : null,
        },
      ];

  // Optional warm-up phase (runs at 25% of initial stage target before main stages)
  if (Number(workload.warmUpSeconds || 0) > 0) {
    const first = rawStages[0];
    const warmDur = Number(workload.warmUpSeconds);
    phases.push({
      phaseId: 'warmup',
      name: 'Warm-up Phase',
      delaySeconds: cursorSeconds,
      durationSeconds: warmDur,
      rampUpSeconds: Math.min(warmDur, Math.max(1, Math.floor(warmDur / 2))),
      loadModel,
      numThreads:
        loadModel === 'vu'
          ? Math.max(1, Math.ceil((first.targetVus || 1) * 0.25))
          : Math.max(1, Math.min(maxConcurrency, Math.ceil((first.targetRps || 1) * 0.5))),
      targetRps: loadModel === 'rps' ? Math.max(0.5, Number((first.targetRps * 0.25).toFixed(2))) : null,
      thinkTimeMs: Number(workload.thinkTimeMs || 0),
      pacingMs: Number(workload.pacingMs || 0),
    });
    cursorSeconds += warmDur;
  }

  // Sequential main stages
  for (const st of rawStages) {
    const dur = Number(st.durationSeconds);
    const ramp = Number(st.rampUpSeconds || 0);
    const stageThink = st.thinkTimeMs !== null && st.thinkTimeMs !== undefined
      ? Number(st.thinkTimeMs)
      : Number(workload.thinkTimeMs || 0);
    const stagePacing = st.pacingMs !== null && st.pacingMs !== undefined
      ? Number(st.pacingMs)
      : Number(workload.pacingMs || 0);

    let numThreads;
    if (loadModel === 'vu') {
      numThreads = Math.max(1, Number(st.targetVus));
    } else {
      // Open-loop RPS model: provision bounded worker pool up to concurrencyLimit
      const suggestedThreads = Math.max(2, Math.ceil(Number(st.targetRps) * 1.5));
      numThreads = Math.max(1, Math.min(maxConcurrency, suggestedThreads));
    }

    phases.push({
      phaseId: st.stageId,
      name: st.name || `Stage ${st.executionOrder}`,
      delaySeconds: cursorSeconds,
      durationSeconds: dur,
      rampUpSeconds: Math.min(ramp, dur),
      loadModel,
      numThreads,
      targetRps: loadModel === 'rps' ? Number(st.targetRps) : null,
      thinkTimeMs: stageThink,
      pacingMs: stagePacing,
    });
    cursorSeconds += dur;
  }

  // Optional cool-down phase (runs at 25% of final stage target after main stages)
  if (Number(workload.coolDownSeconds || 0) > 0) {
    const last = rawStages[rawStages.length - 1];
    const coolDur = Number(workload.coolDownSeconds);
    phases.push({
      phaseId: 'cooldown',
      name: 'Cool-down Phase',
      delaySeconds: cursorSeconds,
      durationSeconds: coolDur,
      rampUpSeconds: 0,
      loadModel,
      numThreads:
        loadModel === 'vu'
          ? Math.max(1, Math.ceil((last.targetVus || 1) * 0.25))
          : Math.max(1, Math.min(maxConcurrency, Math.ceil((last.targetRps || 1) * 0.5))),
      targetRps: loadModel === 'rps' ? Math.max(0.5, Number((last.targetRps * 0.25).toFixed(2))) : null,
      thinkTimeMs: Number(workload.thinkTimeMs || 0),
      pacingMs: Number(workload.pacingMs || 0),
    });
    cursorSeconds += coolDur;
  }

  return { phases, totalDurationSeconds: cursorSeconds };
}

function compileStagesToThreadGroupsXml({
  workload,
  executionLimits = {},
  journeysXml,
  datasetsXml = '',
  stopTestGuardsXml = '',
  onSampleError = 'startnextloop',
}) {
  const { phases, totalDurationSeconds } = buildExecutionTimeline(workload, executionLimits);

  const threadGroupBlocks = phases.map((phase) => {
    const timerBlocks = [];

    if (phase.loadModel === 'rps' && phase.targetRps > 0) {
      // ConstantThroughputTimer takes samples per MINUTE; calcMode=2 shapes all active threads in current ThreadGroup
      const samplesPerMinute = Number((phase.targetRps * 60).toFixed(2));
      timerBlocks.push(`
        <ConstantThroughputTimer guiclass="TestBeanGUI" testclass="ConstantThroughputTimer" testname="${escapeXml(`Target RPS Shaper (${phase.targetRps} req/s)`)}" enabled="true">
          <intProp name="calcMode">2</intProp>
          <doubleProp>
            <name>throughput</name>
            <value>${samplesPerMinute}</value>
            <savedValue>0.0</savedValue>
          </doubleProp>
        </ConstantThroughputTimer>
        <hashTree/>`);
    } else if (phase.pacingMs > 0) {
      const pacingSpm = Number((60000 / phase.pacingMs).toFixed(2));
      timerBlocks.push(`
        <ConstantThroughputTimer guiclass="TestBeanGUI" testclass="ConstantThroughputTimer" testname="${escapeXml(`Pacing (${phase.pacingMs}ms)`)}" enabled="true">
          <intProp name="calcMode">0</intProp>
          <doubleProp>
            <name>throughput</name>
            <value>${pacingSpm}</value>
            <savedValue>0.0</savedValue>
          </doubleProp>
        </ConstantThroughputTimer>
        <hashTree/>`);
    }

    if (phase.thinkTimeMs > 0) {
      timerBlocks.push(`
        <ConstantTimer guiclass="ConstantTimerGui" testclass="ConstantTimer" testname="${escapeXml(`Think Time (${phase.thinkTimeMs}ms)`)}" enabled="true">
          <stringProp name="ConstantTimer.delay">${phase.thinkTimeMs}</stringProp>
        </ConstantTimer>
        <hashTree/>`);
    }

    const tgTitle =
      phase.loadModel === 'rps'
        ? `Stage: ${phase.name} (${phase.targetRps} target RPS, ${phase.numThreads} max VUs, ${phase.durationSeconds}s)`
        : `Stage: ${phase.name} (${phase.numThreads} VUs, ${phase.durationSeconds}s)`;

    return `
      <ThreadGroup guiclass="ThreadGroupGui" testclass="ThreadGroup" testname="${escapeXml(tgTitle)}" enabled="true">
        <stringProp name="ThreadGroup.on_sample_error">${escapeXml(onSampleError)}</stringProp>
        <elementProp name="ThreadGroup.main_controller" elementType="LoopController" guiclass="LoopControlPanel" testclass="LoopController" testname="Loop Controller" enabled="true">
          <boolProp name="LoopController.continue_forever">false</boolProp>
          <intProp name="LoopController.loops">-1</intProp>
        </elementProp>
        <stringProp name="ThreadGroup.num_threads">${phase.numThreads}</stringProp>
        <stringProp name="ThreadGroup.ramp_time">${phase.rampUpSeconds}</stringProp>
        <boolProp name="ThreadGroup.scheduler">true</boolProp>
        <stringProp name="ThreadGroup.duration">${phase.durationSeconds}</stringProp>
        <stringProp name="ThreadGroup.delay">${phase.delaySeconds}</stringProp>
        <boolProp name="ThreadGroup.same_user_on_next_iteration">true</boolProp>
      </ThreadGroup>
      <hashTree>${datasetsXml}${stopTestGuardsXml}
        <GenericController guiclass="LogicControllerGui" testclass="GenericController" testname="Stage Execution Scope" enabled="true"/>
        <hashTree>${timerBlocks.join('\n')}${journeysXml}
        </hashTree>
      </hashTree>`;
  });

  return {
    xml: threadGroupBlocks.join('\n'),
    phases,
    totalDurationSeconds,
  };
}

module.exports = {
  buildExecutionTimeline,
  compileStagesToThreadGroupsXml,
};
