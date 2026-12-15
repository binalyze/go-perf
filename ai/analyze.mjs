#!/usr/bin/env node
import { spawn, execFileSync } from 'child_process';
import { existsSync } from 'fs';
import { readFile, writeFile } from 'fs/promises';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));

const DEFAULT_MODEL = 'claude-opus-5-5';
const DEFAULT_TIMEOUT_MS = 20 * 60 * 1000;

// The audit only reads. These are the only tools the CLI is given.
const READ_ONLY_TOOLS = ['Read', 'Grep', 'Glob'];

const VERDICTS = new Set(['ok', 'warning', 'regression']);
const CONFIDENCE = new Set(['high', 'medium', 'low']);
const SEVERITIES = new Set(['high', 'medium', 'low']);
const CLASSES = new Set(['regression', 'improvement', 'expected']);

export function resolveModel(env = process.env) {
  return env.CLAUDE_MODEL_PERF?.trim() || env.CLAUDE_MODEL?.trim() || DEFAULT_MODEL;
}

export function resolveTimeoutMs(env = process.env) {
  const raw = env.CLAUDE_TIMEOUT_MS?.trim();
  if (!raw) return DEFAULT_TIMEOUT_MS;
  const ms = Number(raw);
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new Error(`CLAUDE_TIMEOUT_MS must be a positive number of milliseconds, got ${raw}`);
  }
  return ms;
}

// resolveClaudeBin prefers CLAUDE_BIN, then the CLI that `npm ci` installed
// next to this script, then whatever `claude` is on PATH.
export function resolveClaudeBin(env = process.env, exists = existsSync) {
  const override = env.CLAUDE_BIN?.trim();
  if (override) return override;
  const local = resolve(__dirname, 'node_modules/.bin/claude');
  return exists(local) ? local : 'claude';
}

// claudeAgentOptions describes one read-only Claude Code run. sourceDir is the
// checkout of the audited program; the CLI runs there so it can open the code.
export function claudeAgentOptions(env = process.env) {
  const sourceDir = env.PERF_SOURCE_DIR?.trim();
  if (!sourceDir) return null;
  return {
    bin: resolveClaudeBin(env),
    model: resolveModel(env),
    sourceDir: resolve(sourceDir),
    timeoutMs: resolveTimeoutMs(env),
  };
}

export function claudeArgs(options) {
  return [
    '--print',
    '--model', options.model,
    '--output-format', 'json',
    // Only the read tools exist for this run, and nothing else is ever approved.
    '--tools', READ_ONLY_TOOLS.join(','),
    '--allowedTools', ...READ_ONLY_TOOLS,
    '--permission-mode', 'dontAsk',
    // Do not run the audited repository's own hooks or MCP servers.
    '--setting-sources', 'user',
    '--strict-mcp-config',
    '--no-session-persistence',
  ];
}

// runClaude sends the prompt on stdin and returns the CLI's stdout. The CLI
// retries transient API errors itself, so a failed run is not started again.
export function runClaude(prompt, options, spawnFn = spawn) {
  return new Promise((resolvePromise, reject) => {
    const child = spawnFn(options.bin, claudeArgs(options), {
      cwd: options.sourceDir,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, options.timeoutMs);

    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', error => {
      clearTimeout(timer);
      const hint = error.code === 'ENOENT' ? ' (run `npm ci` in ai/, or set CLAUDE_BIN)' : '';
      reject(new Error(`could not start the Claude CLI at ${options.bin}: ${error.message}${hint}`));
    });
    child.on('close', code => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`the Claude CLI did not finish within ${options.timeoutMs} ms`));
        return;
      }
      if (code !== 0) {
        const detail = (stderr.trim() || describeCliFailure(stdout) || 'no output').slice(0, 2000);
        reject(new Error(`the Claude CLI exited with code ${code}: ${detail}`));
        return;
      }
      resolvePromise(stdout);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
  });
}

function describeCliFailure(stdout) {
  try {
    const parsed = JSON.parse(stdout);
    return typeof parsed.result === 'string' ? parsed.result : '';
  } catch {
    return stdout.trim();
  }
}

// parseCliResult reads the single JSON object `--output-format json` prints.
export function parseCliResult(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch (error) {
    throw new Error(`the Claude CLI did not print JSON: ${error.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('the Claude CLI did not print a JSON object');
  }
  if (parsed.is_error) {
    throw new Error(`the Claude run failed (${parsed.api_error || parsed.subtype || 'error'}): ${String(parsed.result || '').slice(0, 2000)}`);
  }
  return parsed;
}

// headMismatch returns a warning when sourceDir is a git checkout of another
// commit than the one that was profiled. The audit must read the tested code.
export function headMismatch(sourceDir, commitSha, revParse = defaultRevParse) {
  if (!commitSha) return '';
  let head;
  try {
    head = revParse(sourceDir);
  } catch {
    return '';
  }
  if (!head || head.startsWith(commitSha) || commitSha.startsWith(head)) return '';
  return `PERF_SOURCE_DIR is at ${head}, but the profiled commit is ${commitSha}`;
}

function defaultRevParse(sourceDir) {
  return execFileSync('git', ['-C', sourceDir, 'rev-parse', 'HEAD'], {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

export function normalizeResponseToText(response) {
  if (typeof response === 'string') {
    return response;
  }

  if (response && typeof response === 'object') {
    if (typeof response.result === 'string') {
      return response.result;
    }
    if (typeof response.text === 'string') {
      return response.text;
    }
    if (Array.isArray(response.content)) {
      const textParts = response.content
        .filter(c => c.type === 'text' && typeof c.text === 'string')
        .map(c => c.text);
      if (textParts.length > 0) {
        return textParts.join('\n');
      }
    }
    if (Array.isArray(response.messages)) {
      const textParts = response.messages
        .filter(m => m.text && typeof m.text === 'string')
        .map(m => m.text);
      if (textParts.length > 0) {
        return textParts.join('\n');
      }
    }
    throw new Error(`Unexpected response shape from Claude. Expected string or object with result/text/content/messages, got: ${JSON.stringify(Object.keys(response))}`);
  }

  throw new Error(`Unexpected response type from Claude: ${typeof response}`);
}

export function extractJsonArtifact(text) {
  const jsonBlockRegex = /```json\s*\n([\s\S]*?)\n```/;
  const match = text.match(jsonBlockRegex);

  if (match) {
    return JSON.parse(match[1]);
  }

  const jsonObjectRegex = /(\{[\s\S]*"verdict"[\s\S]*\})/;
  const objMatch = text.match(jsonObjectRegex);

  if (objMatch) {
    return JSON.parse(objMatch[1]);
  }

  throw new Error('Could not extract JSON artifact from response');
}

export function validateAnalysis(analysis) {
  if (!analysis || typeof analysis !== 'object' || Array.isArray(analysis)) {
    throw new Error('AI analysis must be a JSON object');
  }
  if (!VERDICTS.has(analysis.verdict)) {
    throw new Error(`verdict must be ok, warning, or regression, got ${analysis.verdict}`);
  }
  if (analysis.confidence !== undefined && !CONFIDENCE.has(analysis.confidence)) {
    throw new Error(`confidence must be high, medium, or low, got ${analysis.confidence}`);
  }
  if (!Array.isArray(analysis.findings)) analysis.findings = [];
  if (!Array.isArray(analysis.metric_notes)) analysis.metric_notes = [];
  if (!Array.isArray(analysis.recommendations)) analysis.recommendations = [];
  for (const finding of analysis.findings) {
    if (!finding || typeof finding !== 'object') {
      throw new Error('each finding must be an object');
    }
    if (!finding.id || !finding.title) {
      throw new Error('each finding needs an id and a title');
    }
    if (!SEVERITIES.has(finding.severity)) {
      throw new Error(`finding ${finding.id} has severity ${finding.severity}`);
    }
    if (!CLASSES.has(finding.class)) {
      throw new Error(`finding ${finding.id} has class ${finding.class}`);
    }
    if (!finding.location || typeof finding.location !== 'object' || !finding.location.file) {
      throw new Error(`finding ${finding.id} is missing the source file that was validated`);
    }
    const fix = typeof finding.fix_prompt === 'string' ? finding.fix_prompt.trim() : '';
    if (finding.class === 'expected') {
      if (fix) {
        throw new Error(`finding ${finding.id} is expected and must not include a fix prompt`);
      }
      finding.fix_prompt = '';
    } else if (!fix) {
      throw new Error(`finding ${finding.id} needs a fix prompt`);
    }
  }
  return analysis;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 2) {
    console.error('Usage: node analyze.mjs <ai-input.json> <ai-analysis.json>');
    process.exit(1);
  }

  const [inputPath, outputPath] = args;
  const options = claudeAgentOptions();
  if (!options) {
    console.error('Error: PERF_SOURCE_DIR is required: the checkout of the audited program, so Claude can read the source');
    process.exit(1);
  }
  if (!existsSync(options.sourceDir)) {
    console.error(`Error: PERF_SOURCE_DIR does not exist: ${options.sourceDir}`);
    process.exit(1);
  }

  console.log('Reading AI input...');
  const aiInput = JSON.parse(await readFile(inputPath, 'utf-8'));

  const mismatch = headMismatch(options.sourceDir, aiInput?.metadata?.commit_sha);
  if (mismatch) {
    console.warn(`Warning: ${mismatch}`);
  }

  console.log('Loading prompt template...');
  const promptTemplate = await readFile(resolve(__dirname, 'prompts/analysis.md'), 'utf-8');
  const prompt = promptTemplate.replace('{{AI_INPUT_JSON}}', JSON.stringify(aiInput, null, 2));

  console.log(`Calling Claude (model: ${options.model}, source: ${options.sourceDir})...`);
  const result = parseCliResult(await runClaude(prompt, options));
  if (typeof result.total_cost_usd === 'number') {
    console.log(`Claude run: ${result.num_turns ?? '?'} turns, $${result.total_cost_usd.toFixed(4)}`);
  }

  console.log('Parsing AI response...');
  const responseText = normalizeResponseToText(result);
  if (!responseText || responseText.trim() === '') {
    throw new Error('Claude returned empty text');
  }

  const analysis = validateAnalysis(extractJsonArtifact(responseText));
  console.log(`Writing AI analysis to ${outputPath}...`);
  await writeFile(outputPath, JSON.stringify(analysis, null, 2));

  console.log('AI analysis complete!');
  console.log(`Verdict: ${analysis.verdict}`);
  console.log(`Headline: ${analysis.headline}`);
  console.log(`Findings: ${analysis.findings.length}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(error => {
    console.error('Fatal error:', error.message);
    if (error.stack) {
      console.error(error.stack);
    }
    process.exit(1);
  });
}
