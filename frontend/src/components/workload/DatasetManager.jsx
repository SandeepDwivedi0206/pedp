import React, { useState } from 'react';
import { apiClient } from '../../api/client';

export default function DatasetManager({
  applicationId,
  environmentId,
  datasets = [],
  selectedDatasetId,
  onSelectDatasetId,
  adminToken,
  onDatasetUploaded,
}) {
  const [name, setName] = useState('');
  const [allocationMode, setAllocationMode] = useState('sequential');
  const [exhaustionPolicy, setExhaustionPolicy] = useState('stop_thread');
  const [csvContent, setCsvContent] = useState('');
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState(null);

  const handleFileChange = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!name) setName(file.name.replace(/\.csv$/i, ''));
    const reader = new FileReader();
    reader.onload = () => setCsvContent(String(reader.result || ''));
    reader.readAsText(file);
  };

  const handleUpload = async () => {
    setBusy(true);
    setStatusMsg(null);
    try {
      const res = await apiClient.uploadDataset(
        {
          name: name.trim(),
          applicationId,
          environmentId,
          format: 'csv',
          allocationMode,
          exhaustionPolicy,
          content: csvContent,
        },
        adminToken
      );
      setStatusMsg({
        type: 'ok',
        text: `Uploaded dataset '${res.data.name}' (${res.data.rowCount} rows, columns: ${res.data.columns.join(', ')})`,
      });
      setName('');
      setCsvContent('');
      onDatasetUploaded?.(res.data);
    } catch (err) {
      setStatusMsg({ type: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ marginBottom: '16px', paddingTop: '12px', borderTop: '1px solid #e5e7eb' }}>
      <h3 style={{ margin: '0 0 8px 0', fontSize: '0.98rem' }}>4. Test Dataset &amp; Parameterization (Optional CSV)</h3>

      <div className="form-grid" style={{ marginBottom: '10px' }}>
        <div className="field">
          <label htmlFor="ds-select">Attach Dataset to Execution</label>
          <select
            id="ds-select"
            value={selectedDatasetId || ''}
            onChange={(e) => onSelectDatasetId(e.target.value || null)}
          >
            <option value="">None (static or correlated values only)</option>
            {datasets.map((ds) => (
              <option key={ds.datasetKey} value={ds.datasetKey}>
                {ds.name} (v{ds.versionNumber} — {ds.rowCount} rows, {ds.allocationMode}/{ds.exhaustionPolicy})
              </option>
            ))}
          </select>
        </div>
      </div>

      {statusMsg && (
        <div
          className={statusMsg.type === 'error' ? 'banner-error' : 'pill pill-ok'}
          style={{ marginBottom: '10px', display: 'block', padding: '8px 12px', borderRadius: '6px' }}
        >
          {statusMsg.text}
        </div>
      )}

      <details style={{ background: '#f9fafb', border: '1px solid #e5e7eb', borderRadius: '8px', padding: '10px' }}>
        <summary style={{ cursor: 'pointer', fontWeight: 600, fontSize: '0.88rem' }}>
          Upload New CSV Dataset
        </summary>
        <div className="form-grid" style={{ marginTop: '10px' }}>
          <div className="field">
            <label>Dataset Name</label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g., Synthetic Claim IDs"
            />
          </div>
          <div className="field">
            <label>Row Allocation Mode</label>
            <select value={allocationMode} onChange={(e) => setAllocationMode(e.target.value)}>
              <option value="sequential">Sequential (shared order across VUs)</option>
              <option value="random">Random (shuffled per run)</option>
              <option value="per_vu">Per-VU (each VU iterates independently)</option>
            </select>
          </div>
          <div className="field">
            <label>Exhaustion Policy</label>
            <select value={exhaustionPolicy} onChange={(e) => setExhaustionPolicy(e.target.value)}>
              <option value="stop_thread">Stop Thread on EOF (no silent reuse)</option>
              <option value="stop_test">Stop Test on EOF</option>
              <option value="recycle">Recycle Rows on EOF (explicit opt-in)</option>
            </select>
          </div>
          <div className="field">
            <label>Choose CSV File</label>
            <input type="file" accept=".csv,text/csv" onChange={handleFileChange} />
          </div>
        </div>
        <div className="field" style={{ marginTop: '8px' }}>
          <label>Or Paste UTF-8 CSV Content (Header + Data Rows)</label>
          <textarea
            rows={4}
            value={csvContent}
            onChange={(e) => setCsvContent(e.target.value)}
            placeholder={'claimId,paymentAmount\nCLM-1001,250.00\nCLM-1002,410.50'}
            style={{ width: '100%', fontFamily: 'monospace', fontSize: '0.82rem' }}
          />
        </div>
        <button
          type="button"
          className="btn btn-secondary"
          disabled={busy || !adminToken || !name.trim() || !csvContent.trim()}
          onClick={handleUpload}
          style={{ marginTop: '8px' }}
        >
          {busy ? 'Validating & Uploading...' : 'Validate & Upload CSV Dataset'}
        </button>
      </details>
    </div>
  );
}
