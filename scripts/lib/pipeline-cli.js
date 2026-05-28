/**
 * Pipeline CLI helpers — flag parsing + env composition for the WFA pipeline.
 *
 * Pure functions. No I/O. Tested independently from the orchestrator so the
 * behavioural surface stays small.
 */

const FLAG_DEFAULTS = {
  rich: false,        // WFA_MACRO_RICH=1
  noMacro: false,     // WFA_MACRO=0
  smoke: false,       // WFA_LIMIT_COMBOS / WINDOWS for fast verification
  autoFlip: false,    // patch config.system.useQLearning=true after pretrain
  skipPretrain: false,
  confluence: false,
  bypassRegime: false,
  useQ: false,        // WFA_USE_Q_LEARNING=1
  usdPath: null,
  breadthPath: null,
  oilGoldPath: null,
};

/**
 * Parse CLI argv (process.argv.slice(2)) into a flag object.
 * Recognised: --rich, --no-macro, --smoke, --auto-flip, --skip-pretrain,
 *             --confluence, --bypass-regime, --use-q,
 *             --usd=<path>, --breadth=<path>, --oilgold=<path>.
 * Unknown flags are ignored (forward-compat).
 */
export function parsePipelineArgs(argv) {
  const out = { ...FLAG_DEFAULTS };
  for (const arg of argv) {
    if (arg === '--rich') out.rich = true;
    else if (arg === '--no-macro') out.noMacro = true;
    else if (arg === '--smoke') out.smoke = true;
    else if (arg === '--auto-flip') out.autoFlip = true;
    else if (arg === '--skip-pretrain') out.skipPretrain = true;
    else if (arg === '--confluence') out.confluence = true;
    else if (arg === '--bypass-regime') out.bypassRegime = true;
    else if (arg === '--use-q') out.useQ = true;
    else if (arg.startsWith('--usd=')) out.usdPath = arg.slice('--usd='.length);
    else if (arg.startsWith('--breadth=')) out.breadthPath = arg.slice('--breadth='.length);
    else if (arg.startsWith('--oilgold=')) out.oilGoldPath = arg.slice('--oilgold='.length);
  }
  return out;
}

/**
 * Build the env object passed to spawned WFA / pretrain processes.
 * Returns a NEW object — caller should merge with `process.env` themselves.
 *
 * Smoke knobs: WFA_LIMIT_COMBOS=8 + WFA_LIMIT_WINDOWS=2 → ~minutes runtime.
 */
export function buildPipelineEnv(flags) {
  const env = {};
  if (flags.noMacro) env.WFA_MACRO = '0';
  if (flags.rich) env.WFA_MACRO_RICH = '1';
  if (flags.usdPath) env.WFA_MACRO_USD_PATH = flags.usdPath;
  if (flags.breadthPath) env.WFA_MACRO_BREADTH_PATH = flags.breadthPath;
  if (flags.oilGoldPath) env.WFA_MACRO_OILGOLD_PATH = flags.oilGoldPath;
  if (flags.useQ) env.WFA_USE_Q_LEARNING = '1';
  if (flags.smoke) {
    env.WFA_LIMIT_COMBOS = env.WFA_LIMIT_COMBOS || '8';
    env.WFA_LIMIT_WINDOWS = env.WFA_LIMIT_WINDOWS || '2';
  }
  return env;
}

/**
 * Build the CLI args array passed to spawned `node scripts/run-wfa.js`.
 */
export function buildWfaArgs(flags) {
  const args = [];
  if (flags.confluence) args.push('--mode=confluence');
  if (flags.bypassRegime) args.push('--bypass-regime');
  if (flags.useQ) args.push('--use-q');
  return args;
}

/** Human-readable summary string for log output. */
export function describePipeline(flags) {
  const parts = [];
  parts.push(flags.smoke ? 'mode=SMOKE' : 'mode=FULL');
  parts.push(flags.rich ? 'macro=RICH' : flags.noMacro ? 'macro=OFF' : 'macro=fii-only');
  if (flags.confluence) parts.push('strat=confluence');
  if (flags.bypassRegime) parts.push('bypass-regime');
  if (flags.skipPretrain) parts.push('skip-pretrain');
  if (flags.useQ) parts.push('use-q');
  if (flags.autoFlip) parts.push('auto-flip-q');
  return parts.join(' | ');
}

export const _FLAG_DEFAULTS = FLAG_DEFAULTS;
