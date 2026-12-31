// An explicit, free loopback provider for synthetic scenarios only.
const endpoint = 'http://127.0.0.1:18082/v1/chat/completions'
export const fixturePolicy = {
  MANUAL_MODEL_TIMEOUT: '40000',
  MANUAL_MODEL_GRANTS: ['personal', 'projects'].map(scope =>
    [endpoint, 'test-model', scope, 'question,manual,code,log', 0].join('|')).join(';'),
}
