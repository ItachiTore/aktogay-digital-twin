/**
 * Исследовательский прогон: сравнение умной диспетчеризации с фиксированным
 * закреплением на одинаковых случайных числах (общие seed в каждой паре).
 *
 *   npm run experiment             — полный прогон (seed 1…50)
 *   npm run experiment -- --quick  — быстрая проверка конвейера (seed 1…3)
 *   npm run experiment -- --seeds 20          — seed 1…20
 *   npm run experiment -- --only main         — только основной эксперимент
 *   npm run experiment -- --out ../research/results
 *
 * Пишет по строке на смену в research/results/experiment.csv и таблицу сверки
 * с опубликованными данными в research/results/calibration.csv.
 * Модель не меняется: все прогоны идут через копию конфига (scripts/experiment-config.ts).
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { computeKpis, Simulation, type Kpis, type StrategyName } from '../src/sim';
import { experimentConfig, type SensitivityOverrides } from './experiment-config';
import { checks, deviation } from './calibrate';

// ───────────────────────────── аргументы ─────────────────────────────

const argv = process.argv.slice(2);
const flag = (name: string) => argv.includes(name);
const value = (name: string, def: string) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};

const QUICK = flag('--quick');
const SEEDS = Number(value('--seeds', QUICK ? '3' : '50'));
const ONLY = value('--only', 'all');
// Скрипты запускаются из app/ (как bench и calibrate), результаты — в research/ рядом.
const OUT = path.resolve(value('--out', path.join(process.cwd(), '..', 'research', 'results')));
const FLEETS = [15, 20, 25, 30];
/** Парк для абляции и чувствительности — средний из основной сетки. */
const BASE_FLEET = 20;
/** Основное сравнение идёт без прогноза отказов у обеих стратегий. */
const MAIN_PM = false;

if (!Number.isFinite(SEEDS) || SEEDS < 1) {
  console.error('--seeds должно быть положительным числом');
  process.exit(2);
}
const seeds = Array.from({ length: SEEDS }, (_, i) => i + 1);

// ───────────────────────────── строки результата ─────────────────────────────

const COLUMNS = [
  'run_type',
  'fleet_size',
  'seed',
  'policy',
  'predictive_maintenance',
  'sensitivity_param',
  'sensitivity_level',
  'avg_queue_min',
  'tph',
  'truck_idle_h',
  'excavator_idle_h',
  'plan_total_pct',
  'crusher_idle_min',
  'mined_total_t',
  'trips',
  'unplanned_failures',
  'prevented_failures',
  'elapsed_h',
  'git_commit',
  'timestamp',
] as const;

const COMMIT = (() => {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: process.cwd(), encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
})();
const STARTED = new Date().toISOString();

interface Row {
  run_type: string;
  fleet_size: number;
  seed: number;
  policy: StrategyName;
  predictive_maintenance: boolean;
  sensitivity_param: string;
  sensitivity_level: string;
  k: Kpis;
}

const rows: Row[] = [];
const r3 = (v: number) => Math.round(v * 1000) / 1000;

function csv(): string {
  const head = COLUMNS.join(',');
  const body = rows.map((r) =>
    [
      r.run_type,
      r.fleet_size,
      r.seed,
      r.policy,
      r.predictive_maintenance ? 'on' : 'off',
      r.sensitivity_param,
      r.sensitivity_level,
      r3(r.k.avgQueueMin),
      r3(r.k.tph),
      r3(r.k.truckIdleH),
      r3(r.k.excavatorIdleH),
      r3(r.k.planTotalPct),
      r3(r.k.crusherIdleMin),
      Math.round(r.k.minedTotal),
      r.k.trips,
      r.k.unplannedFailures,
      r.k.preventedFailures,
      r3(r.k.elapsedH),
      COMMIT,
      STARTED,
    ].join(','),
  );
  return [head, ...body].join('\n') + '\n';
}

// ───────────────────────────── прогон ─────────────────────────────

let done = 0;
let planned = 0;
const t0 = Date.now();

function shift(opts: {
  run_type: string;
  fleet: number;
  seed: number;
  policy: StrategyName;
  pm: boolean;
  param?: string;
  level?: string;
  overrides?: SensitivityOverrides;
}): void {
  const cfg = experimentConfig({ predictiveMaintenance: opts.pm, overrides: opts.overrides });
  const sim = new Simulation({ seed: opts.seed, truckCount: opts.fleet, strategy: opts.policy, config: cfg });
  sim.runToEnd();
  rows.push({
    run_type: opts.run_type,
    fleet_size: opts.fleet,
    seed: opts.seed,
    policy: opts.policy,
    predictive_maintenance: opts.pm,
    sensitivity_param: opts.param ?? '',
    sensitivity_level: opts.level ?? '',
    k: computeKpis(sim),
  });
  done++;
  if (done % 20 === 0 || done === planned) {
    const sec = (Date.now() - t0) / 1000;
    const left = planned > done ? ((sec / done) * (planned - done)).toFixed(0) + ' с' : 'готово';
    process.stdout.write(`  ${done}/${planned} смен, ${sec.toFixed(0)} с, осталось ~${left}\n`);
  }
}

/** Пара «фиксированная / умная» на одном seed — общие случайные числа. */
function pair(o: Parameters<typeof shift>[0]): void {
  shift({ ...o, policy: 'fixed', pm: false });
  shift({ ...o, policy: 'smart', pm: o.pm });
}

const SENSITIVITY: { param: string; key: keyof SensitivityOverrides }[] = [
  { param: 'travel_time', key: 'travelTime' },
  { param: 'loading_time', key: 'loadingTime' },
  { param: 'breakdown_rate', key: 'breakdownRate' },
];
const LEVELS: { level: string; mult: number }[] = [
  { level: '-20%', mult: 0.8 },
  { level: '+20%', mult: 1.2 },
];

const doMain = ONLY === 'all' || ONLY === 'main';
const doAbl = ONLY === 'all' || ONLY === 'ablation';
const doSens = ONLY === 'all' || ONLY === 'sensitivity';

planned =
  (doMain ? FLEETS.length * seeds.length * 2 : 0) +
  (doAbl ? seeds.length * 2 : 0) +
  (doSens ? SENSITIVITY.length * LEVELS.length * seeds.length * 2 : 0);

console.log(`Исследовательский прогон: ${planned} смен, seed 1…${SEEDS}, коммит ${COMMIT}`);
console.log(`Основное сравнение — прогноз отказов выключен у обеих стратегий.\n`);

if (doMain) {
  console.log('Основной эксперимент: политика × парк');
  for (const fleet of FLEETS) for (const seed of seeds) pair({ run_type: 'main', fleet, seed, policy: 'fixed', pm: MAIN_PM });
}

if (doAbl) {
  console.log('\nАбляция: умная стратегия с прогнозом отказов против фиксированной');
  for (const seed of seeds) pair({ run_type: 'ablation', fleet: BASE_FLEET, seed, policy: 'fixed', pm: true });
}

if (doSens) {
  console.log('\nЧувствительность: по одному параметру за раз');
  for (const s of SENSITIVITY) {
    for (const l of LEVELS) {
      for (const seed of seeds) {
        pair({
          run_type: 'sensitivity',
          fleet: BASE_FLEET,
          seed,
          policy: 'fixed',
          pm: MAIN_PM,
          param: s.param,
          level: l.level,
          overrides: { [s.key]: l.mult } as SensitivityOverrides,
        });
      }
    }
  }
}

// ───────────────────────────── запись ─────────────────────────────

mkdirSync(OUT, { recursive: true });
const expPath = path.join(OUT, 'experiment.csv');
writeFileSync(expPath, csv(), 'utf8');
console.log(`\n${rows.length} строк → ${expPath}`);

// Сверка с опубликованными данными — та же логика, что у `npm run calibrate`.
const calSeeds = Math.min(SEEDS, 10);
const cal = checks(1, calSeeds);
const calCsv = ['indicator,unit,published,model,deviation_pct,tolerance_pct,within_tolerance,source']
  .concat(
    cal.map((c) => {
      const d = deviation(c) * 100;
      const q = (s: string) => '"' + s.replace(/"/g, '""') + '"';
      return [
        q(c.what),
        q(c.unit),
        r3(c.published),
        r3(c.model),
        r3(d),
        r3(c.tol * 100),
        Math.abs(d) <= c.tol * 100 ? 'yes' : 'no',
        q(c.source),
      ].join(',');
    }),
  )
  .join('\n');
const calPath = path.join(OUT, 'calibration.csv');
writeFileSync(calPath, calCsv + '\n', 'utf8');
console.log(`${cal.length} показателей сверки (seed 1…${calSeeds}) → ${calPath}`);

const mins = ((Date.now() - t0) / 60000).toFixed(1);
console.log(`\nВсего ${rows.length} смен за ${mins} мин. Анализ: python research/analysis/analyze.py`);
