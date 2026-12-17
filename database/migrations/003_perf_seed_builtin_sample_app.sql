-- =============================================================================
-- PEDP P3 Migration 003: Built-In Sample Billing Target & Default Environment
-- Idempotent seed so built-in runs, SLA profiles, and baselines satisfy all FK
-- constraints on fresh and upgraded installations.
-- =============================================================================

INSERT INTO perf_applications (
    id,
    name,
    description,
    built_in,
    is_active,
    created_at,
    updated_at
)
VALUES (
    'sample-billing',
    'Sample Billing API (Built-In)',
    'PEDP built-in synthetic Billing REST API (10,000 claims & 5,000 payments)',
    TRUE,
    TRUE,
    '2026-01-01T00:00:00.000Z',
    '2026-01-01T00:00:00.000Z'
)
ON CONFLICT (id) DO NOTHING;

INSERT INTO perf_environments (
    id,
    application_id,
    name,
    base_url,
    health_path,
    endpoints_json,
    non_sensitive_headers_json,
    is_active,
    is_default,
    created_at,
    updated_at
)
VALUES (
    'sample-billing-default',
    'sample-billing',
    'default',
    'http://127.0.0.1:3001',
    '/health',
    '[
      {"label":"GET /api/claims (Paginated)","method":"GET","path":"/api/claims?page=1&limit=20","weight":40},
      {"label":"POST /api/claims","method":"POST","path":"/api/claims","weight":15},
      {"label":"GET /api/payments (Paginated)","method":"GET","path":"/api/payments?page=1&limit=20","weight":20},
      {"label":"POST /api/payments","method":"POST","path":"/api/payments","weight":10},
      {"label":"GET /api/reports/financial","method":"GET","path":"/api/reports/financial","weight":15}
    ]'::jsonb,
    '{}'::jsonb,
    TRUE,
    TRUE,
    '2026-01-01T00:00:00.000Z',
    '2026-01-01T00:00:00.000Z'
)
ON CONFLICT (id) DO NOTHING;
