import { test } from 'node:test';
import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import {
  normalizeResponseToText,
  extractJsonArtifact,
  validateAnalysis,
  claudeAgentOptions,
  claudeArgs,
  resolveClaudeBin,
  resolveModel,
  resolveTimeoutMs,
  parseCliResult,
  headMismatch,
  runClaude,
} from '../analyze.mjs';

// fakeSpawn returns a spawn stand-in that records its call and lets the test
// drive the child's output and exit.
function fakeSpawn(script) {
  const calls = [];
  const spawnFn = (bin, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = new EventEmitter();
    child.stdin.end = input => {
      calls.push({ bin, args, opts, input });
      setImmediate(() => script(child));
    };
    child.kill = () => setImmediate(() => child.emit('close', null));
    return child;
  };
  return { spawnFn, calls };
}

const RUN_OPTIONS = { bin: 'claude', model: 'claude-opus-5-5', sourceDir: '/src', timeoutMs: 5000 };

test('validateAnalysis accepts a finding and rejects a bad verdict', () => {
  const analysis = validateAnalysis({
    verdict: 'warning',
    headline: 'CPU is creeping',
    confidence: 'medium',
    findings: [{
      id: 'F1',
      class: 'improvement',
      severity: 'medium',
      title: 'Hot path',
      location: { file: 'a.go', line: 10, function: 'pkg.F' },
      fix_prompt: 'Speed up pkg.F',
    }],
  });
  assert.strictEqual(analysis.findings[0].id, 'F1');
  assert.throws(() => validateAnalysis({ verdict: 'maybe' }), /verdict/);
  assert.throws(() => validateAnalysis({
    verdict: 'warning',
    findings: [{
      id: 'F2',
      class: 'expected',
      severity: 'low',
      title: 'Parser',
      location: { file: 'parse.go', line: 3 },
      fix_prompt: 'Rewrite the parser',
    }],
  }), /must not include a fix prompt/);
});

test('claudeAgentOptions requires the source directory', () => {
  assert.strictEqual(claudeAgentOptions({}), null);
  assert.strictEqual(claudeAgentOptions({ PERF_SOURCE_DIR: '  ' }), null);
  const options = claudeAgentOptions({
    PERF_SOURCE_DIR: '/work/repo',
    CLAUDE_MODEL_PERF: 'claude-sonnet-5-5',
    CLAUDE_BIN: '/opt/claude',
    CLAUDE_TIMEOUT_MS: '60000',
  });
  assert.strictEqual(options.sourceDir, '/work/repo');
  assert.strictEqual(options.model, 'claude-sonnet-5-5');
  assert.strictEqual(options.bin, '/opt/claude');
  assert.strictEqual(options.timeoutMs, 60000);
});

test('resolveModel prefers the perf model, then the general one, then the default', () => {
  assert.strictEqual(resolveModel({ CLAUDE_MODEL_PERF: 'a', CLAUDE_MODEL: 'b' }), 'a');
  assert.strictEqual(resolveModel({ CLAUDE_MODEL: 'b' }), 'b');
  assert.strictEqual(resolveModel({}), 'claude-opus-5-5');
});

test('resolveTimeoutMs rejects a value that is not a positive number', () => {
  assert.strictEqual(resolveTimeoutMs({}), 20 * 60 * 1000);
  assert.throws(() => resolveTimeoutMs({ CLAUDE_TIMEOUT_MS: 'soon' }), /CLAUDE_TIMEOUT_MS/);
  assert.throws(() => resolveTimeoutMs({ CLAUDE_TIMEOUT_MS: '0' }), /CLAUDE_TIMEOUT_MS/);
});

test('resolveClaudeBin prefers the override, then the local install, then PATH', () => {
  assert.strictEqual(resolveClaudeBin({ CLAUDE_BIN: '/opt/claude' }, () => true), '/opt/claude');
  assert.match(resolveClaudeBin({}, () => true), /node_modules\/\.bin\/claude$/);
  assert.strictEqual(resolveClaudeBin({}, () => false), 'claude');
});

test('claudeArgs gives the run only the read tools', () => {
  const args = claudeArgs(RUN_OPTIONS);
  assert.strictEqual(args[args.indexOf('--tools') + 1], 'Read,Grep,Glob');
  const allowed = args.slice(args.indexOf('--allowedTools') + 1, args.indexOf('--permission-mode'));
  assert.deepStrictEqual(allowed, ['Read', 'Grep', 'Glob']);
  assert.strictEqual(args[args.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.strictEqual(args[args.indexOf('--model') + 1], 'claude-opus-5-5');
  for (const tool of ['Bash', 'Edit', 'Write']) {
    assert.ok(!args.join(' ').includes(tool), `${tool} must not be offered`);
  }
});

test('runClaude sends the prompt on stdin from the source directory', async () => {
  const { spawnFn, calls } = fakeSpawn(child => {
    child.stdout.emit('data', '{"result":"ok"}');
    child.emit('close', 0);
  });
  const stdout = await runClaude('the prompt', RUN_OPTIONS, spawnFn);
  assert.strictEqual(stdout, '{"result":"ok"}');
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].bin, 'claude');
  assert.strictEqual(calls[0].opts.cwd, '/src');
  assert.strictEqual(calls[0].input, 'the prompt');
});

test('runClaude reports a non-zero exit with what the CLI said', async () => {
  const stderrCase = fakeSpawn(child => {
    child.stderr.emit('data', 'Invalid API key');
    child.emit('close', 1);
  });
  await assert.rejects(runClaude('p', RUN_OPTIONS, stderrCase.spawnFn), /exited with code 1: Invalid API key/);

  const stdoutCase = fakeSpawn(child => {
    child.stdout.emit('data', '{"is_error":true,"result":"Credit balance is too low"}');
    child.emit('close', 1);
  });
  await assert.rejects(runClaude('p', RUN_OPTIONS, stdoutCase.spawnFn), /Credit balance is too low/);
});

test('runClaude says how to fix a missing CLI and stops a run that hangs', async () => {
  const missing = fakeSpawn(child => {
    const error = new Error('spawn claude ENOENT');
    error.code = 'ENOENT';
    child.emit('error', error);
  });
  await assert.rejects(runClaude('p', RUN_OPTIONS, missing.spawnFn), /npm ci/);

  const hanging = fakeSpawn(() => {});
  await assert.rejects(
    runClaude('p', { ...RUN_OPTIONS, timeoutMs: 20 }, hanging.spawnFn),
    /did not finish within 20 ms/,
  );
});

test('parseCliResult returns the result object and rejects a failed run', () => {
  assert.strictEqual(parseCliResult('{"result":"text","is_error":false}').result, 'text');
  assert.throws(() => parseCliResult('not json'), /did not print JSON/);
  assert.throws(() => parseCliResult('[]'), /JSON object/);
  assert.throws(
    () => parseCliResult('{"is_error":true,"subtype":"error_max_turns","result":"ran out"}'),
    /error_max_turns.*ran out/,
  );
});

test('headMismatch warns only when the checkout is another commit', () => {
  const head = () => 'abcdef1234567890';
  assert.strictEqual(headMismatch('/src', 'abcdef1234567890', head), '');
  assert.strictEqual(headMismatch('/src', 'abcdef1', head), '');
  assert.strictEqual(headMismatch('/src', '', head), '');
  assert.match(headMismatch('/src', '1111111', head), /abcdef1234567890.*1111111/);
  assert.strictEqual(headMismatch('/src', '1111111', () => { throw new Error('not a repo'); }), '');
});

test('extractJsonArtifact extracts from markdown code block', () => {
  const text = `Here is the analysis:

\`\`\`json
{
  "verdict": "ok",
  "headline": "Test headline",
  "key_numbers": [],
  "notable_changes": [],
  "recommendations": [],
  "confidence": "high"
}
\`\`\`

Done.`;

  const result = extractJsonArtifact(text);
  assert.strictEqual(result.verdict, 'ok');
  assert.strictEqual(result.headline, 'Test headline');
  assert.strictEqual(result.confidence, 'high');
});

test('extractJsonArtifact extracts from plain JSON object', () => {
  const text = `Analysis complete. {"verdict":"regression","headline":"Performance degraded","key_numbers":[],"notable_changes":[],"recommendations":[],"confidence":"medium"}`;

  const result = extractJsonArtifact(text);
  assert.strictEqual(result.verdict, 'regression');
  assert.strictEqual(result.headline, 'Performance degraded');
  assert.strictEqual(result.confidence, 'medium');
});

test('extractJsonArtifact throws on missing JSON', () => {
  const text = 'No JSON here';
  assert.throws(() => extractJsonArtifact(text), /Could not extract JSON artifact/);
});

test('extractJsonArtifact throws on invalid JSON', () => {
  const text = '```json\n{invalid json}\n```';
  assert.throws(() => extractJsonArtifact(text), /JSON/);
});

test('normalizeResponseToText handles string response', () => {
  const response = 'Direct string response';
  const result = normalizeResponseToText(response);
  assert.strictEqual(result, 'Direct string response');
});

test('normalizeResponseToText handles result field', () => {
  const response = { result: 'Response text from result field' };
  const result = normalizeResponseToText(response);
  assert.strictEqual(result, 'Response text from result field');
});

test('normalizeResponseToText handles text field', () => {
  const response = { text: 'Response text from text field' };
  const result = normalizeResponseToText(response);
  assert.strictEqual(result, 'Response text from text field');
});

test('normalizeResponseToText handles content array', () => {
  const response = {
    content: [
      { type: 'text', text: 'First part' },
      { type: 'text', text: 'Second part' },
      { type: 'image', data: 'ignored' }
    ]
  };
  const result = normalizeResponseToText(response);
  assert.strictEqual(result, 'First part\nSecond part');
});

test('normalizeResponseToText handles messages array', () => {
  const response = {
    messages: [
      { text: 'Message 1' },
      { text: 'Message 2' }
    ]
  };
  const result = normalizeResponseToText(response);
  assert.strictEqual(result, 'Message 1\nMessage 2');
});

test('normalizeResponseToText throws on unexpected shape', () => {
  const response = { unexpected: 'field' };
  assert.throws(
    () => normalizeResponseToText(response),
    /Unexpected response shape from Claude/
  );
});

test('normalizeResponseToText throws on non-object/non-string', () => {
  assert.throws(
    () => normalizeResponseToText(123),
    /Unexpected response type from Claude/
  );
});
