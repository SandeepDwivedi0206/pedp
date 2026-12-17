#!/usr/bin/env node
/**
 * PEDP Datadog Dashboard Import Utility
 *
 * Imports monitoring/datadog/pedp-dashboard.json into a dedicated Datadog demo
 * environment via the Datadog Dashboards API using environment credentials.
 *
 * Usage:
 *   node monitoring/datadog/import-dashboard.js --dry-run
 *   DD_API_KEY=... DD_APP_KEY=... DD_SITE=datadoghq.com node monitoring/datadog/import-dashboard.js
 *
 * Never logs or persists API/Application keys.
 */

const fs = require('fs');
const path = require('path');

const DASHBOARD_PATH = path.resolve(__dirname, 'pedp-dashboard.json');

function loadAndValidateDashboard(filePath = DASHBOARD_PATH) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const dashboard = JSON.parse(raw);

  if (!dashboard.title || !Array.isArray(dashboard.widgets) || dashboard.widgets.length === 0) {
    throw new Error('Dashboard JSON must contain a non-empty title and widgets array.');
  }

  const totalChildWidgets = dashboard.widgets.reduce((sum, group) => {
    const inner = group.definition?.widgets;
    return sum + (Array.isArray(inner) ? inner.length : 1);
  }, 0);

  return {
    dashboard,
    groupCount: dashboard.widgets.length,
    widgetCount: totalChildWidgets,
    templateVarCount: Array.isArray(dashboard.template_variables)
      ? dashboard.template_variables.length
      : 0,
  };
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const { dashboard, groupCount, widgetCount, templateVarCount } = loadAndValidateDashboard();

  console.log(
    `[pedp-datadog] Loaded dashboard "${dashboard.title}" (${groupCount} groups, ${widgetCount} widgets, ${templateVarCount} template variables).`
  );

  if (dryRun) {
    console.log('[pedp-datadog] Dry-run validation passed. No API call performed.');
    return;
  }

  const apiKey = process.env.DD_API_KEY;
  const appKey = process.env.DD_APP_KEY;
  const site = process.env.DD_SITE || 'datadoghq.com';

  if (!apiKey || !appKey) {
    console.log(
      '[pedp-datadog] DD_API_KEY and/or DD_APP_KEY not configured. Running in local-fallback mode (skipping remote dashboard import).'
    );
    return;
  }

  const endpoint = `https://api.${site}/api/v1/dashboard`;
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'DD-API-KEY': apiKey,
      'DD-APPLICATION-KEY': appKey,
    },
    body: JSON.stringify(dashboard),
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Datadog API returned HTTP ${response.status}: ${errText.slice(0, 300)}`);
  }

  const created = await response.json();
  console.log(
    `[pedp-datadog] Dashboard imported successfully! ID=${created.id}, URL=https://app.${site}${created.url || ''}`
  );
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[pedp-datadog] Import failed:', err.message);
    process.exit(1);
  });
}

module.exports = { loadAndValidateDashboard };
