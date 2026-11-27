// Конфиги исследовательских прогонов не должны менять поведение модели по умолчанию.
// Проверяется: умолчание не тронуто, прогноз отказов выключается, множители
// чувствительности применяются к нужным полям, один seed даёт один и тот же результат.
import { describe, expect, it } from 'vitest';
import { Simulation } from '..';
import { DEFAULT_CONFIG } from '../config';
import { computeKpis } from '../kpi';
import { experimentConfig, sensitivityLabel } from '../../../scripts/experiment-config';

const shift = (cfg = experimentConfig(), seed = 7, trucks = 20, strategy: 'smart' | 'fixed' = 'smart') => {
  const s = new Simulation({ seed, truckCount: trucks, strategy, config: cfg });
  s.runToEnd();
  return s;
};

describe('конфиг исследовательского прогона', () => {
  it('без аргументов равен конфигу по умолчанию', () => {
    expect(experimentConfig()).toEqual(DEFAULT_CONFIG);
    expect(experimentConfig({})).toEqual(DEFAULT_CONFIG);
  });

  it('не изменяет сам DEFAULT_CONFIG', () => {
    const before = JSON.stringify(DEFAULT_CONFIG);
    experimentConfig({ predictiveMaintenance: false, overrides: { travelTime: 1.2, loadingTime: 0.8, breakdownRate: 1.2 } });
    expect(JSON.stringify(DEFAULT_CONFIG)).toBe(before);
  });

  it('прогноз отказов выключается и включается явно', () => {
    expect(experimentConfig({ predictiveMaintenance: false }).health.enabledInSmart).toBe(false);
    expect(experimentConfig({ predictiveMaintenance: true }).health.enabledInSmart).toBe(true);
    // По умолчанию он включён — этого поведения правка не трогает.
    expect(experimentConfig().health.enabledInSmart).toBe(DEFAULT_CONFIG.health.enabledInSmart);
  });

  it('выключенный прогноз виден модели и убирает плановые ремонты', () => {
    const off = new Simulation({ seed: 7, truckCount: 20, strategy: 'smart', config: experimentConfig({ predictiveMaintenance: false }) });
    const on = new Simulation({ seed: 7, truckCount: 20, strategy: 'smart', config: experimentConfig({ predictiveMaintenance: true }) });
    expect(off.predictive).toBe(false);
    expect(on.predictive).toBe(true);
    off.runToEnd();
    expect(computeKpis(off).preventedFailures).toBe(0);
    expect(computeKpis(off).serviceH).toBe(0);
  });

  it('у фиксированной стратегии прогноза нет в любом случае', () => {
    const s = new Simulation({ seed: 7, truckCount: 20, strategy: 'fixed', config: experimentConfig({ predictiveMaintenance: true }) });
    expect(s.predictive).toBe(false);
  });
});

describe('множители чувствительности', () => {
  it('время рейса: скорости делятся на множитель', () => {
    const c = experimentConfig({ overrides: { travelTime: 1.2 } });
    expect(c.truck.speedLoadedKmh).toBeCloseTo(DEFAULT_CONFIG.truck.speedLoadedKmh / 1.2, 6);
    expect(c.truck.speedEmptyKmh).toBeCloseTo(DEFAULT_CONFIG.truck.speedEmptyKmh / 1.2, 6);
  });

  it('время погрузки: производительность делится, установка под ковш умножается', () => {
    const c = experimentConfig({ overrides: { loadingTime: 0.8 } });
    expect(c.excavator.spotMin).toBeCloseTo(DEFAULT_CONFIG.excavator.spotMin * 0.8, 6);
    c.excavators.forEach((e, i) => expect(e.rateTpm).toBeCloseTo(DEFAULT_CONFIG.excavators[i].rateTpm / 0.8, 6));
  });

  it('частота поломок умножается у самосвалов и экскаваторов', () => {
    const c = experimentConfig({ overrides: { breakdownRate: 1.2 } });
    expect(c.truck.breakdownProbPerShift).toBeCloseTo(DEFAULT_CONFIG.truck.breakdownProbPerShift * 1.2, 6);
    expect(c.excavator.breakdownsPerShift).toBeCloseTo(DEFAULT_CONFIG.excavator.breakdownsPerShift * 1.2, 6);
  });

  it('множитель влияет на результат смены, а не только на конфиг', () => {
    const base = computeKpis(shift(experimentConfig({ predictiveMaintenance: false })));
    const slow = computeKpis(shift(experimentConfig({ predictiveMaintenance: false, overrides: { travelTime: 1.2 } })));
    expect(slow.tph).toBeLessThan(base.tph);
  });

  it('бессмысленный множитель отвергается', () => {
    expect(() => experimentConfig({ overrides: { travelTime: 0 } })).toThrow();
    expect(() => experimentConfig({ overrides: { loadingTime: -1 } })).toThrow();
  });

  it('подпись прогона читаема', () => {
    expect(sensitivityLabel({})).toBe('baseline');
    expect(sensitivityLabel({ travelTime: 1.2 })).toBe('travelTime=1.2');
  });
});

describe('воспроизводимость', () => {
  it('один seed и один конфиг дают одинаковые показатели', () => {
    const cfg = experimentConfig({ predictiveMaintenance: false });
    const a = computeKpis(shift(cfg, 11));
    const b = computeKpis(shift(experimentConfig({ predictiveMaintenance: false }), 11));
    expect(a.tph).toBe(b.tph);
    expect(a.avgQueueMin).toBe(b.avgQueueMin);
    expect(a.minedTotal).toBe(b.minedTotal);
    expect(a.trips).toBe(b.trips);
  });

  it('общие случайные числа: фиксированная и умная на одном seed получают одни и те же события', () => {
    const cfg = experimentConfig({ predictiveMaintenance: false });
    const f = computeKpis(shift(cfg, 11, 20, 'fixed'));
    const s = computeKpis(shift(cfg, 11, 20, 'smart'));
    // Результаты обязаны отличаться (иначе сравнивать нечего), но смена одна и та же.
    expect(s.elapsedH).toBe(f.elapsedH);
    expect(s.tph).not.toBe(f.tph);
  });

  it('разные seed дают разные смены', () => {
    const cfg = experimentConfig({ predictiveMaintenance: false });
    expect(computeKpis(shift(cfg, 11)).minedTotal).not.toBe(computeKpis(shift(cfg, 12)).minedTotal);
  });
});
