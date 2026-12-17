import React, { useEffect, useState } from 'react';
import { apiClient } from '../../api/client';
import WorkloadBasicSettings from './WorkloadBasicSettings';
import WorkloadStagesEditor from './WorkloadStagesEditor';
import JourneyBuilder from './JourneyBuilder';
import DatasetManager from './DatasetManager';
import WorkloadValidationPanel from './WorkloadValidationPanel';
import ExecutionPreview from './ExecutionPreview';

const DEFAULT_WORKLOAD = {
  name: 'Custom API Workload',
  pattern: 'load',
  loadModel: 'vu',
  virtualUsers: 5,
  targetRps: null,
  concurrencyLimit: null,
  durationSeconds: 30,
  rampUpSeconds: 5,
  warmUpSeconds: 0,
  coolDownSeconds: 0,
  thinkTimeMs: 300,
  pacingMs: 0,
  stages: [],
};

const DEFAULT_JOURNEY = {
  name: 'Primary API Journey',
  steps: [
    {
      stepKey: 'health',
      name: 'Health Check',
      executionOrder: 1,
      stepType: 'http_request',
      httpMethod: 'GET',
      requestPath: '/health',
      queryParams: {},
      headers: {},
      payloadTemplate: null,
      expectedStatusCodes: [200],
      timeoutMs: 15000,
      assertions: [],
      extractors: [],
    },
  ],
};

export default function WorkloadDesigner({
  apps = [],
  selectedAppId = 'sample-billing',
  onSelectAppId,
  adminToken,
  activeRun,
  onRunChanged,
}) {
  const currentApp = apps.find((a) => a.id === selectedAppId) || apps[0];
  const environments = currentApp?.environments || [];

  const [selectedEnvId, setSelectedEnvId] = useState(`${selectedAppId}-default`);
  const [workload, setWorkload] = useState(DEFAULT_WORKLOAD);
  const [journey, setJourney] = useState(DEFAULT_JOURNEY);
  const [savedJourneys, setSavedJourneys] = useState([]);
  const [datasets, setDatasets] = useState([]);
  const [selectedDatasetId, setSelectedDatasetId] = useState(null);
  const [validationResult, setValidationResult] = useState(null);
  const [previewData, setPreviewData] = useState(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState(null);

  useEffect(() => {
    const defaultEnv = environments.find((e) => e.isDefault) || environments[0];
    setSelectedEnvId(defaultEnv?.id || `${selectedAppId}-default`);
  }, [selectedAppId, environments.length]);

  useEffect(() => {
    let active = true;
    Promise.all([
      apiClient.getJourneys({ applicationId: selectedAppId }).catch(() => ({ data: [] })),
      apiClient.getDatasets({ applicationId: selectedAppId }).catch(() => ({ data: [] })),
    ]).then(([jRes, dRes]) => {
      if (!active) return;
      setSavedJourneys(jRes.data || []);
      setDatasets(dRes.data || []);
    });
    return () => {
      active = false;
    };
  }, [selectedAppId]);

  const buildWorkloadPayload = () => {
    const hasStages = Array.isArray(workload.stages) && workload.stages.length > 0;
    return {
      name: workload.name,
      applicationId: selectedAppId,
      environmentId: selectedEnvId,
      pattern: workload.pattern,
      loadModel: workload.loadModel,
      ...(hasStages
        ? { stages: workload.stages }
        : {
            ...(workload.loadModel === 'vu' ? { virtualUsers: workload.virtualUsers } : { targetRps: workload.targetRps }),
            durationSeconds: workload.durationSeconds,
            rampUpSeconds: workload.rampUpSeconds,
          }),
      ...(workload.concurrencyLimit ? { concurrencyLimit: workload.concurrencyLimit } : {}),
      warmUpSeconds: workload.warmUpSeconds,
      coolDownSeconds: workload.coolDownSeconds,
      thinkTimeMs: workload.thinkTimeMs,
      pacingMs: workload.pacingMs,
    };
  };

  const handleValidateAndPreview = async () => {
    setBusy(true);
    setFeedback(null);
    setValidationResult(null);
    setPreviewData(null);
    try {
      const res = await apiClient.previewExecution({
        applicationId: selectedAppId,
        environmentId: selectedEnvId,
        workload: buildWorkloadPayload(),
        journey: {
          name: journey.name,
          applicationId: selectedAppId,
          environmentId: selectedEnvId,
          steps: journey.steps,
        },
        datasetId: selectedDatasetId || undefined,
      });
      setValidationResult({
        valid: res.valid,
        errors: res.errors || [],
        warnings: res.warnings || [],
        effectivePolicy: res.preview?.effectivePolicy,
      });
      setPreviewData(res);
    } catch (err) {
      setValidationResult({
        valid: false,
        errors: err.details && Array.isArray(err.details) ? err.details : [err.message],
        warnings: [],
      });
    } finally {
      setBusy(false);
    }
  };

  const handleSubmitCompiledRun = async () => {
    if (!adminToken) {
      setFeedback({ type: 'error', text: 'Unlock admin controls in the navbar before submitting an execution.' });
      return;
    }
    setBusy(true);
    setFeedback(null);
    try {
      // 1. Persist immutable workload version
      const wlRes = await apiClient.createWorkload(buildWorkloadPayload(), adminToken);
      const savedWl = wlRes.data;

      // 2. Persist immutable journey version
      const jRes = await apiClient.createJourney(
        {
          name: journey.name,
          applicationId: selectedAppId,
          environmentId: selectedEnvId,
          steps: journey.steps,
        },
        adminToken
      );
      const savedJourney = jRes.data;

      // 3. Submit to single authoritative testExecutionService durable queue
      const runRes = await apiClient.startRun(
        {
          appId: selectedAppId,
          environmentId: selectedEnvId,
          workloadId: savedWl.workloadId,
          workloadVersion: savedWl.versionNumber,
          journeyId: savedJourney.journeyKey,
          journeyVersion: savedJourney.versionNumber,
          ...(selectedDatasetId ? { datasetId: selectedDatasetId } : {}),
        },
        adminToken
      );

      setFeedback({
        type: 'ok',
        text: `Queued compiled JMeter execution ${runRes.data.runId} (workload ${savedWl.workloadId} v${savedWl.versionNumber}, journey ${savedJourney.journeyKey} v${savedJourney.versionNumber})`,
      });
      onRunChanged?.(runRes.data.runId);
    } catch (err) {
      setFeedback({ type: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  const handleSelectSavedJourney = (journeyKey) => {
    const found = savedJourneys.find((j) => j.journeyKey === journeyKey);
    if (found) {
      setJourney({
        name: found.name,
        steps: found.steps || [],
      });
    }
  };

  return (
    <div>
      {feedback && (
        <div
          className={feedback.type === 'error' ? 'banner-error' : 'pill pill-ok'}
          style={{ marginBottom: '12px', display: 'block', padding: '10px 14px', borderRadius: '8px' }}
        >
          {feedback.text}
        </div>
      )}

      <WorkloadBasicSettings
        apps={apps}
        selectedAppId={selectedAppId}
        onSelectAppId={onSelectAppId}
        environments={environments}
        selectedEnvironmentId={selectedEnvId}
        onSelectEnvironmentId={setSelectedEnvId}
        workload={workload}
        onChange={setWorkload}
        hasStages={workload.stages.length > 0}
      />

      <WorkloadStagesEditor
        loadModel={workload.loadModel}
        stages={workload.stages}
        onChange={(stages) => setWorkload({ ...workload, stages })}
      />

      <JourneyBuilder
        journey={journey}
        onChange={setJourney}
        savedJourneys={savedJourneys}
        onSelectSavedJourney={handleSelectSavedJourney}
      />

      <DatasetManager
        applicationId={selectedAppId}
        environmentId={selectedEnvId}
        datasets={datasets}
        selectedDatasetId={selectedDatasetId}
        onSelectDatasetId={setSelectedDatasetId}
        adminToken={adminToken}
        onDatasetUploaded={(ds) => {
          setDatasets((prev) => [ds, ...prev]);
          setSelectedDatasetId(ds.datasetKey);
        }}
      />

      <WorkloadValidationPanel validationResult={validationResult} />
      <ExecutionPreview previewData={previewData} />

      <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', marginTop: '10px' }}>
        <button
          type="button"
          className="btn btn-secondary"
          disabled={busy}
          onClick={handleValidateAndPreview}
        >
          {busy ? 'Validating...' : 'Validate & Preview Execution'}
        </button>

        <button
          type="button"
          className="btn btn-primary"
          disabled={busy || !adminToken || Boolean(activeRun)}
          onClick={handleSubmitCompiledRun}
        >
          {busy ? 'Compiling & Submitting...' : 'Save Versions & Submit to Durable Queue'}
        </button>
      </div>
    </div>
  );
}
