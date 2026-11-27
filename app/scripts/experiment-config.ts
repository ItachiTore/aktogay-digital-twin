/**
 * Конфиги для исследовательских прогонов. Ничего не меняет в модели: берёт глубокую
 * копию `DEFAULT_CONFIG` через `makeConfig()` и правит в копии только то, что просит
 * эксперимент. Без аргументов возвращает конфиг, равный умолчанию, поэтому поведение
 * симулятора, интерфейса и команд `dev`/`bench`/`calibrate` не затрагивается.
 *
 * Прогноз отказов включается конфигом (`health.enabledInSmart`), а не кодом движка,
 * поэтому отключить его для основного сравнения удаётся, не трогая engine.ts.
 */
import { makeConfig, type SimConfig } from '../src/sim/config';

/** Односторонние поправки для анализа чувствительности (множители к базовому значению). */
export interface SensitivityOverrides {
  /** Множитель времени рейса: 1,2 — ехать на 20 % дольше (скорости делятся на 1,2). */
  travelTime?: number;
  /** Множитель времени погрузки: 1,2 — грузить на 20 % дольше (производительность делится). */
  loadingTime?: number;
  /** Множитель частоты поломок самосвалов и экскаваторов. */
  breakdownRate?: number;
}

export interface ExperimentConfigOptions {
  /**
   * Прогноз отказов и плановые ремонты у умной стратегии.
   * `undefined` — как в умолчании (включён). Для основного сравнения — `false`.
   */
  predictiveMaintenance?: boolean;
  overrides?: SensitivityOverrides;
}

/** Множитель должен быть конечным положительным числом, иначе прогон бессмыслен. */
const factor = (v: number | undefined, name: string): number => {
  if (v === undefined) return 1;
  if (!Number.isFinite(v) || v <= 0) throw new Error(`множитель ${name} должен быть положительным числом, получено ${v}`);
  return v;
};

export function experimentConfig(opts: ExperimentConfigOptions = {}): SimConfig {
  const cfg = makeConfig(); // глубокая копия умолчания
  if (opts.predictiveMaintenance !== undefined) cfg.health.enabledInSmart = opts.predictiveMaintenance;

  const o = opts.overrides ?? {};
  const travel = factor(o.travelTime, 'travelTime');
  const loading = factor(o.loadingTime, 'loadingTime');
  const breakdown = factor(o.breakdownRate, 'breakdownRate');

  if (travel !== 1) {
    // Время в пути обратно пропорционально скорости.
    cfg.truck.speedLoadedKmh /= travel;
    cfg.truck.speedEmptyKmh /= travel;
  }
  if (loading !== 1) {
    // Время погрузки складывается из установки под ковш и собственно черпания.
    cfg.excavator.spotMin *= loading;
    cfg.excavators = cfg.excavators.map((e) => ({ ...e, rateTpm: e.rateTpm / loading }));
  }
  if (breakdown !== 1) {
    cfg.truck.breakdownProbPerShift *= breakdown;
    cfg.excavator.breakdownsPerShift *= breakdown;
  }
  return cfg;
}

/** Описание прогона в одной строке — для колонок CSV и для журнала. */
export const sensitivityLabel = (o: SensitivityOverrides): string =>
  Object.entries(o)
    .filter(([, v]) => v !== undefined && v !== 1)
    .map(([k, v]) => `${k}=${v}`)
    .join(',') || 'baseline';
